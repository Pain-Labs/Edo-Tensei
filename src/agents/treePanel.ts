import * as path from 'path';
import * as vscode from 'vscode';
import { I18n } from '../i18n';
import { evaluateWhen, getMenu, menuHasCommand, Manifest, MenuItem } from './panelMenu';
import { getPanelHtml } from './treePanelHtml';
import { chooseFolder, getFolders, onDidChooseFolder } from './workspaceFolders';

const message = I18n.getMessage.bind(I18n);

/** One sidebar view shown in the panel. Its name, visibility and menus come from package.json. */
export interface PanelView {
    id: string;
    provider: vscode.TreeDataProvider<any>;
    description?(): string | undefined;
}

interface PanelRow {
    key: string;
    depth: number;
    label: string;
    description: string;
    tooltip: string;
    icon: string;
    color?: string;
    expandable: boolean;
    expanded: boolean;
    opens: boolean;
    inline: MenuItem[];
}

type PanelMessage =
    | { type: 'ready' | 'changeFolder' }
    | { type: 'toggle'; key: string; expanded: boolean }
    | { type: 'toggleView'; view: string }
    | { type: 'open' | 'menu' | 'hover'; key: string }
    | { type: 'run'; command: string; key?: string; view?: string };

type ViewManifest = Manifest & { contributes: { views: Record<string, Array<{ id: string; name: string; when?: string }>> } };

/** Lets the user pick a session folder or another local one. Returns whether a folder was chosen. */
export async function changeFolder(): Promise<boolean> {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
    const choice = await vscode.window.showQuickPick([
        ...folders.map(f => ({ label: f.name, description: f.uri.fsPath, uri: f.uri as vscode.Uri | undefined })),
        { label: message('agents.browse'), description: '', uri: undefined }
    ], { placeHolder: message('agents.pickFolder'), matchOnDescription: true });
    if (!choice) { return false; }

    const uri = choice.uri ?? (await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false
    }))?.[0];
    if (!uri) { return false; }
    if (uri.scheme !== 'file') {
        void vscode.window.showWarningMessage(message('agents.localOnly'));
        return false;
    }
    // Choosing the session's own folder makes the panel follow the session again.
    chooseFolder(choice.uri && folders.length === 1 ? undefined : uri);
    return true;
}

/**
 * Shows the sidebar's views in a webview tab of the Agents Window, where VS Code does not show views
 * contributed by extensions. It draws the items of the same providers and offers the same menus.
 */
