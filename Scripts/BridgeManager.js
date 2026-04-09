/**
 * BridgeManager - Spawns and manages the Node.js bridge process.
 *
 * Handles:
 * - Finding the Node.js binary
 * - Spawning the bridge server process
 * - stdin/stdout JSON message protocol (line-buffered)
 * - Relaying tool requests to StateTracker
 * - Auto-restart with exponential backoff on crash
 * - Status change events
 */
class BridgeManager {
	constructor(stateTracker) {
		this._stateTracker = stateTracker;
		this._process = null;
		this._port = null;
		this._authToken = null;
		this._status = 'stopped'; // 'stopped', 'starting', 'running', 'error'
		this._connectedClients = 0;
		this._emitter = new Emitter();
		this._stdoutBuffer = '';

		// Auto-restart state
		this._restartAttempts = 0;
		this._restartTimer = null;
		this._stabilityTimer = null;
		this._maxBackoff = 30000;
		this._intentionallyStopped = false;
	}

	// -----------------------------------------------------------------------
	// Public API
	// -----------------------------------------------------------------------

	get status() {
		return this._status;
	}

	get port() {
		return this._port;
	}

	get connectedClients() {
		return this._connectedClients;
	}

	isRunning() {
		return this._status === 'running';
	}

	onDidChangeStatus(callback) {
		return this._emitter.on('statusChange', callback);
	}

	/**
	 * Start the bridge server process.
	 */
	start() {
		if (this._process) {
			console.log('ClaudeCode: Bridge already running');
			return;
		}

		this._intentionallyStopped = false;
		this._setStatus('starting');

		const nodePath = this._findNodeBinary();
		if (!nodePath) {
			console.error('ClaudeCode: Node.js binary not found');
			nova.workspace.showErrorMessage(
				'Claude Code: Node.js not found. Please install Node.js or set the path in extension settings.'
			);
			this._setStatus('error');
			return;
		}

		const scriptPath = nova.path.join(nova.extension.path, 'Scripts', 'bridge', 'server.js');
		const workspacePath = nova.workspace.path || '';
		this._authToken = this._generateUUID();

		const portStart = this._getConfig('claudecode.portRangeStart', 49152);
		const portEnd = this._getConfig('claudecode.portRangeEnd', 65535);
		const port = portStart + Math.floor(Math.random() * (portEnd - portStart));

		console.log(`ClaudeCode: Starting bridge with node=${nodePath}, port=${port}`);

		this._process = new Process(nodePath, {
			args: [scriptPath, '--port', String(port), '--workspace', workspacePath, '--auth-token', this._authToken],
			cwd: nova.extension.path,
			stdio: ['pipe', 'pipe', 'pipe'],
		});

		this._process.onStdout((data) => {
			this._onStdout(data);
		});

		this._process.onStderr((data) => {
			console.warn(`ClaudeCode bridge stderr: ${data.trim()}`);
		});

		this._process.onDidExit((status) => {
			this._onProcessExit(status);
		});

		this._process.start();
	}

	/**
	 * Stop the bridge server process.
	 */
	stop() {
		this._intentionallyStopped = true;

		if (this._restartTimer) {
			clearTimeout(this._restartTimer);
			this._restartTimer = null;
		}
		if (this._stabilityTimer) {
			clearTimeout(this._stabilityTimer);
			this._stabilityTimer = null;
		}

		if (this._process) {
			try {
				this._sendToBridge({ type: 'shutdown' });
			} catch (_) {
				// Process may already be dead
			}

			// Give it a moment to clean up, then force kill
			setTimeout(() => {
				if (this._process) {
					try {
						this._process.terminate();
					} catch (_) {
						// Already dead
					}
					this._process = null;
				}
			}, 1000);
		}

		this._port = null;
		this._connectedClients = 0;
		this._restartAttempts = 0;
		this._setStatus('stopped');
	}

	/**
	 * Send a notification to connected Claude Code clients via the bridge.
	 */
	sendNotification(method, params) {
		this._sendToBridge({
			type: 'notification',
			method: method,
			params: params,
		});
	}

	/**
	 * Dispose all resources.
	 */
	dispose() {
		this.stop();
		this._emitter.dispose();
	}

	// -----------------------------------------------------------------------
	// Private methods
	// -----------------------------------------------------------------------

	_setStatus(status) {
		if (this._status !== status) {
			this._status = status;
			this._emitter.emit('statusChange', status);
		}
	}

	/**
	 * Find the Node.js binary. Requires Node >= 14 for optional chaining support.
	 */
	_findNodeBinary() {
		// 1. Check extension config
		const configPath = this._getConfig('claudecode.nodePath', null);
		if (configPath && this._binaryExists(configPath)) {
			return configPath;
		}

		// 2. Check nvm paths first (prefer latest version)
		const home = nova.path.expanduser('~');
		const nvmDir = nova.path.join(home, '.nvm', 'versions', 'node');
		try {
			const versions = nova.fs.listdir(nvmDir);
			if (versions && versions.length > 0) {
				// Sort by semantic version (descending) to pick the latest
				versions.sort((a, b) => {
					const parseVer = (v) => {
						const match = v.match(/v?(\d+)\.(\d+)\.(\d+)/);
						if (!match) return [0, 0, 0];
						return [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)];
					};
					const va = parseVer(a);
					const vb = parseVer(b);
					for (let i = 0; i < 3; i++) {
						if (vb[i] !== va[i]) return vb[i] - va[i];
					}
					return 0;
				});

				for (const version of versions) {
					const nodePath = nova.path.join(nvmDir, version, 'bin', 'node');
					if (this._binaryExists(nodePath)) {
						return nodePath;
					}
				}
			}
		} catch (_) {
			// No nvm directory
		}

