#!/usr/bin/env node

/**
 * Claude Code Bridge Server for Nova IDE
 *
 * Zero-dependency Node.js process that:
 * 1. Hosts a WebSocket MCP server on localhost
 * 2. Writes a lock file to ~/.claude/ide/{port}.lock for Claude CLI discovery
 * 3. Communicates with the Nova extension via stdin/stdout (newline-delimited JSON)
 * 4. Implements the MCP JSON-RPC 2.0 protocol over WebSocket
 */

'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
	const args = { port: 0, workspace: '', authToken: '' };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--port' && argv[i + 1]) {
			args.port = parseInt(argv[i + 1], 10);
			i++;
		} else if (argv[i] === '--workspace' && argv[i + 1]) {
			args.workspace = argv[i + 1];
			i++;
		} else if (argv[i] === '--auth-token' && argv[i + 1]) {
			args.authToken = argv[i + 1];
			i++;
		}
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));

// ---------------------------------------------------------------------------
// Lock file management
// ---------------------------------------------------------------------------

const lockDir = path.join(os.homedir(), '.claude', 'ide');
let lockPath = null;

function writeLockFile(port) {
	fs.mkdirSync(lockDir, { recursive: true });
	lockPath = path.join(lockDir, `${port}.lock`);
	const data = {
		pid: process.pid,
		workspaceFolders: args.workspace ? [args.workspace] : [],
		ideName: 'Nova',
		transport: 'ws',
		runningInWindows: false,
		authToken: args.authToken,
	};
	fs.writeFileSync(lockPath, JSON.stringify(data));
}

function removeLockFile() {
	if (lockPath) {
		try {
			fs.unlinkSync(lockPath);
		} catch (_) {
			// File may already be removed
		}
		lockPath = null;
	}
}

// ---------------------------------------------------------------------------
// Minimal WebSocket server (RFC 6455)
// ---------------------------------------------------------------------------

/**
 * Parse a WebSocket frame from a buffer.
 * Returns { fin, opcode, payload, bytesConsumed } or null if incomplete.
 */
function parseWSFrame(buffer) {
	if (buffer.length < 2) return null;

	const byte0 = buffer[0];
	const byte1 = buffer[1];
	const fin = (byte0 & 0x80) !== 0;
	const opcode = byte0 & 0x0f;
	const masked = (byte1 & 0x80) !== 0;
	let payloadLength = byte1 & 0x7f;
	let offset = 2;

	if (payloadLength === 126) {
		if (buffer.length < 4) return null;
		payloadLength = buffer.readUInt16BE(2);
		offset = 4;
	} else if (payloadLength === 127) {
		if (buffer.length < 10) return null;
		// For practical purposes, we only handle up to 32-bit lengths
		payloadLength = Number(buffer.readBigUInt64BE(2));
		offset = 10;
	}

	const maskSize = masked ? 4 : 0;
	const totalLength = offset + maskSize + payloadLength;
	if (buffer.length < totalLength) return null;

	let payload;
	if (masked) {
		const maskKey = buffer.slice(offset, offset + 4);
		offset += 4;
		payload = Buffer.alloc(payloadLength);
		for (let i = 0; i < payloadLength; i++) {
			payload[i] = buffer[offset + i] ^ maskKey[i % 4];
		}
	} else {
		payload = buffer.slice(offset, offset + payloadLength);
	}

	return { fin, opcode, payload, bytesConsumed: totalLength };
}

/**
 * Create a WebSocket frame buffer for sending.
 */
function createWSFrame(opcode, payload) {
	const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
	const len = data.length;
	let header;

	if (len < 126) {
		header = Buffer.alloc(2);
		header[0] = 0x80 | opcode; // FIN + opcode
		header[1] = len;
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}

	return Buffer.concat([header, data]);
}

const WS_OPCODE_TEXT = 0x01;
const WS_OPCODE_CLOSE = 0x08;
const WS_OPCODE_PING = 0x09;
const WS_OPCODE_PONG = 0x0a;

