import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import * as vscode from 'vscode';
import { changeFolder, PanelView, TreePanel } from '../../agents/treePanel';
import { chooseFolder, getFolders, isAgentsWindow } from '../../agents/workspaceFolders';

const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'));
const ws = vscode.workspace as any;
const win = vscode.window as any;
const execute = vi.spyOn(vscode.commands, 'executeCommand') as unknown as Mock;
win.showErrorMessage = vi.fn();
win.showQuickPick = vi.fn();
const folder = (name: string) => ({ name, index: 0, uri: { scheme: 'file', fsPath: path.join('/work', name) } });
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

function item(label: string, more: Record<string, unknown> = {}) {
    return Object.assign(new vscode.TreeItem(label, 0), { contextValue: 'sessionItem', ...more });
}

describe('TreePanel', () => {
    let send: (message: unknown) => Promise<void>;
    let close: () => void;
    let posted: any[];
    let changed: () => void;
    let foldersChanged: () => void;
    let globalState: Map<string, unknown>;
    let roots: any[];
    let getChildren: Mock;
    let panel: TreePanel;
    const resolveTreeItem = vi.fn();

    test('resolves the full tooltip when the mouse rests on a row', async () => {
        resolveTreeItem.mockImplementationOnce(async (value: vscode.TreeItem) => Object.assign(value, { tooltip: '12 messages' }));
        panel.autoOpen();
        await send({ type: 'ready' });
        await send({ type: 'hover', key: rows()[1].key });
        expect(posted.at(-1)).toEqual({ type: 'tooltip', key: rows()[1].key, text: '12 messages' });
    });

    const state = () => posted.filter(m => m.type === 'state').at(-1);
    const rows = () => state().views[0].rows;
    const labels = () => rows().map((row: any) => `${'  '.repeat(row.depth)}${row.label}`);

    beforeEach(() => {
        vi.clearAllMocks();
        posted = [];
        globalState = new Map();
        ws.workspaceFolders = [folder('project')];
        ws.onDidChangeWorkspaceFolders = (listener: () => void) => { foldersChanged = listener; return { dispose() { } }; };
        const version = item('v1', { contextValue: 'sessionItem' });
        roots = [item('First', { collapsibleState: 1, command: { command: 'edoTensei.viewParsedSession', arguments: ['x'] } }), item('Second')];
        getChildren = vi.fn(async (parent?: unknown) => parent ? [version] : roots);
        win.createWebviewPanel = vi.fn(() => ({
            reveal: vi.fn(),
            onDidDispose: (listener: () => void) => { close = listener; },
            webview: {
                postMessage: async (message: unknown) => { posted.push(JSON.parse(JSON.stringify(message))); },
                onDidReceiveMessage: (listener: typeof send) => { send = listener; }
            }
        }));
        const views: PanelView[] = [{
            id: 'sessionHandoffView', description: () => 'scope',
            provider: {
                getChildren, resolveTreeItem, getTreeItem: (element: vscode.TreeItem) => element,
                onDidChangeTreeData: (listener: () => void) => { changed = listener; return { dispose() { } }; }
            } as any
        }];
        panel = new TreePanel({
            subscriptions: [], extension: { packageJSON: manifest },
            globalState: { get: (key: string) => globalState.get(key), update: async (key: string, value: unknown) => { globalState.set(key, value); } }
        } as any, 'test', views);
    });
    afterEach(() => {
        chooseFolder(undefined);
        ws.workspaceFolders = undefined;
        delete ws.isAgentManaged;
    });

    test('opens once there is a folder, and stays closed after the user closed it', async () => {
        ws.workspaceFolders = undefined;
        panel.autoOpen();
        expect(win.createWebviewPanel).not.toHaveBeenCalled();
        ws.workspaceFolders = [folder('project')];
        foldersChanged();
        expect(win.createWebviewPanel).toHaveBeenCalledTimes(1);
        close();
        foldersChanged();
        expect(win.createWebviewPanel).toHaveBeenCalledTimes(1);
        await panel.open();
        expect(win.createWebviewPanel).toHaveBeenCalledTimes(2);
    });

    test('shows the views with their toolbar and rows, and loads children only when expanded', async () => {
        panel.autoOpen();
        await send({ type: 'ready' });
        expect(state().views[0]).toMatchObject({ id: 'sessionHandoffView', description: 'scope', empty: '' });
        expect(state().views[0].toolbar.map((i: any) => i.command)).toContain('edoTensei.scanAllIdes');
        expect(labels()).toEqual(['First', 'Second']);
        expect(rows()[0]).toMatchObject({ opens: true, expandable: true });
        expect(getChildren).toHaveBeenCalledTimes(1);
        await send({ type: 'toggle', key: rows()[0].key, expanded: true });
        expect(labels()).toEqual(['First', '  v1', 'Second']);
        roots = [...roots, item('Second')];
        changed();
        await settle();
        expect(labels()).toEqual(['First', '  v1', 'Second', 'Second']);
        expect(new Set(rows().map((row: any) => row.key)).size).toBe(4);
    });

    test('collapses a view and explains an empty one', async () => {
        panel.autoOpen();
        await send({ type: 'toggleView', view: 'sessionHandoffView' });
        expect(state().views[0]).toMatchObject({ collapsed: true, rows: [], empty: '' });
        roots = [];
        await send({ type: 'toggleView', view: 'sessionHandoffView' });
        expect(state().views[0].empty).toBe('agents.empty');
        ws.workspaceFolders = [];
        await send({ type: 'ready' });
        expect(state().views[0].empty).toBe('agents.noFolder');
    });

    test('shows changes that arrive while it is loading', async () => {
        let finish = () => { };
        getChildren.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([item('Old')]); }));
        panel.autoOpen();
        const first = send({ type: 'ready' });
        await send({ type: 'ready' });
        finish();
        await first;
        expect(labels()).toEqual(['First', 'Second']);
    });

    test('runs commands with the item, but only those on its menus', async () => {
        panel.autoOpen();
        await send({ type: 'ready' });
        const key = rows()[1].key;
        await send({ type: 'run', command: 'edoTensei.copyContextPrompt', key });
        expect(execute).toHaveBeenLastCalledWith('edoTensei.copyContextPrompt', roots[1]);
        await send({ type: 'open', key: rows()[0].key });
        expect(execute).toHaveBeenLastCalledWith('edoTensei.viewParsedSession', 'x');
        await send({ type: 'run', command: 'edoTensei.scanAllIdes', view: 'sessionHandoffView' });
        expect(execute).toHaveBeenLastCalledWith('edoTensei.scanAllIdes');
        execute.mockClear();
        await send({ type: 'run', command: 'workbench.action.quit', key });
        await send({ type: 'run', command: 'edoTensei.refreshIde', key });
        await send({ type: 'run', command: 'workbench.action.quit', view: 'sessionHandoffView' });
        await send({ type: 'run', command: 'edoTensei.copyContextPrompt', key: 'gone' });
        expect(execute).not.toHaveBeenCalled();
    });

    test('reports a failing command', async () => {
        panel.autoOpen();
        await send({ type: 'ready' });
        execute.mockRejectedValueOnce(new Error('busy'));
        await send({ type: 'run', command: 'edoTensei.exportSession', key: rows()[1].key });
        expect(win.showErrorMessage).toHaveBeenCalledTimes(1);
    });

    test('shows Markdown tooltips as plain text and keeps the text of code blocks', async () => {
        roots = [item('Tip', { tooltip: new vscode.MarkdownString('**Title**\n\n**Path** C:\\a\\.b  \n`x`\n\n---\n\n```text\n**raw**\n```\n') })];
        panel.autoOpen();
        await send({ type: 'ready' });
        expect(rows()[0].tooltip.split('\n').map((line: string) => line.trim()).filter(Boolean)).toEqual(['Title', 'Path C:\\a\\.b', 'x', '**raw**']);
    });
});

