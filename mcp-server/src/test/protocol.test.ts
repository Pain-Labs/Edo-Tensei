import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { answer, createFixtureHome, FixtureHome, question, SESSION_IDS } from './fixtureHome.js';

/**
 * End-to-end: bundles the server the way it ships, starts it as a plain Node
 * process and talks to it over stdio. `vscode` is not marked external, so the
 * bundle fails to build if anything it uses imports it.
 */
let home: FixtureHome;
let client: Client;
let workspace: string;

interface ToolResult {
  isError: boolean;
  body: any;
}

async function call(name: string, args?: Record<string, unknown>): Promise<ToolResult> {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as Array<{ text: string }>;
  return { isError: result.isError === true, body: JSON.parse(content.text) };
}

beforeAll(async () => {
  home = createFixtureHome();
  workspace = join(home.root, 'workspace');
  mkdirSync(workspace);
  const outfile = join(home.root, 'server.cjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../index.ts', import.meta.url))],
    bundle: true, platform: 'node', target: 'node18', format: 'cjs', outfile, logLevel: 'silent',
  });

  client = new Client({ name: 'protocol-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [outfile, '--workspace-root', workspace],
    env: { ...(process.env as Record<string, string>), ...home.env },
    stderr: 'ignore',
  }));
}, 30_000);

afterAll(async () => {
  await client?.close();
  home?.remove();
});

describe('MCP protocol', () => {
  it('advertises every tool with documented parameters', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual([
      'export_session', 'generate_handoff_prompt', 'get_mcp_config', 'get_session', 'get_session_messages',
      'list_ide_sources', 'scan_all_sessions', 'scan_project_sessions', 'search_sessions',
    ]);
    const messages = tools.find(t => t.name === 'get_session_messages')!;
    expect(messages.inputSchema.required).toEqual(['sessionId']);
    expect(Object.keys(messages.inputSchema.properties!)).toEqual(['sessionId', 'maxMessages']);
    for (const tool of tools) {
      for (const property of Object.values(tool.inputSchema.properties ?? {}) as Array<{ description?: string }>) {
        expect(property.description).toBeTruthy();
      }
    }
  });

  it('finds a session by its content, then reads it', async () => {
    const search = await call('search_sessions', { query: 'codex flushing' });
    expect(search.isError).toBe(false);
    expect(search.body.data.sessions).toHaveLength(1);

    const messages = await call('get_session_messages', { sessionId: search.body.data.sessions[0].id });
    expect(messages.body.data.messages.map((m: any) => m.content)).toEqual([question('codex'), answer('codex')]);
  });

  it('reports truncation', async () => {
    const { body } = await call('get_session_messages', { sessionId: `codex:${SESSION_IDS.codex}`, maxMessages: 1 });
    expect(body.data).toMatchObject({ messages: [{ content: answer('codex') }], totalMessages: 2, truncated: true });
  });

  it('lists sessions when called without arguments', async () => {
    const { isError, body } = await call('scan_all_sessions');
    expect(isError).toBe(false);
    expect(body.data.total).toBe(7);
  });

  it.each([
    ['get_session', {}, 'INVALID_PARAMS'],
    ['get_session_messages', { sessionId: 'claude:x', maxMessages: 0 }, 'INVALID_PARAMS'],
    ['search_sessions', { ide: 'trae' }, 'INVALID_PARAMS'],
    ['get_session', { sessionId: 'claude:missing' }, 'NOT_FOUND'],
    ['generate_handoff_prompt', { sessionId: 'claude:missing', mode: 'path' }, 'NOT_FOUND'],
  ])('returns an error for %s %j', async (name, args, type) => {
    const { isError, body } = await call(name, args);
    expect(isError).toBe(true);
    expect(body.error.type).toBe(type);
  });

  it('builds handoff prompts from the session ID alone', async () => {
    const sessionId = `cursor:${SESSION_IDS.cursor}`;
    const byPath = await call('generate_handoff_prompt', { sessionId, mode: 'path' });
    expect(byPath.body.data.prompt).toContain(home.files.cursor);

    const fullText = await call('generate_handoff_prompt', { sessionId, mode: 'fullText' });
    expect(fullText.body.data.prompt).toContain(answer('cursor'));
    expect(fullText.body.data.estimatedTokens).toBeGreaterThan(0);
  });

  it('exports a session from the session ID alone', async () => {
    const { body } = await call('export_session', { sessionId: `kiro:${SESSION_IDS.kiro}` });
    expect(body.data.exportPath.startsWith(join(workspace, '.edo_tensei', 'kiro'))).toBe(true);
    expect(readFileSync(body.data.exportPath, 'utf8')).toContain(answer('kiro'));
  });

  it('does not let the session ID choose the export folder', async () => {
    const { isError, body } = await call('export_session', {
      sessionId: '../../escape:x',
      sessionData: { ide: 'claude', capturedAt: '2026-01-01T00:00:00Z', messages: [] },
    });
    expect(isError).toBe(true);
    expect(body.error.type).toBe('INVALID_PARAMS');
  });
});