/**
 * Wraps a raw socket into a simple WebSocket interface.
 */
function createWebSocket(socket) {
	let buffer = Buffer.alloc(0);
	let messageBuffer = '';
	const handlers = { message: [], close: [], error: [] };

	const ws = {
		on(event, fn) {
			if (handlers[event]) handlers[event].push(fn);
		},
		send(data) {
			if (!socket.destroyed) {
				socket.write(createWSFrame(WS_OPCODE_TEXT, data));
			}
		},
		close(code, reason) {
			if (!socket.destroyed) {
				const body = Buffer.alloc(2);
				body.writeUInt16BE(code || 1000, 0);
				socket.write(createWSFrame(WS_OPCODE_CLOSE, body));
				socket.end();
			}
		},
	};

	socket.on('data', (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);

		while (true) {
			const frame = parseWSFrame(buffer);
			if (!frame) break;
			buffer = buffer.slice(frame.bytesConsumed);

			switch (frame.opcode) {
				case WS_OPCODE_TEXT:
					if (frame.fin) {
						const text = messageBuffer + frame.payload.toString('utf8');
						messageBuffer = '';
						for (const fn of handlers.message) fn(text);
					} else {
						messageBuffer += frame.payload.toString('utf8');
					}
					break;
				case WS_OPCODE_PING:
					if (!socket.destroyed) {
						socket.write(createWSFrame(WS_OPCODE_PONG, frame.payload));
					}
					break;
				case WS_OPCODE_PONG:
					// Ignore
					break;
				case WS_OPCODE_CLOSE:
					if (!socket.destroyed) {
						socket.write(createWSFrame(WS_OPCODE_CLOSE, frame.payload));
						socket.end();
					}
					for (const fn of handlers.close) fn();
					break;
				default:
					// Continuation frame
					if (frame.opcode === 0x00) {
						messageBuffer += frame.payload.toString('utf8');
						if (frame.fin) {
							const text = messageBuffer;
							messageBuffer = '';
							for (const fn of handlers.message) fn(text);
						}
					}
					break;
			}
		}
	});

	socket.on('close', () => {
		for (const fn of handlers.close) fn();
	});

	socket.on('error', (err) => {
		for (const fn of handlers.error) fn(err);
	});

	return ws;
}

// ---------------------------------------------------------------------------
// State & pending requests
// ---------------------------------------------------------------------------

const clients = new Map(); // sessionId -> { ws, initialized }
const pendingRequests = new Map(); // requestId -> { mcpId, sessionId }

// ---------------------------------------------------------------------------
// Nova communication (stdin/stdout newline-delimited JSON)
// ---------------------------------------------------------------------------

function sendToNova(msg) {
	process.stdout.write(JSON.stringify(msg) + '\n');
}

let stdinBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
	stdinBuffer += chunk;
	let idx;
	while ((idx = stdinBuffer.indexOf('\n')) !== -1) {
		const line = stdinBuffer.substring(0, idx);
		stdinBuffer = stdinBuffer.substring(idx + 1);
		if (line.trim()) {
			try {
				handleNovaMessage(JSON.parse(line));
			} catch (err) {
				sendToNova({ type: 'error', message: `Failed to parse message: ${err.message}` });
			}
		}
	}
});

function handleNovaMessage(msg) {
	switch (msg.type) {
		case 'tool_response': {
			const pending = pendingRequests.get(msg.id);
			if (!pending) break;
			const client = clients.get(pending.sessionId);
			if (client) {
				if (msg.error) {
					sendWSResponse(client.ws, pending.mcpId, {
						content: [{ type: 'text', text: msg.error }],
						isError: true,
					});
				} else {
					sendWSResponse(client.ws, pending.mcpId, {
						content: [{ type: 'text', text: JSON.stringify(msg.result) }],
					});
				}
			}
			pendingRequests.delete(msg.id);
			break;
		}
		case 'notification': {
			// Broadcast MCP notification to all initialized clients
			for (const [, client] of clients) {
				if (client.initialized) {
					client.ws.send(
						JSON.stringify({
							jsonrpc: '2.0',
							method: msg.method,
							params: msg.params || {},
						})
					);
				}
			}
			break;
		}
		case 'shutdown':
			removeLockFile();
			process.exit(0);
			break;
		default:
			break;
	}
}

