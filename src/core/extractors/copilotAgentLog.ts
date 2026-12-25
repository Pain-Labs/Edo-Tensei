import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { ChatMessage } from './types';

/**
 * Sessions of the Copilot agent, which the VS Code Agents Window and Copilot CLI share:
 * ~/.copilot/session-state/<session ID>/events.jsonl, one event per line.
 */
const LOG_NAME = 'events.jsonl';

export function getCopilotAgentDir(): string {
  return path.join(os.homedir(), '.copilot', 'session-state');
}

export function isCopilotAgentLog(filePath: string): boolean {
  return path.basename(filePath) === LOG_NAME;
}

export async function findCopilotAgentLogs(): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(getCopilotAgentDir(), { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => path.join(getCopilotAgentDir(), e.name, LOG_NAME));
  } catch {
    return [];
  }
}

/** Reads the folder and the messages. With `firstMessageOnly`, stops at the first message of the user. */
export async function readCopilotAgentLog(filePath: string, firstMessageOnly = false):
  Promise<{ sessionId: string; workspacePath?: string; messages: ChatMessage[] }> {
  const messages: ChatMessage[] = [];
  let workspacePath: string | undefined;
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      // Most lines are tool calls and hooks, which can be large.
      if (!/"(session\.start|user\.message|assistant\.message)"/.test(line)) { continue; }
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const data = event?.data;
      if (event?.type === 'session.start') {
        if (typeof data?.context?.cwd === 'string') { workspacePath = data.context.cwd; }
        continue;
      }
      if (event?.type !== 'user.message' && event?.type !== 'assistant.message') { continue; }
      const role = event.type === 'user.message' ? 'user' : 'assistant';
      // `source` marks text that was added for the user, such as the contents of a skill.
      if (typeof data?.content !== 'string' || !data.content.trim() || (role === 'user' && data.source)) { continue; }
      if (firstMessageOnly && role !== 'user') { continue; }
      messages.push({ role, content: data.content, timestamp: event.timestamp });
      if (firstMessageOnly) { break; }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return { sessionId: path.basename(path.dirname(filePath)), workspacePath, messages };
}
