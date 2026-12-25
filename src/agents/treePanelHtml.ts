import { randomBytes } from 'crypto';
import { ICONS } from './panelIcons';

const STYLE = `
html, body { height: 100%; }
body { display: flex; flex-direction: column; margin: 0; padding: 0; color: var(--vscode-foreground);
    font-size: var(--vscode-font-size); user-select: none; }
header { display: flex; align-items: center; gap: 2px; padding: 6px 8px 6px 12px;
    border-bottom: 1px solid var(--vscode-widget-border, transparent); }
#where { flex: 1; min-width: 0; margin-right: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    color: var(--vscode-descriptionForeground); }
#views { flex: 1; overflow: auto; padding-bottom: 12px; }
.view header { height: 26px; padding: 0 8px 0 4px; border: 0; background: var(--vscode-sideBarSectionHeader-background, var(--vscode-editor-background)); }
.view header .name { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 0; padding: 2px; text-align: left; font-weight: 600; }
.view header .description { font-weight: normal; }
.view > :first-child { position: sticky; top: 0; }
.toolbar { display: flex; }
.empty { margin: 4px 12px 8px 28px; color: var(--vscode-descriptionForeground); }
.spin { animation: spin 1.5s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.icon { padding: 3px; border-radius: 4px; line-height: 0; }
.icon:hover { background: var(--vscode-toolbar-hoverBackground); }
svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.1;
    stroke-linecap: round; stroke-linejoin: round; }
/* The margin keeps a row that is scrolled into view out from under the sticky header. */
.row { display: flex; align-items: center; gap: 5px; height: 24px; padding-right: 8px; cursor: pointer; scroll-margin-top: 30px; }
.row:hover { background: var(--vscode-list-hoverBackground); }
.row.selected { background: var(--vscode-list-inactiveSelectionBackground); }
#views:focus-within .row.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.twistie { width: 16px; line-height: 0; flex: none; }
.twistie svg { transition: transform 0.1s; }
[aria-expanded="true"] > .twistie svg, .name[aria-expanded="true"] > svg { transform: rotate(90deg); }
.label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.description { flex: 1 1 0; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0.7; font-size: 0.9em; }
.inline { display: flex; visibility: hidden; }
.row:hover .inline, .row:focus .inline, .row:focus-within .inline, .row.selected .inline { visibility: visible; }
#menu { position: fixed; z-index: 1; min-width: 200px; max-width: calc(100% - 8px); max-height: calc(100% - 8px); overflow: auto;
    box-sizing: border-box; padding: 4px; border-radius: 5px; color: var(--vscode-menu-foreground);
    background: var(--vscode-menu-background); border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border));
    box-shadow: 0 2px 8px var(--vscode-widget-shadow); }
#menu button { display: flex; align-items: center; width: 100%; padding: 4px 10px; border-radius: 3px; text-align: left; }
#menu button:hover, #menu button:focus { outline: none; color: var(--vscode-menu-selectionForeground); background: var(--vscode-menu-selectionBackground); }
#menu button svg { margin-left: auto; }
#menu button[aria-expanded="true"] svg { transform: rotate(90deg); }
#menu [role="group"] { padding-left: 14px; }
#menu hr { margin: 4px 0; border: 0; border-top: 1px solid var(--vscode-menu-separatorBackground); }
[hidden] { display: none !important; }
`;

