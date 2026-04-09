/**
 * StateTracker - Tracks Nova IDE state and provides data for MCP tool responses.
 *
 * Monitors open editors, selections, document state, and provides handlers
 * for MCP tool calls relayed from the bridge process.
 */
class StateTracker {
	constructor() {
		this._bridgeManager = null;
		this._disposables = new CompositeDisposable();
		this._editorDisposables = new Map(); // uri -> CompositeDisposable
		this._selectionDebounceTimer = null;

		// Track existing editors
		if (nova.workspace.textEditors) {
			for (const editor of nova.workspace.textEditors) {
				this._trackEditor(editor);
			}
		}

		// Listen for new editors
		this._disposables.add(
			nova.workspace.onDidAddTextEditor((editor) => {
				this._trackEditor(editor);
			})
		);
	}

	/**
	 * Set the bridge manager reference (called after both are constructed).
	 */
	setBridgeManager(bridgeManager) {
		this._bridgeManager = bridgeManager;
	}

	/**
	 * Start tracking an editor's events.
	 */
	_trackEditor(editor) {
		const uri = editor.document?.uri;
		if (!uri) return;

		// Clean up any previous disposables for this URI
		if (this._editorDisposables.has(uri)) {
			this._editorDisposables.get(uri).dispose();
		}

		const disposables = new CompositeDisposable();

		disposables.add(
			editor.onDidChangeSelection(() => {
				this._onSelectionChanged(editor);
			})
		);

		disposables.add(
			editor.onDidDestroy(() => {
				this._onEditorDestroyed(editor);
			})
		);

		this._editorDisposables.set(uri, disposables);

		// Notify bridge of opened file
		this._sendNotification('ide_opened_file', {
			uri: uri,
			path: editor.document.path,
			syntax: editor.document.syntax,
		});
	}

	/**
	 * Handle selection changes with debouncing.
	 */
	_onSelectionChanged(editor) {
		if (this._selectionDebounceTimer) {
			clearTimeout(this._selectionDebounceTimer);
		}

		this._selectionDebounceTimer = setTimeout(() => {
			const doc = editor.document;
			if (!doc || doc.isClosed) return;

			const selection = this._getSelectionInfo(editor);
			this._sendNotification('ide_selection', {
				uri: doc.uri,
				path: doc.path,
				selection: selection,
			});
		}, 250);
	}

	/**
	 * Clean up when an editor is destroyed.
	 */
	_onEditorDestroyed(editor) {
		const uri = editor.document?.uri;
		if (uri && this._editorDisposables.has(uri)) {
			this._editorDisposables.get(uri).dispose();
			this._editorDisposables.delete(uri);
		}
	}

	/**
	 * Send a notification through the bridge manager.
	 */
	_sendNotification(method, params) {
		if (this._bridgeManager && this._bridgeManager.isRunning()) {
			this._bridgeManager.sendNotification(method, params);
		}
	}

	/**
	 * Get selection info from an editor, converting offsets to line/column.
	 */
	_getSelectionInfo(editor) {
		const range = editor.selectedRange;
		if (!range) return null;

		const doc = editor.document;
		if (!doc || doc.isClosed) return null;

		const text = editor.selectedText || '';
		const startPos = this._offsetToLineColumn(doc, range.start);
		const endPos = this._offsetToLineColumn(doc, range.end);

		return {
			start: startPos,
			end: endPos,
			text: text,
			isEmpty: range.empty,
		};
	}

	/**
	 * Convert a character offset to line/column (1-based).
	 */
	_offsetToLineColumn(doc, offset) {
		// Read text up to the offset
		const textBefore = doc.getTextInRange(new Range(0, offset));
		const lines = textBefore.split('\n');
		return {
			line: lines.length,
			column: lines[lines.length - 1].length + 1,
		};
	}

	// -----------------------------------------------------------------------
	// MCP Tool Handlers
	// -----------------------------------------------------------------------

	/**
	 * Handle an MCP tool request from the bridge.
	 * Returns { result } or { error }.
	 */
	handleToolRequest(tool, params) {
		switch (tool) {
			case 'getOpenEditors':
				return { result: this._getOpenEditors() };
			case 'getCurrentSelection':
			case 'getLatestSelection':
				return { result: this._getCurrentSelection() };
			case 'getWorkspaceFolders':
				return { result: this._getWorkspaceFolders() };
			case 'getDiagnostics':
				return { result: this._getDiagnostics(params) };
			case 'openFile':
				return this._openFile(params);
			case 'checkDocumentDirty':
				return { result: this._checkDocumentDirty(params) };
			case 'saveDocument':
				return this._saveDocument(params);
			default:
				return { error: `Unknown tool: ${tool}` };
		}
	}

