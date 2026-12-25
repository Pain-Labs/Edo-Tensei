// Runs the parts of an Agents Window suite, each in its own VS Code, and checks that every sidebar command was used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createSandbox, launch, sleep, waitFor } from './harness.mjs';
import { openAgentsWindow, openSession, Panel } from './panel.mjs';

export const manifest = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).contributes;
/** What the running part works with. */
export const at = { sandbox: '', folder: '', window: undefined, panel: undefined, tab: '' };
const failures = [];
let passed = 0;

export async function same(actual, expected, what, timeout) {
    let last;
    await waitFor(async () => { last = await actual(); return JSON.stringify(last) === JSON.stringify(expected); }, what, timeout)
        .catch(() => assert.deepEqual(last, expected, what));
}
/** Labels of the rows directly or indirectly below a row. */
export async function children(label) {
    const rows = await at.panel.rows();
    const start = rows.findIndex(row => row.label === label);
    const end = rows.findIndex((row, i) => i > start && row.depth <= rows[start].depth);
    return rows.slice(start + 1, end < 0 ? undefined : end).map(row => row.label);
}
export const tabs = async () => (await at.window.tabs()).filter(name => name !== at.tab);
const tabPosition = (title, selector) => at.window.page.run((name, inner) => {
    const tab = [...document.querySelectorAll('.tab')].find(t => t.querySelector('.label-name').textContent === name);
    tab?.scrollIntoView();
    const r = (inner ? tab?.querySelector(inner) : tab)?.getBoundingClientRect();
    return r && { x: r.x + (inner ? r.width / 2 : 30), y: r.y + r.height / 2 };
}, title, selector);
/** Closes every tab except the panel, discarding unsaved text. */
export async function closeTabs() {
    for (let i = 0; i < 15; i++) {
        const [name] = await tabs();
        if (!name) return;
        const position = await tabPosition(name);
        if (position) await at.window.mouse(position.x, position.y, { button: 'middle' });
        await sleep(300);
        await at.window.confirm("Don't Save", 1).catch(() => undefined);
    }
    throw new Error('Could not close the tabs');
}
/** Selects the panel's tab again after something was opened over it. */
export async function backToPanel() {
    await waitFor(async () => {
        const position = await tabPosition(at.tab);
        await at.window.mouse(position.x, position.y);
        // What is still opening may come to the front once more.
        await sleep(300);
        return at.window.page.run(name => document.querySelector('.tab.active .label-name')?.textContent === name, at.tab);
    }, 'the tab of the panel');
    await at.panel.attach();
}
export async function closePanel() {
    const position = await tabPosition(at.tab, '.tab-actions a');
    await at.window.mouse(position.x, position.y);
    await waitFor(async () => !(await at.window.tabs()).includes(at.tab), 'the panel to close');
}
/** Runs a check with access to the clipboard, and puts the previous text back at the end. */
export async function withClipboard(check) {
    const { page } = at.window;
    await page.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => undefined);
    const read = async () => (await page.run(() => navigator.clipboard.readText())).replace(/\r/g, '');
    const write = text => page.run(value => navigator.clipboard.writeText(value), text);
    const before = await read();
    try { await check(read, write); } finally { await write(before); }
}

export async function test(name, check) {
    const start = Date.now();
    try {
        await check();
        passed++;
        console.log(`  ok    ${name} (${Date.now() - start} ms)`);
    } catch (error) {
        failures.push(name);
        const picture = path.join(at.sandbox, `failure-${failures.length}.png`);
        await at.window?.screenshot(picture).catch(() => undefined);
        console.log(`  FAIL  ${name}\n        ${String(error.message).split('\n').join('\n        ')}\n        ${picture}`);
        for (let i = 0; i < 3; i++) await at.window?.key('Escape').catch(() => undefined);
        await backToPanel().catch(() => undefined);
    }
}

/**
 * Compares the context menus with those of the sidebar in an editor window of the same VS Code.
 * prepare() writes the workspace; read(tree) returns the menus by row, using tree.expand(label),
 * tree.childLabel(label) for the first row below it, and tree.menu(label).
 */
