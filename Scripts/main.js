/**
 * Claude Code Extension for Nova IDE
 *
 * Provides an MCP bridge server that exposes Nova IDE context
 * (open files, selections, workspace info) to the Claude Code CLI.
 */

const StateTracker = require('./StateTracker.js');
const BridgeManager = require('./BridgeManager.js');
const SidebarProvider = require('./SidebarProvider.js');

let stateTracker = null;
let bridgeManager = null;
let treeView = null;

exports.activate = function () {
	console.log('ClaudeCode: Extension activating');

	// Initialize components
	stateTracker = new StateTracker();
	bridgeManager = new BridgeManager(stateTracker);
	stateTracker.setBridgeManager(bridgeManager);

	// Set up sidebar
	const sidebarProvider = new SidebarProvider(bridgeManager);
	treeView = new TreeView('claudecode.sidebar.status', {
		dataProvider: sidebarProvider,
	});
	nova.subscriptions.add(treeView);

	// Refresh sidebar on status changes
	nova.subscriptions.add(
		bridgeManager.onDidChangeStatus(() => {
			treeView.reload();
		})
	);

	// Register commands
	nova.subscriptions.add(
		nova.commands.register('claudecode.start', () => {
			bridgeManager.start();
		})
	);

	nova.subscriptions.add(
		nova.commands.register('claudecode.stop', () => {
			bridgeManager.stop();
		})
	);

	nova.subscriptions.add(
		nova.commands.register('claudecode.restart', () => {
			bridgeManager.stop();
			setTimeout(() => bridgeManager.start(), 500);
		})
	);

	nova.subscriptions.add(
		nova.commands.register('claudecode.setup', () => {
			const proxyPath = nova.path.join(nova.extension.path, 'Scripts', 'bridge', 'stdio-proxy.js');
			const nodePath = bridgeManager.findNodeBinary();

			if (!nodePath) {
				nova.workspace.showErrorMessage('Claude Code: Node.js not found. Please install Node.js first.');
				return;
			}

			// Check if claude CLI is available
			const whichProc = new Process('/usr/bin/which', {
				args: ['claude'],
				stdio: ['ignore', 'pipe', 'ignore'],
			});
			let claudePath = '';
			whichProc.onStdout((data) => {
				claudePath += data.trim();
			});
			whichProc.onDidExit((status) => {
				if (status !== 0 || !claudePath) {
					nova.workspace.showErrorMessage(
						'Claude Code: "claude" command not found. Please install Claude Code CLI first.'
					);
					return;
				}

				// Run: claude mcp add nova-ide -- node /path/to/stdio-proxy.js
				const addProc = new Process(claudePath, {
					args: ['mcp', 'add', '-s', 'user', 'nova-ide', '--', nodePath, proxyPath],
					cwd: nova.workspace.path || nova.path.expanduser('~'),
					stdio: ['ignore', 'pipe', 'pipe'],
				});

				let stdout = '';
				let stderr = '';
				addProc.onStdout((data) => {
					stdout += data;
				});
				addProc.onStderr((data) => {
					stderr += data;
				});
				addProc.onDidExit((addStatus) => {
					if (addStatus === 0) {
						const request = new NotificationRequest('claudecode-setup-done');
						request.title = 'Claude Code Setup Complete';
						request.body =
							'Nova IDE MCP server registered. Claude Code will now have access to your open files, selections, and workspace info.';
						request.actions = ['OK'];
						nova.notifications.add(request);
					} else {
						nova.workspace.showErrorMessage(
							'Claude Code setup failed: ' + (stderr || stdout || 'Unknown error')
						);
					}
				});
				addProc.start();
			});
			whichProc.start();
		})
	);

	nova.subscriptions.add(
		nova.commands.register('claudecode.connectionInfo', () => {
			const status = bridgeManager.status;
			let body;

			if (status === 'running') {
				body =
					`Status: Running\n` +
					`Port: ${bridgeManager.port}\n` +
					`Connected Clients: ${bridgeManager.connectedClients}\n` +
					`Workspace: ${nova.workspace.path || '(none)'}\n\n` +
					`Claude Code will auto-discover this server when run from the workspace directory.`;
			} else {
				body = `Status: ${status}\n\nStart the bridge server to connect Claude Code.`;
			}

			const request = new NotificationRequest('claudecode-connection-info');
			request.title = 'Claude Code Bridge';
			request.body = body;
			request.actions = ['OK'];
			nova.notifications.add(request);
		})
	);

	// Auto-start if configured
	const autoStart = getConfig('claudecode.autoStart', true);
	if (autoStart) {
		bridgeManager.start();
	}

	// Check if MCP server is registered with Claude Code, prompt if not
	checkMcpSetup();

	console.log('ClaudeCode: Extension activated');
};

exports.deactivate = function () {
	console.log('ClaudeCode: Extension deactivating');

	if (bridgeManager) {
		bridgeManager.stop();
		bridgeManager.dispose();
		bridgeManager = null;
	}

	if (stateTracker) {
		stateTracker.dispose();
		stateTracker = null;
	}

	if (treeView) {
		treeView.dispose();
		treeView = null;
	}
};

function checkMcpSetup() {
	// Check if claude CLI exists and if nova-ide MCP server is registered
	const whichProc = new Process('/usr/bin/which', {
		args: ['claude'],
		stdio: ['ignore', 'pipe', 'ignore'],
	});
	let claudePath = '';
	whichProc.onStdout((data) => {
		claudePath += data.trim();
	});
	whichProc.onDidExit((status) => {
		if (status !== 0 || !claudePath) return; // Claude not installed, nothing to do

		const checkProc = new Process(claudePath, {
			args: ['mcp', 'get', 'nova-ide'],
			cwd: nova.path.expanduser('~'),
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		checkProc.onStdout((data) => {
			stdout += data;
		});
		checkProc.onDidExit((checkStatus) => {
			if (checkStatus === 0 && stdout.includes('Connected')) return; // Already set up

			const request = new NotificationRequest('claudecode-setup-prompt');
			request.title = 'Claude Code Integration';
			request.body =
				'Register the Nova IDE MCP server with Claude Code? This lets Claude see your open files, selections, and workspace.';
			request.actions = ['Set Up', 'Not Now'];
			nova.notifications.add(request).then((response) => {
				if (response.actionIdx === 0) {
					nova.commands.invoke('claudecode.setup');
				}
			});
		});
		checkProc.start();
	});
	whichProc.start();
}

function getConfig(key, defaultValue) {
	let value = nova.workspace.config.get(key);
	if (value === null || value === undefined) {
		value = nova.config.get(key);
	}
	return value !== null && value !== undefined ? value : defaultValue;
}
