#!/usr/bin/env node

/**
 * Claude Code MCP Stdio Proxy for Nova IDE
 *
 * This script acts as a stdio MCP server that Claude Code spawns.
 * It reads the Nova IDE lock file to find the WebSocket bridge,
 * connects to it, and relays MCP messages between Claude (stdin/stdout)
 * and the Nova bridge (WebSocket).
 *
 * Usage:
 *   claude mcp add nova-ide -- node /path/to/stdio-proxy.js [--workspace /path]
 *
 * The --workspace flag narrows which lock file to connect to.
 * Without it, connects to any Nova IDE lock file found.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
	const args = { workspace: process.cwd() };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--workspace' && argv[i + 1]) {
			args.workspace = argv[i + 1];
			i++;
		}
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));

// ---------------------------------------------------------------------------
// Lock file discovery
// ---------------------------------------------------------------------------

function findLockFile() {
	const lockDir = path.join(os.homedir(), '.claude', 'ide');
	let files;
	try {
		files = fs.readdirSync(lockDir).filter((f) => f.endsWith('.lock'));
	} catch (_) {
		return null;
	}

	// Find a Nova lock file whose workspace matches our CWD
	let bestMatch = null;
	for (const file of files) {
		try {
			const data = JSON.parse(fs.readFileSync(path.join(lockDir, file), 'utf8'));

			// Only connect to Nova
			if (data.ideName !== 'Nova') continue;

			// Check PID is alive
			try {
				process.kill(data.pid, 0);
			} catch (_) {
				continue; // Process is dead, skip stale lock
			}

			// Check workspace match: our CWD should be within one of the workspace folders
			const cwd = args.workspace;
			const matches = data.workspaceFolders.some(
				(folder) => cwd === folder || cwd.startsWith(folder + '/')
			);

			if (matches) {
				const port = parseInt(path.basename(file, '.lock'), 10);
				bestMatch = { port, authToken: data.authToken, workspace: data.workspaceFolders[0] };
				break;
			}
		} catch (_) {
			continue;
		}
	}

	return bestMatch;
}

// ---------------------------------------------------------------------------
// Minimal WebSocket client (RFC 6455)
// ---------------------------------------------------------------------------

function connectWebSocket(port, authToken) {
	return new Promise((resolve, reject) => {
		const key = crypto.randomBytes(16).toString('base64');

		const req = http.request({
			hostname: '127.0.0.1',
			port: port,
			path: '/?authToken=' + encodeURIComponent(authToken),
			headers: {
				Upgrade: 'websocket',
				Connection: 'Upgrade',
				'Sec-WebSocket-Key': key,
				'Sec-WebSocket-Version': '13',
			},
		});

		req.on('upgrade', (res, socket, head) => {
			if (head && head.length > 0) {
				socket.unshift(head);
			}
			resolve(createWSClient(socket));
		});

		req.on('error', (err) => {
			reject(err);
		});

		req.setTimeout(5000, () => {
			req.destroy(new Error('Connection timeout'));
		});

		req.end();
	});
}

function parseWSFrame(buffer) {
	if (buffer.length < 2) return null;
	const byte1 = buffer[1];
	let payloadLength = byte1 & 0x7f;
	let offset = 2;

	if (payloadLength === 126) {
		if (buffer.length < 4) return null;
		payloadLength = buffer.readUInt16BE(2);
		offset = 4;
	} else if (payloadLength === 127) {
		if (buffer.length < 10) return null;
		payloadLength = Number(buffer.readBigUInt64BE(2));
		offset = 10;
	}

	const masked = (byte1 & 0x80) !== 0;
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

	const opcode = buffer[0] & 0x0f;
	const fin = (buffer[0] & 0x80) !== 0;
	return { fin, opcode, payload, bytesConsumed: totalLength };
}

function createWSFrame(opcode, payload) {
	const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
	const len = data.length;
	// Client frames MUST be masked
	const mask = crypto.randomBytes(4);
	const masked = Buffer.alloc(len);
	for (let i = 0; i < len; i++) {
		masked[i] = data[i] ^ mask[i % 4];
	}

	let header;
	if (len < 126) {
		header = Buffer.alloc(6);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | len;
		mask.copy(header, 2);
	} else if (len < 65536) {
		header = Buffer.alloc(8);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(len, 2);
		mask.copy(header, 4);
	} else {
		header = Buffer.alloc(14);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(len), 2);
		mask.copy(header, 10);
	}

	return Buffer.concat([header, masked]);
}

function createWSClient(socket) {
	let buffer = Buffer.alloc(0);
	const handlers = { message: [], close: [], error: [] };

	const ws = {
		on(event, fn) {
			if (handlers[event]) handlers[event].push(fn);
		},
		send(data) {
			if (!socket.destroyed) {
				socket.write(createWSFrame(0x01, data));
			}
		},
		close() {
			if (!socket.destroyed) {
				const body = Buffer.alloc(2);
				body.writeUInt16BE(1000, 0);
				socket.write(createWSFrame(0x08, body));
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

			if (frame.opcode === 0x01 && frame.fin) {
				const text = frame.payload.toString('utf8');
				for (const fn of handlers.message) fn(text);
			} else if (frame.opcode === 0x09) {
				// Ping -> Pong
				socket.write(createWSFrame(0x0a, frame.payload));
			} else if (frame.opcode === 0x08) {
				// Close
				socket.write(createWSFrame(0x08, frame.payload));
				socket.end();
				for (const fn of handlers.close) fn();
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
// Main: stdio <-> WebSocket relay
// ---------------------------------------------------------------------------

async function main() {
	const lock = findLockFile();
	if (!lock) {
		// No matching Nova IDE found -- still start as a valid MCP server
		// but report no tools. This way Claude doesn't error out.
		process.stderr.write('nova-ide-proxy: No matching Nova IDE bridge found for ' + args.workspace + '\n');
		runStandalone();
		return;
	}

	process.stderr.write(
		'nova-ide-proxy: Connecting to Nova IDE bridge on port ' + lock.port + ' (workspace: ' + lock.workspace + ')\n'
	);

	let ws;
	try {
		ws = await connectWebSocket(lock.port, lock.authToken);
	} catch (err) {
		process.stderr.write('nova-ide-proxy: Failed to connect: ' + err.message + '\n');
		runStandalone();
		return;
	}

	process.stderr.write('nova-ide-proxy: Connected to Nova IDE bridge\n');

	// Relay: stdin (Claude) -> WebSocket (bridge)
	let stdinBuffer = '';
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (chunk) => {
		stdinBuffer += chunk;
		let idx;
		while ((idx = stdinBuffer.indexOf('\n')) !== -1) {
			const line = stdinBuffer.substring(0, idx);
			stdinBuffer = stdinBuffer.substring(idx + 1);
			if (line.trim()) {
				ws.send(line);
			}
		}
		// Also handle case where data doesn't end with newline
		if (stdinBuffer.trim()) {
			ws.send(stdinBuffer);
			stdinBuffer = '';
		}
	});

	// Relay: WebSocket (bridge) -> stdout (Claude)
	ws.on('message', (data) => {
		process.stdout.write(data + '\n');
	});

	ws.on('close', () => {
		process.stderr.write('nova-ide-proxy: Bridge connection closed\n');
		process.exit(0);
	});

	ws.on('error', (err) => {
		process.stderr.write('nova-ide-proxy: WebSocket error: ' + err.message + '\n');
		process.exit(1);
	});

	process.stdin.on('end', () => {
		ws.close();
		process.exit(0);
	});
}

/**
 * Standalone mode: run as a minimal MCP server with no tools.
 * This prevents Claude from erroring when Nova isn't running.
 */
function runStandalone() {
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
					const msg = JSON.parse(line);
					handleStandaloneMessage(msg);
				} catch (_) {
					// Ignore parse errors
				}
			}
		}
	});

	process.stdin.on('end', () => {
		process.exit(0);
	});
}

function handleStandaloneMessage(msg) {
	if (msg.method === 'initialize') {
		respond(msg.id, {
			protocolVersion: '2024-11-05',
			capabilities: { tools: {} },
			serverInfo: { name: 'nova-ide-proxy', version: '1.0.0' },
		});
	} else if (msg.method === 'tools/list') {
		respond(msg.id, { tools: [] });
	} else if (msg.method === 'ping') {
		respond(msg.id, {});
	} else if (msg.id !== undefined) {
		// Unknown method
		process.stdout.write(
			JSON.stringify({
				jsonrpc: '2.0',
				id: msg.id,
				error: { code: -32601, message: 'Nova IDE is not connected' },
			}) + '\n'
		);
	}
}

function respond(id, result) {
	process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

main().catch((err) => {
	process.stderr.write('nova-ide-proxy: Fatal error: ' + err.message + '\n');
	process.exit(1);
});
