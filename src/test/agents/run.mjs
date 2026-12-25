/**
 * UI tests of the Edo Tensei panel in the real VS Code Agents Window, with real mouse and keyboard input.
 *
 *   npm run test:agents               all parts, each in its own VS Code
 *   npm run test:agents -- sessions   only the parts named
 *
 * Uses the installed VS Code (set VSCODE_PATH for another one) with a temporary profile and workspace, and a home
 * folder that holds one synthetic session per IDE. The "clipboard" part replaces the text on the clipboard and
 * puts the previous text back at the end.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { answer, copilotAgentLog, createFixtureHome, question } from '../../../mcp-server/src/test/fixtureHome.ts';
import { sleep, waitFor } from './harness.mjs';
import { chooseInDialog, openSession, samePath } from './panel.mjs';
import { at, backToPanel, children, closePanel, closeTabs, runSuite, same, tabs, test, withClipboard } from './runner.mjs';

const IDES = ['Claude', 'Copilot', 'Cursor', 'Antigravity', 'Kiro', 'Codex', 'Cowork'];
let home;

const settings = more => {
    const file = path.join(at.sandbox, 'user/User/settings.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...more }));
};
const topRows = async () => (await at.panel.rows()).filter(row => row.depth === 0);
const exported = folder => {
    const dir = path.join(folder, '.edo_tensei');
    return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter(file => file.endsWith('.md')).map(file => path.join(dir, file)) : [];
};
/** Expands an IDE, which scans it, and returns its first session. */
async function session(ide) {
    await at.panel.expand(ide);
    return waitFor(async () => {
        const [label] = await children(ide);
        return label && !/^Loading/.test(label) && label;
    }, `the sessions of ${ide}`, 20000);
}
/** Text of every open webview, for example a Markdown preview. */
async function webviewTexts() {
    const texts = [];
    for (const target of (await at.window.targets()).filter(t => t.type === 'iframe')) {
        const frame = await at.window.connect(target);
        try { texts.push(await frame.run(() => document.getElementById('active-frame')?.contentDocument.body.innerText ?? '')); } catch { }
        frame.close();
    }
    return texts;
}
const showsConversation = ide => waitFor(async () => (await webviewTexts()).some(text => text.includes(answer(ide)) && text.includes(question(ide))),
    `the conversation of ${ide}`, 20000);
const editorText = () => at.window.page.run(() =>
    [...document.querySelectorAll('.editor-instance .view-line')].map(line => line.textContent.replace(/\u00a0/g, ' ')).join('\n'));

