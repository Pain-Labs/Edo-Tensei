import { createHash } from 'crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

/**
 * Installs the session fixtures into a temporary home folder, laid out the way
 * each IDE stores them on the current platform.
 *
 * All fixtures except Cowork were derived from real Windows sessions: record
 * structure and enum values are original, every text, path, ID and date is
 * replaced. Cowork is synthetic.
 */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

export const WORKSPACE = 'C:\\Work\\demo-app';

export const SESSION_IDS = {
  copilot: '00000000-0000-4000-8000-000000000008',
  cursor: 'cursor-session',
  antigravity: 'antigravity-session',
  kiro: 'kiro-session',
  claude: 'claude-session',
  cowork: 'cowork-session',
  codex: '00000000-0000-4000-8000-000000000004',
} as const;

/** Newest first. */
export const IDES_BY_AGE = ['claude', 'codex', 'copilot', 'cursor', 'kiro', 'antigravity', 'cowork'] as const;

export const question = (ide: string) => `Why does the ${ide} parser drop the last line?`;
export const answer = (ide: string) => `The ${ide} reader stops before the final newline; flushing the buffer fixes it.`;

export interface FixtureHome {
  root: string;
  env: Record<string, string>;
  files: Record<keyof typeof SESSION_IDS, string>;
  /** Content hash and mtime of every file, to prove that nothing was written. */
  snapshot(): Record<string, string>;
  remove(): void;
}

/** A session of the Copilot agent (Agents Window, Copilot CLI), as in ~/.copilot/session-state/<ID>/events.jsonl. */
export function copilotAgentLog(cwd = WORKSPACE): string {
  const event = (type: string, data: object) => JSON.stringify({ type, data, id: 'event', timestamp: '2026-01-02T00:00:00.000Z', parentId: null });
  return [
    event('session.start', { sessionId: 'agent-session', producer: 'copilot-agent', context: { cwd } }),
    event('system.message', { content: 'Text of the "user.message" system prompt' }),
    event('user.message', { content: question('agent'), attachments: [] }),
    event('user.message', { content: 'Instructions of a skill', source: 'skill-demo' }),
    event('assistant.message', { content: '', toolRequests: [{ name: 'view' }] }),
    event('tool.execution_complete', { result: 'Tool output with "assistant.message"' }),
    '{"type":"assistant.message","data":{"content":"cut o',
    event('assistant.message', { content: answer('agent'), toolRequests: [] }),
  ].join('\n') + '\n';
}

export function createFixtureHome(): FixtureHome {
  const root = mkdtempSync(join(tmpdir(), 'edo-mcp-'));
  const appData = join(root, 'AppData', 'Roaming');
  const configDir = process.platform === 'win32' ? appData
    : process.platform === 'darwin' ? join(root, 'Library', 'Application Support')
    : join(root, '.config');
  const kiroRoot = join(configDir, 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent');
  const coworkDir = join(configDir, 'Claude', 'local-agent-mode-sessions', 'account', 'conversation');

  const files = {
    copilot: join(appData, 'Code', 'User', 'workspaceStorage', 'ws1', 'chatSessions', 'session.json'),
    cursor: join(root, '.cursor', 'projects', 'c-Work-demo-app', 'agent-transcripts', 'cursor-session', 'cursor-session.jsonl'),
    antigravity: join(root, '.gemini', 'antigravity', 'brain', 'antigravity-session', '.system_generated', 'logs', 'overview.txt'),
    kiro: join(kiroRoot, 'workspace-sessions', 'demo', 'kiro-session.json'),
    claude: join(root, '.claude', 'projects', 'C--Work-demo-app', 'claude-session.jsonl'),
    cowork: join(coworkDir, 'local_cowork-session', 'audit.jsonl'),
    codex: join(root, '.codex', 'sessions', '2026', '01', '01', 'rollout-1.jsonl'),
  };
  const install = (fixture: string, target: string) => {
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(FIXTURES, fixture), target);
  };
  install('copilot/session.json', files.copilot);
  install('copilot/workspace.json', join(dirname(files.copilot), '..', 'workspace.json'));
  install('cursor/transcript.jsonl', files.cursor);
  install('antigravity/overview.txt', files.antigravity);
  install('kiro/session.json', files.kiro);
  install('kiro/execution.json', join(kiroRoot, 'a'.repeat(32), 'b'.repeat(32), 'execution'));
  install('claude/session.jsonl', files.claude);
  install('cowork/audit.jsonl', files.cowork);
  install('cowork/meta.json', join(coworkDir, 'local_cowork-session.json'));
  install('codex/rollout.jsonl', files.codex);

  // Cowork takes its date from meta.json (2026-01-01), which keeps it the oldest.
  IDES_BY_AGE.forEach((ide, i) => {
    const day = new Date(2026, 0, 20 - i, 12);
    utimesSync(files[ide], day, day);
  });

  return {
    root,
    files,
    env: {
      HOME: root,
      USERPROFILE: root,
      APPDATA: appData,
      LOCALAPPDATA: join(root, 'AppData', 'Local'),
    },
    snapshot() {
      const result: Record<string, string> = {};
      for (const entry of readdirSync(root, { recursive: true }) as string[]) {
        const file = join(root, entry);
        const stat = statSync(file);
        if (!stat.isFile()) continue;
        result[entry] = `${createHash('sha256').update(readFileSync(file)).digest('hex')} ${stat.mtimeMs}`;
      }
      return result;
    },
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}
