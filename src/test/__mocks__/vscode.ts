export const workspace = {
  getConfiguration: (_section?: string) => ({
    get: <T>(_key: string, defaultValue: T): T => defaultValue,
  }),
  onDidChangeConfiguration: () => ({ dispose: () => undefined }),
  workspaceFolders: undefined as Array<{ name?: string; uri: { fsPath: string } }> | undefined,
}

export const window = {
  showQuickPick: async (_items: unknown, _options?: unknown): Promise<unknown> => undefined,
  showWarningMessage: async (_message: string): Promise<unknown> => undefined,
  showErrorMessage: async (_message: string): Promise<unknown> => undefined,
}

export const commands = {
  executeCommand: async (_command: string, ..._args: unknown[]): Promise<unknown> => undefined,
}

export const ViewColumn = { One: 1 } as const

export class CancellationTokenSource {
  token = {}
}

export const TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
} as const

export class MarkdownString {
  supportHtml = false
  constructor(public readonly value: string = '') {}
}

export class TreeItem {
  id?: string
  contextValue?: string
  description?: string
  iconPath?: unknown
  tooltip?: string | MarkdownString
  command?: unknown

  constructor(
    public readonly label: string,
    public readonly collapsibleState?: number,
  ) {}
}

export class ThemeIcon {
  constructor(public readonly id: string) {}
}

export class EventEmitter<T = unknown> {
  event = (_listener: (e: T) => unknown): { dispose: () => void } => ({ dispose: () => undefined })
  fire(_event?: T): void {}
  dispose(): void {}
}