const parts = {
    async window() {
        const { window, panel } = at;
        await test('opens by itself for a session folder and lists every IDE, without taking the focus', async () => {
            const labels = (await topRows()).map(row => row.label);
            for (const ide of IDES) assert.ok(labels.includes(ide), `${ide} is missing from ${labels}`);
            assert.equal(await panel.focused(), undefined);
            assert.ok(samePath(await panel.run(doc => doc.getElementById('where').textContent), at.folder));
        });
        await test('toolbar: settings, agent skill, and MCP config once it is enabled', async () => {
            await panel.toolbar('openSettings');
            await waitFor(async () => await window.page.run(() => !!document.querySelector('.settings-editor')), 'the settings', 15000);
            await window.key('Escape');
            await closeTabs();
            await backToPanel();
            await panel.toolbar('generateAgentSkill');
            await window.answer('Manually');
            await waitFor(async () => (await window.picks())?.some(label => /Claude/.test(label)), 'the agents');
            await window.key('Escape');
            assert.equal(await panel.run(doc => doc.querySelectorAll('[data-command="edoTensei.showMcpConfig"]').length), 0);
            settings({ 'edoTensei.mcpConfig.enabled': true });
            await waitFor(() => panel.run(doc => !!doc.querySelector('[data-command="edoTensei.showMcpConfig"]')), 'the MCP button');
            await panel.toolbar('showMcpConfig');
            await waitFor(async () => (await tabs()).length === 1, 'the MCP config tab');
            await closeTabs();
            await backToPanel();
        });
        await test('use the tree and its menu with the keyboard only', async () => {
            await panel.openMenu('Claude');
            await window.key('Escape');
            await window.key('ArrowRight');
            await waitFor(async () => (await children('Claude')).length > 0, 'Claude to expand');
            const label = await session('Claude');
            await window.key('ArrowDown');
            await same(() => panel.focused(), label, 'the focus');
            await window.key('F10', { shift: true });
            await waitFor(() => panel.run(doc => !doc.getElementById('menu').hidden), 'the menu');
            await window.key('Escape');
            await window.key('Enter');
            await showsConversation('claude');
            await closeTabs();
            await backToPanel();
            await panel.click('Claude');
            await same(() => children('Claude'), [], 'the collapsed IDE');
        });
        await test('exports to the chosen folder, then follows the session again', async () => {
            const other = path.join(at.sandbox, 'other');
            fs.mkdirSync(other);
            const change = async () => {
                const position = await panel.locate(doc => doc.getElementById('folder'));
                await window.mouse(position.x, position.y);
            };
            const shown = () => panel.run(doc => doc.getElementById('where').textContent);
            await change();
            await window.answer('Choose another folder');
            await chooseInDialog(window, other);
            await waitFor(async () => samePath(await shown(), other), 'the other folder');
            await panel.choose(await session('Codex'), 'exportSession');
            await waitFor(() => exported(other).length === 1, 'the exported file');
            assert.equal(exported(at.folder).length, 0);
            await change();
            await window.answer('project');
            await waitFor(async () => samePath(await shown(), at.folder), 'the folder of the session');
        });
        await test('follows the folder of a new session', async () => {
            const next = path.join(at.sandbox, 'next');
            fs.mkdirSync(next);
            await openSession(window, next);
            await waitFor(async () => samePath(await panel.run(doc => doc.getElementById('where').textContent), next), 'the new folder');
        });
        await test('stays closed after the user closed it, until it is opened again', async () => {
            await closePanel();
            await openSession(window, at.folder);
            await sleep(1500);
            assert.ok(!(await window.tabs()).includes(at.tab));
            await window.command('Open Sessions Panel');
            await panel.attach();
            await panel.waitForRow('Claude');
        });
    },

    async sessions() {
        const { window, panel } = at;
        await test('expanding an IDE lists its sessions; the tooltip gives the details', async () => {
            for (const ide of IDES) {
                await session(ide);
                await same(async () => (await children(ide)).length, 1, `one session of ${ide}`);
            }
            const row = await panel.locateRow(await session('Claude'));
            await window.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...row });
            await waitFor(async () => /claude-session\.jsonl/.test((await panel.waitForRow((await children('Claude'))[0])).title), 'the tooltip');
            assert.doesNotMatch((await panel.waitForRow((await children('Claude'))[0])).title, /\*\*|`/);
        });
        await test('click shows the whole conversation', async () => {
            await panel.click(await session('Claude'));
            await showsConversation('claude');
            await closeTabs();
            await backToPanel();
        });
        await test('menu: preview the raw file', async () => {
            await panel.choose(await session('Claude'), 'previewRawSession');
            await waitFor(async () => (await editorText()).includes('"type"'), 'the raw text');
            await closeTabs();
            await backToPanel();
        });
        await test('export one session, then all sessions of an IDE', async () => {
            await panel.inline(await session('Claude'), 'exportSession');
            await waitFor(() => exported(at.folder).length === 1, 'the exported file');
            const text = fs.readFileSync(exported(at.folder)[0], 'utf8');
            assert.ok(text.includes(answer('claude')) && text.includes(question('claude')));
            await panel.inline('Codex', 'exportAllSessions');
            await waitFor(() => exported(at.folder).length === 2, 'the second file');
        });
        await test('scan all IDEs, then search the text of every message', async () => {
            await panel.toolbar('scanAllIdes');
            await waitFor(async () => (await window.notifications()).some(text => /Found 7 sessions/.test(text)), 'the scan result', 30000);
            await window.command('Search Sessions');
            await window.answer('codex reader stops');
            await showsConversation('codex');
            await closeTabs();
            await backToPanel();
        });
        await test('menu: search one IDE', async () => {
            await panel.choose('Kiro', 'searchIde');
            await window.answer('kiro reader stops');
            await showsConversation('kiro');
            await closeTabs();
            await backToPanel();
        });
        await test('refresh finds new sessions, and "Load more" shows the next page', async () => {
            const source = fs.readFileSync(home.files.claude, 'utf8');
            const added = Array.from({ length: 54 }, (_, i) => path.join(path.dirname(home.files.claude), `extra-${i}.jsonl`));
            settings({ 'edoTensei.maxSessionsPerIde': 50 });
            await sleep(1000);
            added.forEach((file, i) => fs.writeFileSync(file, source.split('claude parser').join(`parser ${i}`)));
            try {
                await panel.inline('Claude', 'refreshIde');
                await session('Claude');
                await same(async () => (await children('Claude')).length, 51, 'a page and "Load more"', 20000);
                // They can cover the last row.
                await window.command('Notifications: Clear All Notifications');
                await panel.click('Load more…');
                await same(async () => (await children('Claude')).length, 55, 'every session', 20000);
                await window.key('End');
                await window.key('Home');
                const covered = await panel.run(doc => {
                    const row = doc.activeElement.getBoundingClientRect();
                    return !doc.elementFromPoint(row.x + 60, row.y + 3).closest('.row');
                });
                assert.ok(!covered, 'the header covers the first row');
            } finally {
                added.forEach(file => fs.rmSync(file));
            }
        });
        await test('lists the sessions of the Agents Window itself', async () => {
            const dir = path.join(home.root, '.copilot/session-state/agent-session');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'events.jsonl'), copilotAgentLog(at.folder));
            await panel.inline('Copilot', 'refreshIde');
            await session('Copilot');
            await same(async () => (await children('Copilot')).length, 2, 'the Copilot sessions', 20000);
            await panel.click(await waitFor(async () => (await children('Copilot')).find(label => /agent parser/.test(label)), 'the title of the session'));
            await showsConversation('agent');
            await closeTabs();
            await backToPanel();
        });
        await test('leaves the session files untouched', () => assert.deepEqual(home.snapshotOfSessions(), home.before));
    },

    async clipboard() {
        const { window, panel } = at;
        await withClipboard(async clipboard => {
            const copies = async (action, ide, command, ...texts) => {
                await panel[action](await session(ide), command);
                await waitFor(async () => { const text = await clipboard(); return texts.every(part => text.includes(part)); }, `the text of ${command}`);
            };
            await test('copy the handoff prompt, the path, a reference and the whole conversation', async () => {
                await copies('inline', 'Claude', 'copyHandoffPrompt', 'claude-session.jsonl');
                await copies('choose', 'Codex', 'copyReferencePrompt', 'rollout-1.jsonl');
                await copies('choose', 'Claude', 'copyContextPrompt', question('claude'), answer('claude'));
                await copies('inline', 'Claude', 'copyRawPath', 'claude-session.jsonl');
                assert.ok(fs.existsSync(await clipboard()));
            });
            await test('insert a prompt into the chat, keeping what was typed and sending nothing', async () => {
                const input = await window.page.run(() => {
                    const r = document.querySelector('.chat-editor-container .monaco-editor').getBoundingClientRect();
                    return { x: r.x + 20, y: r.y + 10 };
                });
                await window.mouse(input.x, input.y);
                await window.page.send('Input.insertText', { text: 'My draft. ' });
                await panel.choose(await session('Claude'), 'insertHandoffPrompt');
                await waitFor(async () => {
                    // The chat input has the focus, so this copies its whole text.
                    await window.key('a', { ctrl: true });
                    await window.key('c', { ctrl: true });
                    const text = await clipboard();
                    return text.startsWith('My draft. ') && text.includes('claude-session.jsonl');
                }, 'the text of the chat input');
            });
        });
    }
};

await runSuite({
    file: fileURLToPath(import.meta.url),
    prefix: 'edoTensei.',
    tab: 'Edo Tensei',
    exempt: [],
    parts,
    start() {
        home = createFixtureHome();
        process.once('exit', () => { try { home.remove(); } catch { } });
        home.snapshotOfSessions = () => Object.fromEntries(Object.values(home.files).map(file => [file, fs.readFileSync(file, 'utf8')]));
        home.before = home.snapshotOfSessions();
        return home.env;
    },
    sidebar: {
        viewsTitle: 'Edo Tensei',
        prepare() { },
        async read(tree) {
            const result = { Claude: await tree.menu('Claude') };
            await tree.expand('Claude');
            await sleep(3000);
            result.session = await tree.menu(await tree.childLabel('Claude'));
            // The chat is only offered in the Agents Window: this entry and the line below it.
            if (result.session[0] === 'Insert Handoff Prompt into Chat') result.session.splice(0, 2);
            return result;
        }
    }
});