		// 3. Check common system paths
		const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];

		for (const candidate of candidates) {
			if (this._binaryExists(candidate)) {
				return candidate;
			}
		}

		return null;
	}

	_binaryExists(path) {
		try {
			const stat = nova.fs.stat(path);
			return stat && stat.isFile();
		} catch (_) {
			return false;
		}
	}

	/**
	 * Generate a UUID v4.
	 */
	_generateUUID() {
		return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
			const r = (Math.random() * 16) | 0;
			const v = c === 'x' ? r : (r & 0x3) | 0x8;
			return v.toString(16);
		});
	}

	_getConfig(key, defaultValue) {
		let value = nova.workspace.config.get(key);
		if (value === null || value === undefined) {
			value = nova.config.get(key);
		}
		return value !== null && value !== undefined ? value : defaultValue;
	}

	/**
	 * Handle stdout data from the bridge process (line-buffered).
	 */
	_onStdout(data) {
		this._stdoutBuffer += data;

		let idx;
		while ((idx = this._stdoutBuffer.indexOf('\n')) !== -1) {
			const line = this._stdoutBuffer.substring(0, idx);
			this._stdoutBuffer = this._stdoutBuffer.substring(idx + 1);
			if (line.trim()) {
				try {
					this._handleBridgeMessage(JSON.parse(line));
				} catch (err) {
					console.error(`ClaudeCode: Failed to parse bridge message: ${err.message}`);
				}
			}
		}
	}

	/**
	 * Handle a parsed message from the bridge process.
	 */
	_handleBridgeMessage(msg) {
		switch (msg.type) {
			case 'ready':
				this._port = msg.port;
				this._setStatus('running');
				this._restartAttempts = 0;
				console.log(`ClaudeCode: Bridge ready on port ${msg.port}`);

				// Start stability timer - reset backoff after 60s of stable running
				if (this._stabilityTimer) clearTimeout(this._stabilityTimer);
				this._stabilityTimer = setTimeout(() => {
					this._restartAttempts = 0;
				}, 60000);
				break;

			case 'tool_request':
				this._handleToolRequest(msg.id, msg.tool, msg.params);
				break;

			case 'client_connected':
				this._connectedClients++;
				console.log(`ClaudeCode: Client connected (total: ${this._connectedClients})`);
				this._emitter.emit('statusChange', this._status);
				break;

			case 'client_disconnected':
				this._connectedClients = Math.max(0, this._connectedClients - 1);
				console.log(`ClaudeCode: Client disconnected (total: ${this._connectedClients})`);
				this._emitter.emit('statusChange', this._status);
				break;

			case 'error':
				console.error(`ClaudeCode bridge error: ${msg.message}`);
				break;

			default:
				break;
		}
	}

	/**
	 * Handle a tool request from the bridge by delegating to StateTracker.
	 */
	_handleToolRequest(id, tool, params) {
		const response = this._stateTracker.handleToolRequest(tool, params);

		if (response.error) {
			this._sendToBridge({
				type: 'tool_response',
				id: id,
				error: response.error,
			});
		} else {
			this._sendToBridge({
				type: 'tool_response',
				id: id,
				result: response.result,
			});
		}
	}

	/**
	 * Send a JSON message to the bridge process via stdin.
	 */
	_sendToBridge(msg) {
		if (this._process) {
			const writer = this._process.stdin.getWriter();
			writer.ready.then(() => {
				writer.write(JSON.stringify(msg) + '\n');
				writer.releaseLock();
			});
		}
	}

	/**
	 * Handle bridge process exit.
	 */
	_onProcessExit(exitStatus) {
		console.log(`ClaudeCode: Bridge process exited with status ${exitStatus}`);
		this._process = null;
		this._port = null;
		this._connectedClients = 0;

		if (this._stabilityTimer) {
			clearTimeout(this._stabilityTimer);
			this._stabilityTimer = null;
		}

		if (this._intentionallyStopped) {
			this._setStatus('stopped');
			return;
		}

		// Auto-restart with exponential backoff
		this._setStatus('error');
		this._restartAttempts++;
		const delay = Math.min(1000 * Math.pow(2, this._restartAttempts - 1), this._maxBackoff);
		console.log(`ClaudeCode: Restarting bridge in ${delay}ms (attempt ${this._restartAttempts})`);

		this._restartTimer = setTimeout(() => {
			this._restartTimer = null;
			if (!this._intentionallyStopped) {
				this.start();
			}
		}, delay);
	}
}

module.exports = BridgeManager;