	/**
	 * Get info about all open editors.
	 */
	_getOpenEditors() {
		const editors = [];
		const activeEditor = nova.workspace.activeTextEditor;

		for (const editor of nova.workspace.textEditors) {
			const doc = editor.document;
			if (!doc) continue;

			const info = {
				uri: doc.uri,
				path: doc.path,
				fileName: doc.path ? nova.path.basename(doc.path) : null,
				isActive: editor === activeEditor,
				isDirty: doc.isDirty,
				isUntitled: doc.isUntitled,
				syntax: doc.syntax,
				languageId: doc.syntax,
				lineCount: this._getLineCount(doc),
			};

			// Include selection info for active editor
			if (editor === activeEditor) {
				info.selection = this._getSelectionInfo(editor);
			}

			editors.push(info);
		}

		return { editors };
	}

	/**
	 * Get line count for a document.
	 */
	_getLineCount(doc) {
		if (doc.isClosed || doc.length === 0) return 0;
		const fullText = doc.getTextInRange(new Range(0, doc.length));
		return fullText.split('\n').length;
	}

	/**
	 * Get the current text selection.
	 */
	_getCurrentSelection() {
		const editor = nova.workspace.activeTextEditor;
		if (!editor) {
			return { text: '', filePath: null, selection: null };
		}

		const doc = editor.document;
		const selection = this._getSelectionInfo(editor);

		return {
			text: editor.selectedText || '',
			filePath: doc?.path || null,
			fileUrl: doc?.uri || null,
			selection: selection,
		};
	}

	/**
	 * Get workspace folders.
	 */
	_getWorkspaceFolders() {
		const workspacePath = nova.workspace.path;
		if (!workspacePath) {
			return { folders: [], rootPath: null };
		}

		return {
			folders: [
				{
					name: nova.path.basename(workspacePath),
					uri: `file://${workspacePath}`,
					path: workspacePath,
					index: 0,
				},
			],
			rootPath: workspacePath,
		};
	}

	/**
	 * Get diagnostics. Nova doesn't expose other extensions' diagnostics,
	 * so this returns an empty result.
	 */
	_getDiagnostics(_params) {
		return {
			diagnostics: [],
			note: 'Nova IDE does not expose diagnostics from other extensions. This tool returns empty results.',
		};
	}

	/**
	 * Open a file in the editor.
	 */
	_openFile(params) {
		let filePath = params.uri || params.filePath;
		if (!filePath) {
			return { error: 'No file path provided' };
		}

		// Strip file:// prefix
		if (filePath.startsWith('file://')) {
			filePath = decodeURIComponent(filePath.replace('file://', ''));
		}

		const options = {};
		if (params.line) {
			options.line = params.line;
		}
		if (params.column) {
			options.column = params.column;
		}

		// openFile is async but we can't easily await in this context,
		// so we fire and return success
		nova.workspace.openFile(filePath, options);
		return { result: { success: true, filePath } };
	}

	/**
	 * Check if a document has unsaved changes.
	 */
	_checkDocumentDirty(params) {
		const filePath = params.filePath;
		if (!filePath) {
			return { isDirty: false };
		}

		for (const editor of nova.workspace.textEditors) {
			if (editor.document?.path === filePath) {
				return { isDirty: editor.document.isDirty };
			}
		}

		return { isDirty: false, note: 'File not open in editor' };
	}

	/**
	 * Save a document.
	 */
	_saveDocument(params) {
		const filePath = params.filePath;
		if (!filePath) {
			return { error: 'No file path provided' };
		}

		for (const editor of nova.workspace.textEditors) {
			if (editor.document?.path === filePath) {
				editor.save();
				return { result: { success: true } };
			}
		}

		return { error: 'File not open in editor' };
	}

	/**
	 * Dispose all tracked resources.
	 */
	dispose() {
		if (this._selectionDebounceTimer) {
			clearTimeout(this._selectionDebounceTimer);
		}
		for (const [, disposable] of this._editorDisposables) {
			disposable.dispose();
		}
		this._editorDisposables.clear();
		this._disposables.dispose();
	}
}

module.exports = StateTracker;
