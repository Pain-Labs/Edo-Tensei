/**
 * Edo Tensei MCP Server Implementation
 *
 * This file is responsible for:
 * - Initializing the low-level MCP Server (supports Logging / Prompts / Resources / Tools Capabilities)
 * - Registering all tools, prompt templates, and documentation resources
 * - Handling tool call requests and routing them to the corresponding Tools class
 * - Supporting the MCP Roots protocol for dynamically obtaining the workspace path
 * - Structured MCP Logging (log level can be dynamically set by the client)
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  LoggingLevel,
  ReadResourceRequestSchema,
  RootsListChangedNotificationSchema,
  SetLevelRequestSchema,
  type Root,
} from '@modelcontextprotocol/sdk/types.js';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { z } from 'zod/v4';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { DEFAULT_MAX_MESSAGES, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, SUPPORTED_IDES, SessionTools } from './tools/sessionTools.js';
import { HandoffTools } from './tools/handoffTools.js';
import { createInvalidParamsError } from './utils/ResponseFactory.js';
import { Logger } from './utils/Logger.js';

const SERVER_NAME = 'edo-tensei';
const SERVER_VERSION = '1.0.0';

// ── Logging ────────────────────────────────────────────────────────────────────

const LOG_LEVEL_ORDER: LoggingLevel[] = [
  'debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency',
];

// ── Tool definitions (schemas) ─────────────────────────────────────────────────────

const SESSION_ID_DESCRIPTION = 'Session ID exactly as returned by a scan or search ("ide:sessionId@hash"). "ide:sessionId" also works and picks the newest match.';

const PAGE_SCHEMA = {
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe(`Sessions per page (default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}).`),
  offset: z.number().int().min(0).optional().describe('Number of sessions to skip, for paging. Default: 0.'),
};

const TOOL_DEFS = {
  scan_all_sessions: {
    description: 'List sessions from all supported IDEs, newest first, one page at a time. Returns the overall total and a per-IDE count. messageCount is null for sessions that were not parsed (files over 10 MB, or the time budget ran out).',
    schema: PAGE_SCHEMA,
  },
  scan_project_sessions: {
    description: 'List sessions whose recorded workspace is the given path, a parent of it, or inside it, newest first, one page at a time. Sessions without a recorded workspace (all Cowork sessions, some Antigravity and Kiro ones) are never included.',
    schema: {
      workspacePath: z.string().min(1).describe('Absolute path to the workspace/project directory. It does not have to exist anymore.'),
      ...PAGE_SCHEMA,
    },
  },
  list_ide_sources: {
    description: 'List the supported IDEs with their scan paths, whether any of those paths exist, and how many sessions were found.',
    schema: {},
  },
  get_session: {
    description: 'Get metadata and the message count of one session, without its messages.',
    schema: {
      sessionId: z.string().min(1).describe(SESSION_ID_DESCRIPTION),
    },
  },
  get_session_messages: {
    description: `Get the conversation of one session in chronological order. Returns the most recent ${DEFAULT_MAX_MESSAGES} messages unless maxMessages is given; "truncated" tells whether older messages were left out and "totalMessages" how many exist.`,
    schema: {
      sessionId: z.string().min(1).describe(SESSION_ID_DESCRIPTION),
      maxMessages: z.number().int().min(1).optional().describe(`How many of the most recent messages to return. Default: ${DEFAULT_MAX_MESSAGES}.`),
    },
  },
  search_sessions: {
    description: 'Full-text search over session messages, titles, workspace paths and file paths, newest first. Files over 10 MB are matched on metadata and their opening message only. "partial" is true if the time budget ran out before every candidate was checked; narrow the search with ide, time or workspacePath.',
    schema: {
      query: z.string().optional().describe('Space-separated keywords, case-insensitive. Every keyword must appear somewhere in the session.'),
      regex: z.string().optional().describe('Case-insensitive regular expression. Takes precedence over query.'),
      time: z.string().optional().describe('Last-activity filter, e.g. "today", "yesterday", "this week", "recent 3 days", "2026/05/01 - 2026/05/07".'),
      ide: z.enum(SUPPORTED_IDES).optional().describe('Only search this IDE.'),
      workspacePath: z.string().optional().describe('Only sessions whose recorded workspace is this path, a parent of it, or inside it.'),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe('Maximum number of results. Default: 30.'),
    },
  },
  generate_handoff_prompt: {
    description: 'Generate a handoff prompt for a session. The session is loaded by ID. "path" mode references the session file; "fullText" mode embeds the whole conversation, which can be very large.',
    schema: {
      sessionId: z.string().min(1).describe(SESSION_ID_DESCRIPTION),
      mode: z.enum(['path', 'fullText']).describe('Handoff mode: "path" for file reference, "fullText" for embedded conversation.'),
      language: z.enum(['English', 'Traditional Chinese', 'Simplified Chinese', 'Japanese', 'Korean']).optional().describe('Language for the prompt (default: English).'),
      filePath: z.string().optional().describe('Path mode: use this file path instead of looking the session up.'),
      ide: z.string().optional().describe('IDE identifier (auto-detected from sessionId if not provided).'),
      messages: z.array(z.object({
        role: z.string(),
        content: z.string(),
        thought: z.string().optional(),
      })).optional().describe('fullText mode: use these messages instead of loading the session.'),
    },
  },
  export_session: {
    description: 'Export a session as Markdown to the .edo_tensei/ directory in the workspace. The session is loaded by ID.',
    schema: {
      sessionId: z.string().min(1).describe(SESSION_ID_DESCRIPTION),
      targetWorkspace: z.string().optional().describe('Target workspace path (defaults to configured workspace root).'),
      sessionData: z.object({
        ide: z.string(),
        title: z.string().optional(),
        workspacePath: z.string().optional(),
        capturedAt: z.string(),
        messages: z.array(z.object({
          role: z.string(),
          content: z.string(),
          thought: z.string().optional(),
          timestamp: z.string().optional(),
        })),
      }).optional().describe('Session data for export (if not already cached).'),
    },
  },
  get_mcp_config: {
    description: 'Get MCP client configuration instructions for various AI clients (Cursor, Copilot, Claude, etc.).',
    schema: {
      client: z.enum(['cursor', 'copilot', 'claude', 'kiro', 'windsurf', 'antigravity']).optional().describe('Specific client to get config for (optional).'),
    },
  },
};

// ── Prompt definitions ─────────────────────────────────────────────────────────

const PROMPT_DEFS = {
  'edo-tensei:handoff-current': {
    description: 'Generate a handoff prompt for the current/most recent session.',
    args: {
      targetIde: z.string().optional().describe('Target IDE that will receive the handoff (affects prompt format).'),
    },
  },
  'edo-tensei:export-project': {
    description: 'Export all sessions for a specific project to .edo_tensei/ directory.',
    args: {
      workspacePath: z.string().describe('Absolute path to the project workspace.'),
    },
  },
};

// ── Resource definitions ───────────────────────────────────────────────────────

const RESOURCE_DEFS = {
  'edotensei://docs/complete': {
    name: 'Edo Tensei Complete Documentation',
    description: 'Complete reference for Edo Tensei MCP server including tool schemas, session ID format, handoff prompt structure, and workflow examples.',
    mimeType: 'text/markdown',
  },
};

// ── Server Class ─────────────────────────────────────────────────────────────

export class EdoTenseiMCPServer {
  private server: Server;
  private sessionTools: SessionTools;
  private handoffTools: HandoffTools;
  private workspaceRoot: string | undefined;
  private currentLogLevel: LoggingLevel = 'info';

  constructor(initialWorkspaceRoot?: string) {
    this.workspaceRoot = initialWorkspaceRoot;
    this.sessionTools = new SessionTools(initialWorkspaceRoot);
    this.handoffTools = new HandoffTools(initialWorkspaceRoot, this.sessionTools);

    this.server = new Server(
      { name: SERVER_NAME, version: SERVER_VERSION },
      {
        capabilities: {
          logging: {},
          prompts: {},
          resources: {},
          tools: {},
        },
      }
    );

    this.setupHandlers();
  }

  getWorkspaceRoot(): string | undefined {
    return this.workspaceRoot;
  }

  async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport);
  }

  // ── Setup Handlers ───────────────────────────────────────────────────────────

  private setupHandlers(): void {
    // Logging
    this.server.setRequestHandler(SetLevelRequestSchema, async (request) => {
      const { level } = request.params;
      if (LOG_LEVEL_ORDER.includes(level)) {
        this.currentLogLevel = level;
        Logger.setLevel(level);
        Logger.info(`[MCP] Log level set to ${level}`);
      }
      return {};
    });

    // Tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: Object.entries(TOOL_DEFS).map(([name, def]) => ({
        name,
        description: def.description,
        // `io: 'input'` keeps optional/default fields out of `required`.
        inputSchema: z.toJSONSchema(z.object(def.schema), { io: 'input' }) as { type: 'object' },
      })),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) =>
      this.handleToolCall(request.params.name, request.params.arguments)
    );

    // Prompts
    this.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
      prompts: Object.entries(PROMPT_DEFS).map(([name, def]) => ({
        name,
        description: def.description,
        arguments: Object.entries(def.args).map(([argName, argDef]) => ({
          name: argName,
          description: (argDef as any).description || '',
          required: !(argDef as any).isOptional && !(argDef as any).optional?.(),
        })),
      })),
    }));

    this.server.setRequestHandler(GetPromptRequestSchema, async (request) =>
      this.handleGetPrompt(request.params.name, request.params.arguments)
    );

    // Resources
    this.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: Object.entries(RESOURCE_DEFS).map(([uri, def]) => ({
        uri,
        name: def.name,
        description: def.description,
        mimeType: def.mimeType,
      })),
    }));

    this.server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
      this.handleReadResource(request.params.uri)
    );

    // Roots (for workspace path discovery)
    this.server.setRequestHandler(RootsListChangedNotificationSchema, async () => {
      Logger.info('[MCP] Roots list changed notification received');
      return {};
    });
  }

  // ── Tool Handlers ────────────────────────────────────────────────────────────

  private async handleToolCall(name: string, rawArgs: unknown): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    Logger.info(`[Tool] ${name}`, rawArgs);

    let args: any = rawArgs ?? {};
    if (Object.hasOwn(TOOL_DEFS, name)) {
      const parsed = z.object(TOOL_DEFS[name as keyof typeof TOOL_DEFS].schema as z.ZodRawShape).safeParse(args);
      if (!parsed.success) {
        const problems = parsed.error.issues.map(i => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
        return {
          content: [{ type: 'text', text: JSON.stringify(createInvalidParamsError(problems), null, 2) }],
          isError: true,
        };
      }
      args = parsed.data;
    }

    try {
      let result: any;

      switch (name) {
        case 'scan_all_sessions':
          result = await this.sessionTools.scanAllSessions(args);
          break;

        case 'scan_project_sessions':
          result = await this.sessionTools.scanProjectSessions(args);
          break;

        case 'list_ide_sources':
          result = await this.sessionTools.listIdeSources();
          break;

        case 'get_session':
          result = await this.sessionTools.getSession(args);
          break;

        case 'get_session_messages':
          result = await this.sessionTools.getSessionMessages(args);
          break;

        case 'search_sessions':
          result = await this.sessionTools.searchSessions(args);
          break;

        case 'generate_handoff_prompt':
          result = await this.handoffTools.generateHandoffPrompt(args);
          break;

        case 'export_session':
          result = await this.handoffTools.exportSession(args);
          break;

        case 'get_mcp_config':
          result = this.generateMcpConfig(args?.client);
          break;

        default:
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
            isError: true,
          };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: !result.success,
      };
    } catch (error) {
      Logger.error(`[Tool] ${name} failed`, error);
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: String(error) }) }],
        isError: true,
      };
    }
  }

  // ── Prompt Handlers ──────────────────────────────────────────────────────────

  private async handleGetPrompt(name: string, args?: any): Promise<any> {
    Logger.info(`[Prompt] ${name}`, args);

    switch (name) {
      case 'edo-tensei:handoff-current': {
        const targetIde = args?.targetIde || 'unknown';
        return {
          description: `Generate handoff prompt for current session (target: ${targetIde})`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Please scan for the most recent session and generate a handoff prompt for transferring to ${targetIde}. Use the scan_all_sessions tool first, then generate_handoff_prompt for the most recent session.`,
              },
            },
          ],
        };
      }

      case 'edo-tensei:export-project': {
        const workspacePath = args?.workspacePath || this.workspaceRoot;
        return {
          description: `Export all sessions for project: ${workspacePath}`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Please scan for all sessions related to workspace "${workspacePath}" and export them to the .edo_tensei/ directory. Use scan_project_sessions followed by export_session for each session.`,
              },
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown prompt: ${name}`);
    }
  }

  // ── Resource Handlers ────────────────────────────────────────────────────────

  private async handleReadResource(uri: string): Promise<any> {
    Logger.info(`[Resource] ${uri}`);

    switch (uri) {
      case 'edotensei://docs/complete': {
        const docs = this.generateCompleteDocs();
        return {
          contents: [{
            uri,
            mimeType: 'text/markdown',
            text: docs,
          }],
        };
      }

      default:
        throw new Error(`Unknown resource: ${uri}`);
    }
  }

  // ── Helper Methods ──────────────────────────────────────────────────────────

  private generateMcpConfig(client?: string): any {
    const configs: Record<string, any> = {
      cursor: {
        success: true,
        config: {
          client: 'cursor',
          configPath: path.join(os.homedir(), '.cursor', 'mcp.json'),
          command: 'node',
          args: ['${extensionPath}/dist/mcp/index.js', '--workspace-root', '${workspaceRoot}'],
          json: {
            mcpServers: {
              'edo-tensei': {
                command: 'node',
                args: ['/path/to/edo-tensei/dist/mcp/index.js'],
                env: {},
              },
            },
          },
        },
      },
      copilot: {
        success: true,
        config: {
          client: 'copilot',
          configPath: 'VS Code Settings (User Settings JSON)',
          command: 'node',
          args: ['${extensionPath}/dist/mcp/index.js'],
          json: {
            'mcp.servers': {
              'edo-tensei': {
                command: 'node',
                args: ['/path/to/edo-tensei/dist/mcp/index.js'],
                type: 'stdio',
              },
            },
          },
        },
      },
      claude: {
        success: true,
        config: {
          client: 'claude',
          configPath: path.join(os.homedir(), '.claude', 'mcp.json'),
          command: 'node',
          args: ['${extensionPath}/dist/mcp/index.js'],
          json: {
            mcpServers: {
              'edo-tensei': {
                command: 'node',
                args: ['/path/to/edo-tensei/dist/mcp/index.js'],
              },
            },
          },
        },
      },
    };

    if (client && configs[client]) {
      return configs[client];
    }

    return {
      success: true,
      configs: Object.values(configs).map((c: any) => c.config),
    };
  }

  private generateCompleteDocs(): string {
    return `# Edo Tensei MCP Server - Complete Documentation

## Overview

Edo Tensei MCP Server enables AI agents to discover, read, and export AI chat sessions from various IDEs including Cursor, GitHub Copilot, Claude Code, Kiro, and more.

## Session ID Format

Sessions are identified using a composite ID: \`\${ide}:\${sessionId}@\${hash}\`

The hash tells apart copies of the same session stored in different files. Pass IDs back exactly as returned. \`\${ide}:\${sessionId}\` also works and picks the newest match.

Supported IDE ids: ${SUPPORTED_IDES.join(', ')}.

## Tools Reference

### Session Discovery

**scan_all_sessions**
- Lists sessions from all supported IDEs, newest first
- Paged with \`limit\` (default ${DEFAULT_PAGE_SIZE}) and \`offset\`; \`total\` and \`byIde\` cover everything found
- \`messageCount\` is null when a session was not parsed (file over 10 MB, or time budget exhausted)

**scan_project_sessions**
- Filters sessions by workspace/project path
- Useful for finding context relevant to current project
- Sessions without a recorded workspace (all Cowork sessions, some Antigravity and Kiro ones) are not included

**list_ide_sources**
- Lists all supported IDEs and their availability
- Shows scan paths and session counts per IDE

**search_sessions**
- Full-text search over messages, titles, workspace paths and file paths
- \`query\` (all keywords must match) or \`regex\`, plus \`time\`, \`ide\` and \`workspacePath\` filters
- Files over 10 MB are matched on metadata and their opening message only

### Session Access

**get_session**
- Returns session metadata and message count (no messages)
- Use for checking if a session exists

**get_session_messages**
- Returns the most recent messages in chronological order (default ${DEFAULT_MAX_MESSAGES}, change with \`maxMessages\`)
- \`totalMessages\` and \`truncated\` tell whether older messages were left out
- \`notes\` reports known gaps, such as logs that are already shortened by the IDE

### Handoff Operations

**generate_handoff_prompt**
- Mode \`path\`: Returns prompt with file path reference (token-efficient)
- Mode \`fullText\`: Returns prompt with embedded conversation
- Supports multiple languages
- Loads the session by ID; \`filePath\` and \`messages\` are only needed to override it

**export_session**
- Saves session to \`.edo_tensei/\` directory
- Creates Markdown file with formatted transcript

## Workflow Examples

### Basic Handoff

1. \`scan_all_sessions\` → Find recent sessions
2. \`get_session\` → Verify session details
3. \`generate_handoff_prompt\` → Create handoff prompt

### Project Context Export

1. \`scan_project_sessions\` with \`workspacePath\`
2. For each session: \`export_session\`

## Safety Notes

- Original session files are only read, never modified
- Windsurf and Trae are not scanned because no reliable parser exists. To hand off such a session, pass its \`messages\` to \`generate_handoff_prompt\`
- Check \`estimatedTokens\` before using a fullText prompt
- Supported and tested on Windows
`;
  }
}
