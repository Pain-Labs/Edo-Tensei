import { IChatExtractor } from './types';
import { CopilotExtractor } from './CopilotExtractor';
import { CursorExtractor } from './CursorExtractor';
import { AntigravityExtractor } from './AntigravityExtractor';
import { KiroExtractor } from './KiroExtractor';
import { ClaudeExtractor } from './ClaudeExtractor';
import { CoworkExtractor } from './CoworkExtractor';
import { CodexExtractor } from './CodexExtractor';

/** The extractors supported by both the VS Code extension and the MCP server. */
export function createSupportedExtractors(): IChatExtractor[] {
  return [
    new CopilotExtractor(),
    new CursorExtractor(),
    new AntigravityExtractor(),
    new KiroExtractor(),
    new ClaudeExtractor(),
    new CoworkExtractor(),
    new CodexExtractor(),
    // [TODO] Windsurf and Trae extraction is intentionally disabled until reliable parsers exist.
  ];
}