// ---------------------------------------------------------------------------
// MCP protocol helpers
// ---------------------------------------------------------------------------

function sendWSResponse(ws, id, result) {
	ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

function sendWSError(ws, id, code, message) {
	ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
}

// MCP tool definitions
const MCP_TOOLS = [
	{
		name: 'getOpenEditors',
		description: 'Get information about all currently open editor tabs in Nova',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'getCurrentSelection',
		description: "Get the active editor's text selection",
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'getLatestSelection',
		description: 'Get the most recent text selection',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'getWorkspaceFolders',
		description: 'Get all workspace folders',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'getDiagnostics',
		description: 'Get IDE diagnostics (errors, warnings) for the workspace or a specific file',
		inputSchema: {
			type: 'object',
			properties: {
				uri: {
					type: 'string',
					description: 'File URI to get diagnostics for. Omit for all files.',
				},
			},
		},
	},
	{
		name: 'openFile',
		description: 'Open a file in the Nova editor, optionally at a specific line',
		inputSchema: {
			type: 'object',
			properties: {
				uri: { type: 'string', description: 'File URI or path to open' },
				line: { type: 'number', description: 'Line number to scroll to' },
				column: { type: 'number', description: 'Column number' },
			},
			required: ['uri'],
		},
	},
	{
		name: 'checkDocumentDirty',
		description: 'Check if a file has unsaved changes',
		inputSchema: {
			type: 'object',
			properties: {
				filePath: { type: 'string', description: 'File path to check' },
			},
			required: ['filePath'],
		},
	},
	{
		name: 'saveDocument',
		description: 'Save a file in the editor',
		inputSchema: {
			type: 'object',
			properties: {
				filePath: { type: 'string', description: 'File path to save' },
			},
			required: ['filePath'],
		},
	},
	{
		name: 'openDiff',
		description: 'Open a diff view (not supported in Nova IDE)',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'closeDiff',
		description: 'Close a diff view (not supported in Nova IDE)',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'closeAllDiffTabs',
		description: 'Close all diff tabs (not supported in Nova IDE)',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'close_tab',
		description: 'Close a tab by URI (not supported in Nova IDE)',
		inputSchema: {
			type: 'object',
			properties: {
				uri: { type: 'string' },
			},
			required: ['uri'],
		},
	},
	{
		name: 'executeCode',
		description: 'Execute code in a Jupyter kernel (not supported in Nova IDE)',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
];

// ---------------------------------------------------------------------------
// MCP message handler
// ---------------------------------------------------------------------------

function handleMCPMessage(sessionId, msg) {
	const client = clients.get(sessionId);
	if (!client) return;

	// JSON-RPC 2.0 notification (no id)
	if (msg.id === undefined || msg.id === null) {
		if (msg.method === 'notifications/initialized') {
			client.initialized = true;
		}
		// Other notifications are ignored
		return;
	}

	// JSON-RPC 2.0 request (has id)
	switch (msg.method) {
		case 'initialize':
			sendWSResponse(client.ws, msg.id, {
				protocolVersion: '2024-11-05',
				capabilities: {
					tools: {},
				},
				serverInfo: {
					name: 'nova-claude-code',
					version: '1.0.0',
				},
			});
			break;

		case 'ping':
			sendWSResponse(client.ws, msg.id, {});
			break;

		case 'tools/list':
			sendWSResponse(client.ws, msg.id, { tools: MCP_TOOLS });
			break;

		case 'tools/call': {
			const toolName = msg.params?.name;
			const toolArgs = msg.params?.arguments || {};

			// Check for unsupported tools that we can handle locally
			const unsupported = ['openDiff', 'closeDiff', 'closeAllDiffTabs', 'close_tab', 'executeCode'];
			if (unsupported.includes(toolName)) {
				sendWSResponse(client.ws, msg.id, {
					content: [
						{
							type: 'text',
							text: JSON.stringify({
								error: `${toolName} is not supported in Nova IDE`,
							}),
						},
					],
					isError: true,
				});
				break;
			}

			// Relay supported tools to Nova extension
			const requestId = crypto.randomUUID();
			pendingRequests.set(requestId, { mcpId: msg.id, sessionId });
			sendToNova({
				type: 'tool_request',
				id: requestId,
				tool: toolName,
				params: toolArgs,
			});

			// Timeout after 10 seconds
			setTimeout(() => {
				if (pendingRequests.has(requestId)) {
					pendingRequests.delete(requestId);
					sendWSError(client.ws, msg.id, -32000, 'Tool request timed out');
				}
			}, 10000);
			break;
		}

		default:
			sendWSError(client.ws, msg.id, -32601, `Method not found: ${msg.method}`);
			break;
	}
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket server
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
	if (req.url === '/health') {
		res.writeHead(200, { 'Content-Type': 'text/plain' });
		res.end('ok');
		return;
	}
	res.writeHead(404);
	res.end();
});

server.on('upgrade', (req, socket, head) => {
	// Validate auth token
	const url = new URL(req.url, `http://127.0.0.1:${args.port}`);
	const token = url.searchParams.get('authToken') || req.headers['x-auth-token'];
	if (args.authToken && token !== args.authToken) {
		socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
		socket.destroy();
		return;
	}

	// WebSocket handshake
	const key = req.headers['sec-websocket-key'];
	if (!key) {
		socket.destroy();
		return;
	}

	const GUID = '258EAFA5-E914-47DA-95CA-5AB5DC11D697';
	const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');

	socket.write(
		'HTTP/1.1 101 Switching Protocols\r\n' +
			'Upgrade: websocket\r\n' +
			'Connection: Upgrade\r\n' +
			`Sec-WebSocket-Accept: ${accept}\r\n` +
			'\r\n'
	);

	// If there's buffered data from the upgrade, prepend it
	if (head && head.length > 0) {
		socket.unshift(head);
	}

	const ws = createWebSocket(socket);
	const sessionId = crypto.randomUUID();
	clients.set(sessionId, { ws, initialized: false });

	sendToNova({ type: 'client_connected', sessionId });

	ws.on('message', (data) => {
		try {
			const msg = JSON.parse(data);
			handleMCPMessage(sessionId, msg);
		} catch (err) {
			sendToNova({
				type: 'error',
				message: `Failed to parse WebSocket message: ${err.message}`,
			});
		}
	});

	ws.on('close', () => {
		clients.delete(sessionId);
		sendToNova({ type: 'client_disconnected', sessionId });
	});

	ws.on('error', (err) => {
		sendToNova({ type: 'error', message: `WebSocket error: ${err.message}` });
		clients.delete(sessionId);
	});
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

function start() {
	const port = args.port || 0; // 0 lets OS pick a free port

	server.listen(port, '127.0.0.1', () => {
		const actualPort = server.address().port;
		args.port = actualPort;
		writeLockFile(actualPort);
		sendToNova({ type: 'ready', port: actualPort });
	});

	server.on('error', (err) => {
		sendToNova({ type: 'error', message: `Server error: ${err.message}` });
		process.exit(1);
	});
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

process.on('SIGTERM', () => {
	removeLockFile();
	process.exit(0);
});

process.on('SIGINT', () => {
	removeLockFile();
	process.exit(0);
});

process.on('exit', () => {
	removeLockFile();
});

// Handle stdin close (Nova extension stopped)
process.stdin.on('end', () => {
	removeLockFile();
	process.exit(0);
});

start();
