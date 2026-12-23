/**
 * Session management tools for MCP server
 *
 * Discovery and parsing are done by the extractors shared with the VS Code
 * extension (src/core/extractors); this file only adapts them to MCP tools.
 * Session files are only ever read.
 */

import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as crypto from 'crypto';
import type { CapturedSession, IChatExtractor } from '../../../src/core/extractors/types.js';
import { createSupportedExtractors } from '../../../src/core/extractors/supportedExtractors.js';
import { SessionSearchEngine } from '../../../src/core/SessionSearchEngine.js';
import { TimeFilter } from '../../../src/core/TimeFilter.js';
import { ErrorType, SearchResult, SessionSummary, IdeSourceInfo, ToolResponse } from '../types.js';
import { createSuccess, createError, createNotFoundError, createInvalidParamsError } from '../utils/ResponseFactory.js';
import { Logger } from '../utils/Logger.js';

export const SUPPORTED_IDES = ['copilot', 'cursor', 'antigravity', 'kiro', 'claude', 'cowork', 'codex'] as const;

const DISPLAY_NAMES: Record<(typeof SUPPORTED_IDES)[number], string> = {
  copilot: 'GitHub Copilot Chat',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  kiro: 'Kiro',
  claude: 'Claude Code',
  cowork: 'Claude Cowork',
  codex: 'OpenAI Codex CLI',
};

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 300;
export const DEFAULT_MAX_MESSAGES = 200;
const DEFAULT_SEARCH_LIMIT = 30;

/** Same limit as the extension's background loading: larger files are only parsed when asked for by ID. */
const BULK_LOAD_MAX_BYTES = 10 * 1024 * 1024;
/** MCP clients commonly give up after 60 seconds, so bulk parsing stops well before that. */
const BULK_LOAD_BUDGET_MS = 25_000;
const LOAD_CONCURRENCY = 4;

interface PageArgs {
  limit?: number;
  offset?: number;
}

interface SessionPage {
  sessions: SessionSummary[];
  total: number;
  hasMore: boolean;
}

export class SessionTools {
  private workspaceRoot: string | undefined;
  private customScanPaths: Record<string, string[]> = {};
  private readonly extractors: IChatExtractor[];
  private readonly searchEngine = new SessionSearchEngine();
  private readonly bulkLoadBudgetMs: number;

  constructor(workspaceRoot?: string, options: { bulkLoadBudgetMs?: number } = {}) {
    this.workspaceRoot = workspaceRoot;
    this.extractors = createSupportedExtractors();
    this.bulkLoadBudgetMs = options.bulkLoadBudgetMs ?? BULK_LOAD_BUDGET_MS;
  }

  setWorkspaceRoot(root: string): void {
    this.workspaceRoot = root;
  }

  setCustomScanPaths(paths: Record<string, string[]>): void {
    this.customScanPaths = paths;
  }

  /**
   * 列出所有支援的 IDE 來源及其狀態
   */
  async listIdeSources(): Promise<ToolResponse<{ sources: IdeSourceInfo[] }>> {
    try {
      const sources = await Promise.all(this.extractors.map(async (extractor): Promise<IdeSourceInfo> => {
        const scanPath = [...new Set([
          ...(this.customScanPaths[extractor.ideId] ?? []),
          ...(extractor.getDefaultScanPaths?.() ?? []),
        ])];
        return {
          ide: extractor.ideId,
          displayName: DISPLAY_NAMES[extractor.ideId as keyof typeof DISPLAY_NAMES],
          isAvailable: scanPath.some(p => fsSync.existsSync(p)),
          scanPath,
          sessionCount: (await this.scanIde(extractor)).length,
        };
      }));
      return createSuccess({ sources });
    } catch (error) {
      Logger.logError('listIdeSources', error);
      return createError(ErrorType.INTERNAL_ERROR, `Failed to list IDE sources: ${error}`);
    }
  }