export class TreePanel {
    private readonly expanded = new Map<string, boolean>();
    private readonly collapsedViews = new Set<string>();
    private readonly closedKey: string;
    private items = new Map<string, { item: vscode.TreeItem; view: PanelView }>();
    private panel: vscode.WebviewPanel | undefined;
    private timer: NodeJS.Timeout | undefined;
    private refreshing = false;
    private refreshAgain = false;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly type: string,
        private readonly views: PanelView[]
    ) {
        this.closedKey = `${type}.closed`;
        const update = () => this.scheduleRefresh();
        for (const view of views) {
            if (view.provider.onDidChangeTreeData) { context.subscriptions.push(view.provider.onDidChangeTreeData(update)); }
        }
        context.subscriptions.push(
            onDidChooseFolder(update),
            vscode.workspace.onDidChangeConfiguration(update),
            vscode.workspace.onDidChangeWorkspaceFolders(() => {
                this.autoOpen();
                update();
            }),
            { dispose: () => clearTimeout(this.timer) }
        );
    }

    /** Opens the panel once a session has a folder, unless the user closed it last time. */
    autoOpen(): void {
        if (!this.panel && getFolders().length > 0 && !this.context.globalState.get(this.closedKey)) { this.create(true); }
    }

    async open(): Promise<void> {
        await this.context.globalState.update(this.closedKey, undefined);
        if (this.panel) { this.panel.reveal(); } else { this.create(false); }
    }

    private create(preserveFocus: boolean): void {
        const title = message('agents.panel.title');
        const panel = vscode.window.createWebviewPanel(this.type, title,
            { viewColumn: vscode.ViewColumn.One, preserveFocus }, { enableScripts: true, localResourceRoots: [] });
        this.panel = panel;
        panel.onDidDispose(() => {
            // Not reported when the whole window closes.
            this.panel = undefined;
            void this.context.globalState.update(this.closedKey, true);
        });
        panel.webview.onDidReceiveMessage(async (m: PanelMessage) => {
            try {
                await this.handle(m);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                void vscode.window.showErrorMessage(message('agents.failed', reason));
            }
        });
        panel.webview.html = getPanelHtml(title, message('agents.panel.changeFolder'));
    }

    private async handle(m: PanelMessage): Promise<void> {
        switch (m.type) {
            case 'ready':
                await this.refresh();
                return;
            case 'changeFolder':
                await changeFolder();
                return;
            case 'toggleView':
                if (!this.collapsedViews.delete(m.view)) { this.collapsedViews.add(m.view); }
                await this.refresh();
                return;
            case 'toggle':
                this.expanded.set(m.key, m.expanded);
                await this.refresh();
                return;
            case 'open': {
                const command = this.items.get(m.key)?.item.command;
                if (command) { await vscode.commands.executeCommand(command.command, ...(command.arguments ?? [])); }
                return;
            }
            case 'menu':
                await this.panel?.webview.postMessage({ type: 'menu', key: m.key, items: this.itemMenu(m.key) });
                return;
            case 'hover': {
                const entry = this.items.get(m.key);
                if (!entry?.view.provider.resolveTreeItem) { return; }
                const token = new vscode.CancellationTokenSource().token;
                const item = await entry.view.provider.resolveTreeItem(entry.item, entry.item, token) ?? entry.item;
                await this.panel?.webview.postMessage({ type: 'tooltip', key: m.key, text: toPlainText(item.tooltip) });
                return;
            }
            case 'run':
                await this.run(m);
        }
    }

    private get manifest(): ViewManifest { return this.context.extension.packageJSON; }

    private menuContext(viewId: string, item?: vscode.TreeItem): Record<string, unknown> {
        const values: Record<string, unknown> = { view: viewId, viewItem: item?.contextValue, isSessionsWindow: true };
        return new Proxy(values, {
            get: (target, key: string) => key.startsWith('config.')
                ? vscode.workspace.getConfiguration().get(key.slice('config.'.length)) : target[key]
        });
    }

    private itemMenu(key: string, inline = false): MenuItem[] {
        const entry = this.items.get(key);
        return entry ? getMenu(this.manifest, 'view/item/context', [this.menuContext(entry.view.id, entry.item)], inline) : [];
    }

    private toolbar(viewId: string): MenuItem[] {
        return getMenu(this.manifest, 'view/title', [this.menuContext(viewId)]).filter(item => item.command);
    }

    /** Runs a command that is on a menu, with the item as its argument, as VS Code does for a tree. */
    private async run({ command, key, view }: { command: string; key?: string; view?: string }): Promise<void> {
        if (key === undefined) {
            if (view && menuHasCommand(this.toolbar(view), command)) { await vscode.commands.executeCommand(command); }
        } else if (menuHasCommand([...this.itemMenu(key), ...this.itemMenu(key, true)], command)) {
            await vscode.commands.executeCommand(command, this.items.get(key)!.item);
        }
    }

    private scheduleRefresh(): void {
        clearTimeout(this.timer);
        if (this.panel) { this.timer = setTimeout(() => void this.refresh(), 30); }
    }

    private async refresh(): Promise<void> {
        if (this.refreshing) {
            this.refreshAgain = true;
            return;
        }
        this.refreshing = true;
        try {
            do {
                this.refreshAgain = false;
                const views = await this.buildViews();
                await this.panel?.webview.postMessage({
                    type: 'state', views, folder: getFolders().map(folder => folder.uri.fsPath).join(', ')
                });
            } while (this.refreshAgain);
        } finally {
            this.refreshing = false;
        }
    }

    /** The visible views with their visible rows, top to bottom. */
    private async buildViews() {
        const items: typeof this.items = new Map();
        const views: Array<{ id: string; name: string; description: string; collapsed: boolean; toolbar: MenuItem[]; rows: PanelRow[]; empty: string }> = [];
        const names = Object.values(this.manifest.contributes.views).flat();
        for (const view of this.views) {
            const { name, when } = names.find(entry => entry.id === view.id)!;
            if (!evaluateWhen(when, this.menuContext(view.id))) { continue; }
            const collapsed = this.collapsedViews.has(view.id);
            const rows: PanelRow[] = [];
            if (!collapsed) { await this.addRows(view, undefined, view.id, 0, rows, items); }
            views.push({
                id: view.id, name, collapsed, rows, toolbar: this.toolbar(view.id), description: view.description?.() ?? '',
                empty: collapsed || rows.length > 0 ? '' : message(getFolders().length > 0 ? 'agents.empty' : 'agents.noFolder')
            });
        }
        this.items = items;
        for (const row of views.flatMap(view => view.rows)) {
            row.inline = this.itemMenu(row.key, true).filter(item => item.command);
        }
        return views;
    }

    private async addRows(view: PanelView, parent: unknown, parentKey: string, depth: number,
        rows: PanelRow[], items: typeof this.items): Promise<void> {
        for (const element of await view.provider.getChildren(parent) ?? []) {
            const item = await view.provider.getTreeItem(element);
            const label = typeof item.label === 'string' ? item.label : item.label?.label
                ?? (item.resourceUri ? path.basename(item.resourceUri.fsPath) : '');
            const base = `${parentKey}/${item.id ?? label}`;
            let key = base;
            for (let n = 2; items.has(key); n++) { key = `${base}#${n}`; }
            items.set(key, { item, view });

            const expandable = !!item.collapsibleState;
            // As in a tree view, the item decides only until the user expands or collapses it.
            const expanded = expandable && (this.expanded.get(key) ?? item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded);
            const icon = item.iconPath instanceof vscode.ThemeIcon ? item.iconPath : undefined;
            rows.push({
                key, depth, label, expandable, expanded, opens: !!item.command, inline: [],
                description: typeof item.description === 'string' ? item.description : '',
                tooltip: toPlainText(item.tooltip) || label,
                icon: icon?.id ?? '',
                color: icon?.color?.id
            });
            if (expanded) { await this.addRows(view, element, key, depth + 1, rows, items); }
        }
    }
}

/** Undoes the Markdown of the sidebar's tooltips, except inside code blocks. */
function toPlainText(tooltip: vscode.TreeItem['tooltip']): string {
    if (typeof tooltip === 'string' || !tooltip) { return tooltip ?? ''; }
    return tooltip.value.split(/^```.*$/m).map((part, i) => i % 2 ? part.trim() : part
        .replace(/&nbsp;/g, ' ').replace(/^---$/gm, '').replace(/`([^`]*)`/g, '$1')
        .replace(/(^|[^\\])\*+/g, '$1')
        .replace(/ *\n\s*\n/g, '\n').trim()).filter(Boolean).join('\n');
}