describe('folders of the Agents Window', () => {
    afterEach(() => {
        chooseFolder(undefined);
        ws.workspaceFolders = undefined;
        delete ws.isAgentManaged;
    });

    test('is detected only when VS Code says so', () => {
        expect(isAgentsWindow()).toBe(false);
        ws.isAgentManaged = true;
        expect(isAgentsWindow()).toBe(true);
    });

    test('a chosen folder replaces the session folder until the session folder is chosen again', async () => {
        ws.workspaceFolders = [folder('project')];
        win.showQuickPick.mockImplementationOnce(async (items: any[]) => items.at(-1));
        win.showOpenDialog = vi.fn(async () => [folder('other').uri]);
        expect(await changeFolder()).toBe(true);
        expect(getFolders().map(f => f.name)).toEqual(['other']);
        win.showQuickPick.mockImplementationOnce(async (items: any[]) => items[0]);
        expect(await changeFolder()).toBe(true);
        ws.workspaceFolders = [folder('next')];
        expect(getFolders().map(f => f.name)).toEqual(['next']);
    });

    test('refuses folders that are not on this computer', async () => {
        ws.workspaceFolders = [folder('project')];
        win.showQuickPick.mockImplementationOnce(async (items: any[]) => items.at(-1));
        win.showOpenDialog = vi.fn(async () => [{ scheme: 'vscode-vfs', fsPath: '/x' }]);
        expect(await changeFolder()).toBe(false);
        expect(getFolders().map(f => f.name)).toEqual(['project']);
    });
});
