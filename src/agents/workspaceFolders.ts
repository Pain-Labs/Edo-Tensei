import * as path from 'path';
import * as vscode from 'vscode';

export function isAgentsWindow(): boolean {
    // Not part of the API on older versions of VS Code (minimum supported editor is 1.79).
    return (vscode.workspace as typeof vscode.workspace & { isAgentManaged?: boolean }).isAgentManaged === true;
}

/**
 * The folders the extension works with: the workspace folders, or the one folder the user chose
 * in the Agents Window panel, which need not belong to the current session.
 */
let chosenFolder: vscode.WorkspaceFolder | undefined;
const listeners = new Set<() => void>();

export function chooseFolder(uri: vscode.Uri | undefined): void {
    chosenFolder = uri && { uri, name: path.basename(uri.fsPath) || uri.fsPath, index: 0 };
    listeners.forEach(listener => listener());
}

export function onDidChooseFolder(listener: () => void): vscode.Disposable {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
}

export function getFolders(): readonly vscode.WorkspaceFolder[] {
    return chosenFolder ? [chosenFolder] : vscode.workspace.workspaceFolders ?? [];
}