  /**
   * 掃描所有 sessions
   */
  async scanAllSessions(args: PageArgs = {}): Promise<ToolResponse<SessionPage & { byIde: Record<string, number> }>> {
    try {
      const sessions = await this.scan();
      const byIde: Record<string, number> = Object.fromEntries(this.extractors.map(e => [e.ideId, 0]));
      for (const session of sessions) byIde[session.sourceIde]++;
      return createSuccess({ ...(await this.toPage(sessions, args)), byIde });
    } catch (error) {
      Logger.logError('scanAllSessions', error);
      return createError(ErrorType.INTERNAL_ERROR, `Failed to scan sessions: ${error}`);
    }
  }

  /**
   * 掃描特定專案的 sessions
   */
  async scanProjectSessions(args: { workspacePath: string } & PageArgs): Promise<ToolResponse<SessionPage>> {
    try {
      if (!args.workspacePath) {
        return createInvalidParamsError('workspacePath is required');
      }
      const sessions = this.filter(await this.scan(), { workspacePath: args.workspacePath });
      return createSuccess(await this.toPage(sessions, args));
    } catch (error) {
      Logger.logError('scanProjectSessions', error);
      return createError(ErrorType.INTERNAL_ERROR, `Failed to scan project sessions: ${error}`);
    }
  }

  /**
   * 取得特定 session 詳情
   */
  async getSession(args: { sessionId: string }): Promise<ToolResponse<{ session: SessionSummary }>> {
    const loaded = await this.loadSession(args.sessionId, true);
    if (!loaded.success || !loaded.data) return loaded as ToolResponse<never>;
    return createSuccess({ session: await this.toSummary(loaded.data, loaded.data.messages.length) });
  }

  /**
   * 取得 session 的 messages（保留最新的 maxMessages 則，依時間順序）
   */
  async getSessionMessages(args: { sessionId: string; maxMessages?: number }): Promise<ToolResponse<{
    messages: CapturedSession['messages'];
    totalMessages: number;
    truncated: boolean;
    notes?: string[];
  }>> {
    const loaded = await this.loadSession(args.sessionId, true);
    if (!loaded.success || !loaded.data) return loaded as ToolResponse<never>;

    const session = loaded.data;
    const messages = session.messages.slice(-(args.maxMessages ?? DEFAULT_MAX_MESSAGES));
    const notes: string[] = [];
    if (session.errorDetail) notes.push(session.errorDetail);
    if (await this.fileSize(session) > BULK_LOAD_MAX_BYTES) {
      notes.push('The session file is over 10 MB; the parser may shorten long messages or stop early.');
    }
    return createSuccess({
      messages,
      totalMessages: session.messages.length,
      truncated: messages.length < session.messages.length,
      ...(notes.length > 0 ? { notes } : {}),
    });
  }

