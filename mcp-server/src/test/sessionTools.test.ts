import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { createSupportedExtractors } from '../../../src/core/extractors/supportedExtractors.js';
import { SessionTools, SUPPORTED_IDES } from '../tools/sessionTools.js';
import { answer, createFixtureHome, FixtureHome, IDES_BY_AGE, question, SESSION_IDS, WORKSPACE } from './fixtureHome.js';

let home: FixtureHome;
let tools: SessionTools;

beforeEach(() => {
  home = createFixtureHome();
  for (const [key, value] of Object.entries(home.env)) vi.stubEnv(key, value);
  tools = new SessionTools();
});

afterEach(() => {
  vi.unstubAllEnvs();
  home.remove();
});

const ids = (response: { data?: { sessions: Array<{ ide: string }> } }) => response.data?.sessions.map(s => s.ide);

function writeClaudeSession(name: string, records: unknown[]): string {
  const file = join(dirname(home.files.claude), `${name}.jsonl`);
  writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

const claudeRecord = (role: string, text: string) => ({
  type: role, cwd: WORKSPACE, message: { role, content: [{ type: 'text', text }] }, uuid: 'u'.repeat(60),
});

describe('session parsing', () => {
  it('supports the same IDEs as the extension', () => {
    expect(createSupportedExtractors().map(e => e.ideId)).toEqual([...SUPPORTED_IDES]);
  });

  it.each(SUPPORTED_IDES)('returns the normalized messages of a %s session', async ide => {
    const result = await tools.getSessionMessages({ sessionId: `${ide}:${SESSION_IDS[ide]}` });

    expect(result.data?.messages.map(m => [m.role, m.content])).toEqual([
      ['user', question(ide)],
      ['assistant', answer(ide)],
    ]);
    expect(result.data).toMatchObject({ totalMessages: 2, truncated: false });
  });

  it.each(SUPPORTED_IDES)('returns the same %s session as the extension core', async ide => {
    const extractor = createSupportedExtractors().find(e => e.ideId === ide)!;
    const [core] = await extractor.extractAll();
    await extractor.loadFullMessages?.(core);

    const { data } = await tools.getSession({ sessionId: `${ide}:${SESSION_IDS[ide]}` });
    expect(data?.session).toMatchObject({
      ide,
      workspacePath: core.workspacePath,
      capturedAt: core.capturedAt,
      rawPath: core.rawPath,
      messageCount: core.messages.length,
      status: core.readStatus,
    });
    const messages = await tools.getSessionMessages({ sessionId: data!.session.id });
    expect(messages.data?.messages).toEqual(core.messages);
  });

  it('never modifies session files', async () => {
    const before = home.snapshot();
    await tools.listIdeSources();
    await tools.scanAllSessions();
    await tools.searchSessions({ query: 'parser' });
    for (const ide of SUPPORTED_IDES) await tools.getSessionMessages({ sessionId: `${ide}:${SESSION_IDS[ide]}` });
    expect(home.snapshot()).toEqual(before);
  });
});

describe('listing', () => {
  it('returns real metadata for every IDE, newest first', async () => {
    const { data } = await tools.scanAllSessions();

    expect(data?.sessions.map(s => s.ide)).toEqual([...IDES_BY_AGE]);
    expect(data?.byIde).toEqual(Object.fromEntries(SUPPORTED_IDES.map(i => [i, 1])));
    for (const session of data!.sessions) {
      expect(session.messageCount).toBe(2);
      expect(session.fileSizeBytes).toBeGreaterThan(0);
      expect(session.title).toBeTruthy();
    }
  });

  it('pages through sessions', async () => {
    const first = await tools.scanAllSessions({ limit: 3 });
    const last = await tools.scanAllSessions({ limit: 3, offset: 6 });

    expect(ids(first)).toEqual(IDES_BY_AGE.slice(0, 3));
    expect(first.data).toMatchObject({ total: 7, hasMore: true });
    expect(ids(last)).toEqual(IDES_BY_AGE.slice(6));
    expect(last.data).toMatchObject({ total: 7, hasMore: false });
  });

  it('finds project sessions, including Cursor which only records a folder slug', async () => {
    const { data } = await tools.scanProjectSessions({ workspacePath: WORKSPACE });
    expect(data?.sessions.map(s => s.ide).sort()).toEqual(['claude', 'codex', 'copilot', 'cursor', 'kiro']);

    const other = await tools.scanProjectSessions({ workspacePath: `${WORKSPACE}-two` });
    expect(other.data?.sessions).toEqual([]);
  });

  it('reports sources with their real scan paths', async () => {
    const { data } = await tools.listIdeSources();
    expect(data?.sources.map(s => s.ide)).toEqual([...SUPPORTED_IDES]);
    for (const source of data!.sources) {
      expect(source).toMatchObject({ isAvailable: true, sessionCount: 1 });
      expect(source.scanPath.some(p => home.files[source.ide as keyof typeof home.files].startsWith(p))).toBe(true);
    }
  });

  it('gives copies of one session distinct IDs that both resolve', async () => {
    const copy = home.files.antigravity.replace(join('.gemini', 'antigravity'), join('.gemini', 'antigravity-ide'));
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(home.files.antigravity, copy);

    const { data } = await tools.searchSessions({ ide: 'antigravity' });
    expect(new Set(data?.sessions.map(s => s.id)).size).toBe(2);
    for (const session of data!.sessions) {
      const single = await tools.getSession({ sessionId: session.id });
      expect(single.data?.session.rawPath).toBe(session.rawPath);
    }
  });

  it('leaves messageCount null instead of parsing files over 10 MB, but loads them by ID', async () => {
    const file = writeClaudeSession('huge', [claudeRecord('user', 'opening line'), claudeRecord('assistant', 'zebra')]);
    appendFileSync(file, `${JSON.stringify({ type: 'attachment', data: 'x'.repeat(11 * 1024 * 1024) })}\n`);

    const listed = (await tools.scanAllSessions()).data!.sessions.find(s => s.rawPath === file)!;
    expect(listed.messageCount).toBeNull();
    expect(listed.errorDetail).toContain('10 MB');

    const loaded = await tools.getSessionMessages({ sessionId: listed.id });
    expect(loaded.data?.totalMessages).toBe(2);
    expect(loaded.data?.notes?.join()).toContain('10 MB');
  });
});

describe('truncation', () => {
  it('returns the most recent messages in chronological order', async () => {
    writeClaudeSession('long', Array.from({ length: 5 }, (_, i) => claudeRecord(i % 2 ? 'assistant' : 'user', `message ${i}`)));
    const { data } = await tools.getSessionMessages({ sessionId: 'claude:long', maxMessages: 2 });

    expect(data?.messages.map(m => m.content)).toEqual(['message 3', 'message 4']);
    expect(data).toMatchObject({ totalMessages: 5, truncated: true });
  });
});

describe('errors', () => {
  it('rejects malformed IDs, unsupported IDEs and unknown sessions', async () => {
    expect((await tools.getSession({ sessionId: 'claude' })).error?.type).toBe('INVALID_PARAMS');
    expect((await tools.getSession({ sessionId: 'windsurf:abc' })).error?.type).toBe('INVALID_PARAMS');
    expect((await tools.getSessionMessages({ sessionId: 'claude:nope' })).error?.type).toBe('NOT_FOUND');
  });

  it('reports a corrupt session file instead of returning its preview as the conversation', async () => {
    appendFileSync(home.files.copilot, '{broken');

    const result = await tools.getSessionMessages({ sessionId: `copilot:${SESSION_IDS.copilot}` });
    expect(result.error?.type).toBe('PARSE_ERROR');

    const listed = (await tools.scanAllSessions()).data!.sessions.find(s => s.ide === 'copilot');
    expect(listed).toMatchObject({ status: 'error', messageCount: null });
  });
});

describe('search', () => {
  it('matches text that only appears in an assistant reply', async () => {
    const { data } = await tools.searchSessions({ query: 'flushing buffer kiro' });
    expect(ids({ data })).toEqual(['kiro']);
    expect(data?.sessions[0].matchedFields).toContain('messages');
    expect(data?.sessions[0].snippets.join()).toContain('flushing the buffer');
    expect(data).toMatchObject({ hasMore: false, partial: false });
  });

  it('supports regex, ide, workspace and time filters', async () => {
    expect(ids(await tools.searchSessions({ regex: 'the (codex|claude) reader' }))).toEqual(['claude', 'codex']);
    expect(ids(await tools.searchSessions({ query: 'parser', ide: 'cursor' }))).toEqual(['cursor']);
    expect(ids(await tools.searchSessions({ query: 'parser', workspacePath: WORKSPACE }))).toHaveLength(5);
    // #76: single-digit month/day must not be dropped
    expect(ids(await tools.searchSessions({ time: '2026-1-20' }))).toEqual(['claude']);
    expect(ids(await tools.searchSessions({ time: '2026/1/18 to 2026/1/19' }))).toEqual(['codex', 'copilot']);
  });

  it('returns the newest matches and flags that more exist', async () => {
    const { data } = await tools.searchSessions({ query: 'parser', limit: 2 });
    expect(ids({ data })).toEqual(IDES_BY_AGE.slice(0, 2));
    expect(data).toMatchObject({ total: 2, hasMore: true, partial: false });
  });

  it('says so when the time budget ends the search early', async () => {
    const { data } = await new SessionTools(undefined, { bulkLoadBudgetMs: 0 }).searchSessions({ query: 'parser' });
    expect(data).toMatchObject({ sessions: [], partial: true });
  });

  it('rejects filters it cannot apply', async () => {
    for (const args of [{ regex: '(' }, { time: '2026-02-31' }, { time: 'whenever' }, { ide: 'trae' }]) {
      expect((await tools.searchSessions(args)).error?.type).toBe('INVALID_PARAMS');
    }
  });
});
