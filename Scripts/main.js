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

function getConfig(key, defaultValue) {
	let value = nova.workspace.config.get(key);
	if (value === null || value === undefined) {
		value = nova.config.get(key);
	}
	return value !== null && value !== undefined ? value : defaultValue;
}
