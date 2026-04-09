/**
 * SidebarProvider - TreeView data provider for the Claude Code status sidebar.
 *
 * Displays: server status, port, connected clients, workspace path.
 */
class SidebarProvider {
	constructor(bridgeManager) {
		this._bridgeManager = bridgeManager;
	}

	getChildren(element) {
		// No nested items
		if (element) return [];

		const items = [];
		const status = this._bridgeManager.status;

		items.push({
			id: 'status',
			label: 'Server',
			value: status.charAt(0).toUpperCase() + status.slice(1),
			icon: status === 'running' ? 'sidebar-running' : status === 'error' ? '__builtin.warning' : '__builtin.remove',
		});

		if (status === 'running') {
			items.push({
				id: 'port',
				label: 'Port',
				value: String(this._bridgeManager.port),
			});

			items.push({
				id: 'clients',
				label: 'Connected Clients',
				value: String(this._bridgeManager.connectedClients),
			});

			if (nova.workspace.path) {
				items.push({
					id: 'workspace',
					label: 'Workspace',
					value: nova.path.basename(nova.workspace.path),
				});
			}
		} else if (status === 'error') {
			items.push({
				id: 'error-hint',
				label: 'Hint',
				value: 'Use refresh button to restart',
			});
		}

		return items;
	}

	getTreeItem(element) {
		const item = new TreeItem(element.label, TreeItemCollapsibleState.None);
		item.descriptiveText = element.value;
		item.identifier = element.id;
		if (element.icon) {
			item.image = element.icon;
		}
		return item;
	}
}

module.exports = SidebarProvider;