  /**
   * 全文搜尋，與擴充套件共用 SessionSearchEngine
   */
  async searchSessions(args: {
    query?: string;
    regex?: string;
    time?: string;
    ide?: string;
    workspacePath?: string;
    limit?: number;
  }): Promise<ToolResponse<{ sessions: SearchResult[]; total: number; hasMore: boolean; partial: boolean }>> {
    try {
      // The engine treats an invalid regex as "no match" and an invalid time as "no filter";
      // a caller that cannot see the UI needs to be told instead.
      if (args.regex) {
        try {
          new RegExp(args.regex, 'i');
        } catch (error) {
          return createInvalidParamsError(`Invalid regex: ${error instanceof Error ? error.message : error}`);
        }
      }
      if (args.time?.trim() && !TimeFilter.parse(args.time)) {
        return createInvalidParamsError(`Unrecognized time filter: ${args.time}`);
      }
      if (args.ide && !this.extractors.some(e => e.ideId === args.ide)) {
        return createInvalidParamsError(`Unsupported ide: ${args.ide}. Expected one of: ${SUPPORTED_IDES.join(', ')}`);
      }

      const limit = args.limit ?? DEFAULT_SEARCH_LIMIT;
      const candidates = this.filter(await this.scan(args.ide), { time: args.time, workspacePath: args.workspacePath });
      const deadline = Date.now() + this.bulkLoadBudgetMs;
      const results: SearchResult[] = [];
      let next = 0;

      // Candidates are newest first, like the results, so the search can stop once the page is full.
      while (next < candidates.length && results.length <= limit && Date.now() < deadline) {
        const batch = candidates.slice(next, next + LOAD_CONCURRENCY);
        next += batch.length;
        const batchResults = await Promise.all(batch.map(async (session): Promise<SearchResult | undefined> => {
          const messageCount = await this.bulkLoad(session);
          const [match] = this.searchEngine.search([session], { query: args.query, regex: args.regex, limit: 1 });
          const result = match && {
            ...(await this.toSummary(session, messageCount)),
            score: match.score,
            matchedFields: match.matchedFields,
            // Metadata snippets can hold a whole title or path; cap them all alike.
            snippets: match.snippets.map(s => (s.length > 360 ? `${s.slice(0, 357)}...` : s)),
          };
          session.messages = []; // keep memory flat across thousands of transcripts
          return result;
        }));
        results.push(...batchResults.filter((r): r is SearchResult => r !== undefined));
      }

      const sessions = results.slice(0, limit);
      const hasMore = results.length > limit;
      return createSuccess({
        sessions,
        total: sessions.length,
        hasMore,
        partial: !hasMore && next < candidates.length,
      });
    } catch (error) {
      Logger.logError('searchSessions', error);
      return createError(ErrorType.INTERNAL_ERROR, `Failed to search sessions: ${error}`);
    }
  }

  /**
   * 依 ID 找出 session，並視需要載入完整 messages
   */
  async loadSession(sessionId: string, withMessages: boolean): Promise<ToolResponse<CapturedSession>> {
    try {
      const separator = sessionId?.indexOf(':') ?? -1;
      if (separator < 1 || separator === sessionId.length - 1) {
        return createInvalidParamsError('Invalid sessionId format. Expected: "ide:sessionId"');
      }

      const ide = sessionId.slice(0, separator);
      const extractor = this.extractors.find(e => e.ideId === ide);
      if (!extractor) {
        return createInvalidParamsError(`Unsupported ide: ${ide}. Expected one of: ${SUPPORTED_IDES.join(', ')}`);
      }

      const sessions = await this.scanIde(extractor);
      const session = sessions.find(s => this.toId(s) === sessionId)
        ?? sessions.find(s => `${ide}:${s.sessionId}` === sessionId);
      if (!session) {
        return createNotFoundError('Session', sessionId);
      }
      if (withMessages && !(await this.loadMessages(extractor, session))) {
        return createError(ErrorType.PARSE_ERROR, `Session file could not be read or parsed: ${session.rawPath}`);
      }
      return createSuccess(session);
    } catch (error) {
      Logger.logError('loadSession', error);
      return createError(ErrorType.INTERNAL_ERROR, `Failed to load session: ${error}`);
    }
  }

  // Helper methods

  /** 掃描指定（或全部）IDE，最新的在前 */
  private async scan(ide?: string): Promise<CapturedSession[]> {
    const extractors = this.extractors.filter(e => !ide || e.ideId === ide);
    const results = await Promise.all(extractors.map(async extractor => {
      try {
        return await this.scanIde(extractor);
      } catch (error) {
        Logger.warning(`Failed to scan ${extractor.ideId}: ${error}`);
        return [];
      }
    }));
    return this.sortNewestFirst(results.flat());
  }

  private async scanIde(extractor: IChatExtractor): Promise<CapturedSession[]> {
    const sessions = await extractor.extractAll(undefined, this.customScanPaths[extractor.ideId] ?? []);
    const byId = new Map<string, CapturedSession>();
    for (const session of this.sortNewestFirst(sessions)) {
      // Extractors with a summary step drop sessions that turn out to have no title and no message.
      if (extractor.hydrateSessionSummary && !session.title && session.messages.length === 0) continue;
      const id = this.toId(session);
      // One Copilot file can hold several snapshots of the same session.
      if (!byId.has(id)) byId.set(id, session);
    }
    return [...byId.values()];
  }

