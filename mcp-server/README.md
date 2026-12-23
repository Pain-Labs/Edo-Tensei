# Edo Tensei MCP Server

The Model Context Protocol (MCP) server for Edo Tensei, enabling AI agents (Cursor, GitHub Copilot, Claude, Kiro, Antigravity) to discover and manage AI session handoffs programmatically.

## Features

The MCP Server exposes 9 tools covering:

- **Session Discovery**: Scan sessions from all supported IDEs or specific projects
- **Search**: Full-text search across session messages and metadata
- **Session Access**: Retrieve session metadata and full conversation content
- **Handoff Operations**: Generate handoff prompts (path/fullText modes) and export sessions
- **Configuration**: Get client-specific MCP configuration instructions

## Architecture: Tool / Resource / Prompt

| Primitive | Purpose | Example |
|:---|:---|:---|
| **Tool** | 🦴 Hand — performs actions | `scan_all_sessions`, `generate_handoff_prompt` |
| **Resource** | 📖 Reference — supplies context | `edotensei://docs/complete` |
| **Prompt** | 🧠 SOP template — encodes workflow | `edo-tensei:handoff-current` |

## Installation

```bash
npm install
```

Run this in the repository root. The server shares its session extractors with the VS Code extension (`src/core/extractors`), so it is built and tested from there.

## Build

```bash
npm run build:mcp
```

This writes a single self-contained file, `dist/mcp/index.js`.

## Start

```bash
node dist/mcp/index.js --workspace-root /path/to/your/workspace
```

## Development

```bash
# Watch mode (auto-rebuild)
npm run build:mcp:watch

# Tests, including an end-to-end run over stdio
npm run test:mcp-server
```

## Configuring MCP Clients

Use the VS Code command **"Edo Tensei: Show MCP Config"** to view detailed, per-client configuration instructions.

Supported clients:
- **Cursor** — AI-powered code editor
- **GitHub Copilot** — VS Code AI assistant
- **Claude Code** — Anthropic's desktop app
- **Kiro** — Professional AI IDE
- **Antigravity** — Google's AI IDE

## Available Tools

### Session Discovery

| Tool | Description |
|:---|:---|
| `scan_all_sessions` | List sessions from all supported IDEs, newest first (`limit`, `offset`) |
| `scan_project_sessions` | List sessions recorded for a workspace path (`limit`, `offset`) |
| `list_ide_sources` | List all supported IDE sources, their scan paths and session counts |
| `search_sessions` | Full-text search by keywords or regex, with time, IDE and workspace filters |

### Session Access

| Tool | Description |
|:---|:---|
| `get_session` | Get metadata and the message count of a session |
| `get_session_messages` | Get the most recent messages of a session (`maxMessages`, default 200) |

### Handoff Operations

| Tool | Description |
|:---|:---|
| `generate_handoff_prompt` | Generate handoff prompt from a session ID (path or fullText mode) |
| `export_session` | Export session to `.edo_tensei/` directory |

### Configuration

| Tool | Description |
|:---|:---|
| `get_mcp_config` | Get MCP client configuration for various AI clients |

## Supported Sources

GitHub Copilot, Cursor, Antigravity, Kiro, Claude Code, Claude Cowork and Codex CLI. Supported and tested on Windows.

Session files are only read, never modified. Known limits:

- Files over 10 MB are not parsed while listing or searching: `messageCount` is `null`, and only their metadata and opening message are searched. Reading one by ID still works.
- Listing and searching stop parsing after 25 seconds. `search_sessions` then returns `partial: true`.
- Antigravity logs may already be shortened by the IDE; `get_session_messages` says so in `notes`.
- Cowork sessions have no recorded workspace, so workspace filters never return them.
- Windsurf and Trae are not scanned because no reliable parser exists.

## Session ID Format

Sessions are identified using a composite ID: `${ide}:${sessionId}@${hash}`, for example `cursor:abc123-def456@1f2e3d4c`.

The hash tells apart copies of the same session stored in different files. `${ide}:${sessionId}` also works and picks the newest match.

## License

MIT
