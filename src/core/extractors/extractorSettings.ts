/**
 * Settings used by the extractors, supplied by whichever host runs them.
 *
 * The extractors are shared by the VS Code extension and the standalone MCP
 * server, so they must not import `vscode`. The extension registers a reader
 * backed by its configuration; without one, every setting uses its fallback.
 */
export type ExtractorSettingKey = 'lazyLoadMessages' | 'customScanPaths';

type ExtractorSettingsReader = (key: ExtractorSettingKey) => unknown;

let settingsReader: ExtractorSettingsReader | undefined;

export function setExtractorSettingsReader(reader: ExtractorSettingsReader | undefined): void {
  settingsReader = reader;
}

export function getExtractorSetting<T>(key: ExtractorSettingKey, fallback: T): T {
  try {
    return (settingsReader?.(key) as T | undefined) ?? fallback;
  } catch {
    return fallback;
  }
}