async function parity({ prefix, viewsTitle, env, prepare, read }) {
    prepare();
    at.window = await launch(at.sandbox, [at.folder], env);
    const { page } = at.window;
    await waitFor(() => page.run(() => !!document.querySelector('.monaco-workbench')), 'the workbench', 30000);
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const position = (label, twistie) => waitFor(() => page.run((text, arrow) => {
        const row = [...document.querySelectorAll('.pane-body .monaco-list-row')]
            .find(r => r.offsetParent && r.querySelector('.label-name')?.textContent === text);
        const r = row?.querySelector(arrow ? '.monaco-tl-twistie' : '.label-name').getBoundingClientRect();
        return r && { x: r.x + r.width / 2, y: r.y + r.height / 2, expanded: row.getAttribute('aria-expanded') };
    }, label, twistie), `the row "${label}" of the sidebar`);
    const native = {
        async expand(label) {
            const row = await position(label, true);
            if (row.expanded !== 'true') await at.window.mouse(row.x, row.y);
            await sleep(500);
        },
        async menu(label) {
            const row = await position(label);
            await at.window.mouse(row.x, row.y, { button: 'right' });
            const titles = await waitFor(() => page.run(() => {
                const roots = [document, ...[...document.querySelectorAll('.shadow-root-host')].map(h => h.shadowRoot)];
                const menu = roots.flatMap(r => [...r?.querySelectorAll('.monaco-menu') ?? []])
                    .find(m => m.getBoundingClientRect().width > 0 && !m.closest('.menubar'));
                return menu && [...menu.querySelectorAll('.action-label')].map(item =>
                    item.classList.contains('separator') ? '-' : item.textContent.trim());
            }), 'the context menu of the sidebar');
            await at.window.key('Escape');
            await sleep(250);
            return titles;
        }
    };
    native.childLabel = label => page.run(text => {
        const rows = [...document.querySelectorAll('.pane-body .monaco-list-row')].filter(r => r.offsetParent)
            .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index)).map(r => r.querySelector('.label-name')?.textContent);
        return rows[rows.indexOf(text) + 1];
    }, label);
    let sidebar;
    await test('read the menus of the sidebar', async () => {
        await waitFor(async () => {
            const icon = await page.run(title => {
                const r = [...document.querySelectorAll('.activitybar .action-label')]
                    .find(a => a.getAttribute('aria-label')?.startsWith(title))?.getBoundingClientRect();
                return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }, viewsTitle);
            if (!icon) return false;
            await at.window.mouse(icon.x, icon.y);
            await sleep(1500);
            return page.run(() => [...document.querySelectorAll('.pane-body .monaco-list-row .label-name')].some(r => r.offsetParent));
        }, 'the sidebar', 40000);
        sidebar = await read(native);
        assert.ok(Object.values(sidebar).every(menu => menu.length > 0));
    });
    await at.window.close();
    if (!sidebar) return;

    prepare();
    at.window = await openAgentsWindow(at.sandbox, env);
    await openSession(at.window, at.folder);
    at.panel = await new Panel(at.window, prefix).attach();
    await test('the panel offers the same context menus as the sidebar', async () => {
        const actual = await read({
            expand: label => at.panel.expand(label),
            childLabel: async label => (await children(label))[0],
            async menu(label) {
                await at.panel.openMenu(label);
                const titles = await at.panel.menuTitles();
                await at.window.key('Escape');
                return titles;
            }
        });
        for (const label of Object.keys(sidebar)) assert.deepEqual(actual[label], sidebar[label], `menu of ${label}`);
    });
}

/** start() prepares the folder and returns the environment of VS Code; the panel is open when a part begins. */
export async function runSuite({ file, prefix, tab, start, parts, sidebar, exempt }) {
    at.tab = tab;
    const names = [...Object.keys(parts), 'parity'];
    const [part, ...others] = process.argv.slice(2);
    if (part && others.length === 0) {
        if (!names.includes(part)) throw new Error(`Unknown part "${part}". Choose from: ${names.join(', ')}`);
        at.sandbox = createSandbox();
        at.folder = path.join(at.sandbox, 'project');
        fs.mkdirSync(at.folder);
        try {
            const env = await start();
            if (part === 'parity') await parity({ prefix, env, ...sidebar });
            else {
                at.window = await openAgentsWindow(at.sandbox, env);
                await openSession(at.window, at.folder);
                at.panel = await new Panel(at.window, prefix).attach();
                await parts[part]();
            }
        } catch (error) {
            failures.push('start');
            console.log(`  FAIL  ${error.stack}`);
            const picture = path.join(at.sandbox, 'failure-start.png');
            await at.window?.screenshot(picture).then(() => console.log(`        ${picture}`)).catch(() => undefined);
        }
        await at.window?.close();
        if (failures.length === 0) fs.rmSync(at.sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
        console.log(`commands: ${[...at.panel?.commands ?? []].join(' ')}`);
        console.log(`${part}: ${passed} passed, ${failures.length} failed`);
        process.exit(failures.length ? 1 : 0);
    }

    // Several parts: at most two windows at a time, since a slow start makes tests time out.
    const queue = part ? [part, ...others] : [...names];
    const used = new Set();
    let failed = 0;
    await Promise.all([1, 2].map(async () => {
        for (let name; (name = queue.shift());) {
            const child = spawn(process.execPath, [...process.execArgv, file, name], { stdio: ['ignore', 'pipe', 'inherit'] });
            let output = '';
            child.stdout.on('data', data => { output += data; });
            const code = await new Promise(resolve => child.once('close', resolve));
            for (const command of /^commands: (.*)$/m.exec(output)?.[1].split(' ') ?? []) used.add(command);
            console.log(`${name}\n${output.replace(/^commands: .*\n/m, '')}`);
            if (code !== 0) failed++;
        }
    }));
    if (!part) {
        // Every command of the sidebar must have been used, so that a new one cannot be forgotten here.
        const commands = ['view/title', 'view/item/context'].flatMap(id => manifest.menus[id]).map(entry => entry.command);
        const missing = [...new Set(commands)].filter(command => !used.has(command) && !exempt.includes(command));
        if (missing.length) {
            failed++;
            console.log(`Commands without a test: ${missing.join(', ')}`);
        }
    }
    console.log(failed ? 'FAILED' : 'All parts passed');
    process.exit(failed ? 1 : 0);
}