// Names and paths come from the workspace: the script only ever sets them as text, never as HTML.
const SCRIPT = `
const vscode = acquireVsCodeApi();
const byId = id => document.getElementById(id);
const tree = byId('views');
const menu = byId('menu');
let rows = [];
let focusKey;
let selectedKey;
let hoverTimer;
let menuAt = { x: 0, y: 0 };

function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
}
function svg(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const node = document.createElementNS(ns, 'svg');
    node.setAttribute('viewBox', '0 0 16 16');
    node.setAttribute('aria-hidden', 'true');
    node.appendChild(document.createElementNS(ns, 'path')).setAttribute('d', ICONS[name.split('~')[0]] || '');
    if (name.endsWith('~spin')) node.classList.add('spin');
    return node;
}
function iconButton(title, icon, onClick) {
    const node = el('button', 'icon');
    node.title = title;
    node.setAttribute('aria-label', title);
    node.appendChild(svg(icon));
    node.onclick = event => { event.stopPropagation(); onClick(); };
    return node;
}
const rowNodes = () => [...tree.querySelectorAll('.row')];
const rowNode = key => rowNodes().find(node => node.dataset.key === key);
const indexOf = key => rows.findIndex(row => row.key === key);

function renderRow(row) {
    const node = el('div', 'row' + (row.key === selectedKey ? ' selected' : ''));
    node.dataset.key = row.key;
    node.title = row.tooltip;
    node.tabIndex = -1;
    node.style.paddingLeft = (8 + row.depth * 14) + 'px';
    node.setAttribute('role', 'treeitem');
    node.setAttribute('aria-level', String(row.depth + 1));
    node.setAttribute('aria-selected', String(row.key === selectedKey));
    if (row.expandable) node.setAttribute('aria-expanded', String(row.expanded));
    const twistie = node.appendChild(el('span', 'twistie'));
    if (row.expandable) {
        twistie.appendChild(svg('chevron'));
        twistie.onclick = event => { event.stopPropagation(); toggle(row, !row.expanded); };
    }
    const icon = node.appendChild(svg(row.icon));
    if (row.color) icon.style.color = 'var(--vscode-' + row.color.replace(/\\./g, '-') + ')';
    node.append(el('span', 'label', row.label), el('span', 'description', row.description));
    const inline = node.appendChild(el('span', 'inline'));
    for (const action of row.inline) {
        const button = inline.appendChild(iconButton(action.title, action.icon,
            () => vscode.postMessage({ type: 'run', command: action.command, key: row.key })));
        button.tabIndex = -1;
        button.dataset.command = action.command;
    }
    return node;
}
function renderHeader(view) {
    const header = el('header');
    const name = header.appendChild(el('button', 'name'));
    name.append(svg('chevron'), el('span', '', view.name), el('span', 'description', view.description));
    name.setAttribute('aria-expanded', String(!view.collapsed));
    name.onclick = () => vscode.postMessage({ type: 'toggleView', view: view.id });
    const toolbar = header.appendChild(el('span', 'toolbar'));
    for (const item of view.toolbar) {
        const button = toolbar.appendChild(iconButton(item.title, item.icon,
            () => vscode.postMessage({ type: 'run', command: item.command, view: view.id })));
        button.dataset.command = item.command;
    }
    return header;
}
/** Shows the items in this order and leaves unchanged nodes in place, so that updates do not interrupt a click. */
function sync(parent, items, keyOf, render) {
    const wanted = new Map(items.map(item => [keyOf(item), { item, json: JSON.stringify(item) }]));
    const nodes = new Map();
    for (const node of [...parent.children]) {
        if (node.json && node.json === wanted.get(node.key)?.json) nodes.set(node.key, node); else node.remove();
    }
    [...wanted].forEach(([key, { item, json }], i) => {
        let node = nodes.get(key);
        if (!node) {
            node = render(item);
            node.key = key;
            node.json = json;
        }
        if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null);
    });
}
function renderView(id) {
    const section = el('section', 'view');
    section.dataset.view = id;
    section.append(el('div'), el('div'), el('p', 'empty'));
    section.children[1].setAttribute('role', 'tree');
    return section;
}
function updateView({ rows, empty, ...view }) {
    const [header, list, note] = [...tree.children].find(node => node.dataset.view === view.id).children;
    sync(header, [view], v => v.id, renderHeader);
    list.setAttribute('aria-label', view.name);
    sync(list, rows, row => row.key, renderRow);
    note.textContent = empty;
    note.hidden = !empty;
}
function setFocus(key, scroll) {
    focusKey = key;
    for (const node of rowNodes()) node.tabIndex = node.dataset.key === key ? 0 : -1;
    const node = rowNode(key);
    if (node && scroll) node.scrollIntoView({ block: 'nearest' });
    return node;
}
function toggle(row, expanded) { vscode.postMessage({ type: 'toggle', key: row.key, expanded }); }
function select(key) {
    selectedKey = key;
    for (const node of rowNodes()) {
        const selected = node.dataset.key === key;
        node.classList.toggle('selected', selected);
        node.setAttribute('aria-selected', String(selected));
    }
}
function activate(row) {
    setFocus(row.key).focus();
    select(row.key);
    // As in a tree view, only the arrow expands an item that opens something.
    if (row.opens) vscode.postMessage({ type: 'open', key: row.key });
    else if (row.expandable) toggle(row, !row.expanded);
}

function requestMenu(key, x, y) {
    menuAt = { x, y };
    setFocus(key).focus();
    vscode.postMessage({ type: 'menu', key });
}
function closeMenu() {
    if (menu.hidden) return;
    menu.hidden = true;
    const node = rowNode(focusKey);
    if (node) node.focus();
}
function menuItems(items, key) {
    const list = [];
    for (const item of items) {
        if (item.separator) { list.push(el('hr')); continue; }
        const button = el('button', '', item.title);
        button.setAttribute('role', 'menuitem');
        list.push(button);
        if (item.children) {
            const group = el('div');
            group.setAttribute('role', 'group');
            group.hidden = true;
            group.append(...menuItems(item.children, key));
            button.appendChild(svg('chevron'));
            button.setAttribute('aria-expanded', 'false');
            button.onclick = () => {
                group.hidden = !group.hidden;
                button.setAttribute('aria-expanded', String(!group.hidden));
                placeMenu();
            };
            list.push(group);
        } else {
            button.dataset.command = item.command;
            button.onclick = () => { closeMenu(); vscode.postMessage({ type: 'run', command: item.command, key }); };
        }
    }
    return list;
}
function placeMenu() {
    menu.style.left = Math.max(4, Math.min(menuAt.x, innerWidth - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(menuAt.y, innerHeight - menu.offsetHeight - 4)) + 'px';
}
menu.addEventListener('keydown', event => {
    event.stopPropagation();
    const buttons = [...menu.querySelectorAll('button')].filter(button => !button.closest('[hidden]'));
    const at = buttons.indexOf(document.activeElement);
    const expandable = document.activeElement.getAttribute('aria-expanded');
    if (event.key === 'Escape' || event.key === 'Tab') closeMenu();
    else if (event.key === 'ArrowDown') buttons[(at + 1) % buttons.length].focus();
    else if (event.key === 'ArrowUp') buttons[(at + buttons.length - 1) % buttons.length].focus();
    else if (event.key === 'ArrowRight' && expandable === 'false') document.activeElement.click();
    else if (event.key === 'ArrowLeft' && expandable === 'true') document.activeElement.click();
    else return;
    event.preventDefault();
});
document.addEventListener('mousedown', event => { if (!menu.contains(event.target)) closeMenu(); });
addEventListener('blur', () => { menu.hidden = true; });

const rowAt = event => {
    const node = event.target.closest && event.target.closest('.row');
    return node && rows[indexOf(node.dataset.key)];
};
tree.addEventListener('click', event => {
    const row = rowAt(event);
    if (row) activate(row);
});
tree.addEventListener('mouseover', event => {
    clearTimeout(hoverTimer);
    const row = rowAt(event);
    if (row) hoverTimer = setTimeout(() => vscode.postMessage({ type: 'hover', key: row.key }), 200);
});
document.addEventListener('contextmenu', event => {
    event.preventDefault();
    const row = rowAt(event);
    if (row) requestMenu(row.key, event.clientX, event.clientY);
});
tree.addEventListener('keydown', event => {
    const at = indexOf(focusKey);
    const row = rows[at];
    if (!row || event.altKey || !event.target.classList.contains('row')) return;
    const move = to => {
        const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
        setFocus(next.key, true).focus();
    };
    if (event.key === 'ArrowDown') move(at + 1);
    else if (event.key === 'ArrowUp') move(at - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(rows.length - 1);
    else if (event.key === 'ArrowRight') {
        if (row.expandable && !row.expanded) toggle(row, true); else if (row.expandable) move(at + 1);
    } else if (event.key === 'ArrowLeft') {
        if (row.expanded) toggle(row, false);
        else move(rows.slice(0, at).map(r => r.depth).lastIndexOf(row.depth - 1));
    } else if (event.key === 'Enter' || event.key === ' ') activate(row);
    else if (event.key === 'Escape') select();
    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        const box = rowNode(row.key).getBoundingClientRect();
        requestMenu(row.key, box.left + 40, box.bottom);
    } else return;
    event.preventDefault();
});

byId('folder').append(svg('folder-opened'));
byId('folder').onclick = () => vscode.postMessage({ type: 'changeFolder' });
addEventListener('message', ({ data }) => {
    if (data.type === 'state') {
        const focused = document.activeElement.closest('.row');
        const top = tree.scrollTop;
        rows = data.views.flatMap(view => view.rows);
        byId('where').textContent = byId('where').title = data.folder;
        sync(tree, data.views.map(view => view.id), id => id, renderView);
        data.views.forEach(updateView);
        tree.scrollTop = top;
        if (indexOf(focusKey) < 0) focusKey = rows[0] && rows[0].key;
        const node = setFocus(focusKey);
        if (focused && node && node !== document.activeElement) node.focus({ preventScroll: true });
    } else if (data.type === 'menu') {
        menu.replaceChildren(...menuItems(data.items, data.key));
        menu.hidden = data.items.length === 0;
        if (menu.hidden) return;
        placeMenu();
        menu.querySelector('button').focus();
    } else if (data.type === 'tooltip') {
        const node = rowNode(data.key);
        if (node && data.text) node.title = data.text;
    }
});
vscode.postMessage({ type: 'ready' });
`;

export function getPanelHtml(title: string, changeFolder: string): string {
    const nonce = randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header><span id="where"></span><button id="folder" class="icon" title="${changeFolder}" aria-label="${changeFolder}"></button></header>
<div id="views" aria-label="${title}"></div>
<div id="menu" role="menu" hidden></div>
<script nonce="${nonce}">const ICONS = ${JSON.stringify(ICONS)};${SCRIPT}</script>
</body>
</html>`;
}