  private sortNewestFirst(sessions: CapturedSession[]): CapturedSession[] {
    return [...sessions].sort((a, b) => new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime());
  }

  private filter(sessions: CapturedSession[], query: { time?: string; workspacePath?: string }): CapturedSession[] {
    if (!query.time && !query.workspacePath) return sessions;
    return this.searchEngine.search(sessions, { ...query, limit: Math.max(1, sessions.length) }).map(m => m.session);
  }

  /** Loads the full transcript. Returns false if the extractor could not read or parse it. */
  private async loadMessages(extractor: IChatExtractor, session: CapturedSession): Promise<boolean> {
    if (session.messagesLoaded || !extractor.loadFullMessages) return true;
    // Extractors swallow read and parse failures and leave the scan preview in place,
    // while every successful load assigns a new array.
    const preview = session.messages;
    await extractor.loadFullMessages(session);
    if (session.messages === preview) return false;
    session.messagesLoaded = true;
    return true;
  }

  /** Loads a session as part of a listing or search. Returns the message count, or null if not parsed. */
  private async bulkLoad(session: CapturedSession): Promise<number | null> {
    const extractor = this.extractors.find(e => e.ideId === session.sourceIde)!;
    const needsLoad = !session.messagesLoaded && extractor.loadFullMessages;
    if (needsLoad && await this.fileSize(session) > BULK_LOAD_MAX_BYTES) {
      session.errorDetail = 'File is over 10 MB; messages were not parsed. Use get_session for the message count.';
      return null;
    }
    try {
      if (await this.loadMessages(extractor, session)) return session.messages.length;
    } catch (error) {
      Logger.warning(`Failed to load ${this.toId(session)}: ${error}`);
    }
    session.readStatus = 'error';
    session.errorDetail = 'Session file could not be read or parsed.';
    return null;
  }

  private async toPage(sessions: CapturedSession[], args: PageArgs): Promise<SessionPage> {
    const offset = args.offset ?? 0;
    const page = sessions.slice(offset, offset + (args.limit ?? DEFAULT_PAGE_SIZE));
    const deadline = Date.now() + this.bulkLoadBudgetMs;
    const summaries: SessionSummary[] = [];

    for (let i = 0; i < page.length; i += LOAD_CONCURRENCY) {
      summaries.push(...await Promise.all(page.slice(i, i + LOAD_CONCURRENCY).map(async session => {
        if (Date.now() >= deadline) {
          session.errorDetail = 'Not parsed: time budget exhausted. Use get_session for the message count.';
          return this.toSummary(session, null);
        }
        const summary = await this.toSummary(session, await this.bulkLoad(session));
        session.messages = [];
        return summary;
      })));
    }

    return { sessions: summaries, total: sessions.length, hasMore: offset + page.length < sessions.length };
  }

  private toId(session: CapturedSession): string {
    // The same session ID can exist in several files (e.g. Antigravity's per-variant folders).
    const hash = crypto.createHash('sha256').update(session.rawPath).digest('hex').slice(0, 8);
    return `${session.sourceIde}:${session.sessionId ?? ''}@${hash}`;
  }

  private async fileSize(session: CapturedSession): Promise<number> {
    if (session.fileSizeBytes === undefined) {
      session.fileSizeBytes = await fs.stat(session.rawPath).then(s => s.size, () => 0);
    }
    return session.fileSizeBytes;
  }

  private async toSummary(session: CapturedSession, messageCount: number | null): Promise<SessionSummary> {
    const firstUserText = session.messages.find(m => m.role === 'user')?.content.replace(/\s+/g, ' ').trim();
    return {
      id: this.toId(session),
      ide: session.sourceIde,
      title: session.title || firstUserText?.slice(0, 80),
      workspacePath: session.workspacePath,
      capturedAt: session.capturedAt,
      messageCount,
      fileSizeBytes: await this.fileSize(session),
      rawPath: session.rawPath,
      status: messageCount === 0 ? 'empty' : session.readStatus,
      errorDetail: session.errorDetail,
    };
  }
}
