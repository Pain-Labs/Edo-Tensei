import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { getExtractorSetting, setExtractorSettingsReader } from '../../core/extractors/extractorSettings'
import { ClaudeExtractor } from '../../core/extractors/ClaudeExtractor'

describe('extractor settings', () => {
  afterEach(() => {
    setExtractorSettingsReader(undefined)
    vi.unstubAllEnvs()
  })

  it('uses the fallback without a reader, for unset values and when the reader throws', () => {
    expect(getExtractorSetting('lazyLoadMessages', true)).toBe(true)
    setExtractorSettingsReader(() => undefined)
    expect(getExtractorSetting('lazyLoadMessages', true)).toBe(true)
    setExtractorSettingsReader(() => { throw new Error('no configuration') })
    expect(getExtractorSetting('lazyLoadMessages', true)).toBe(true)
  })

  it('applies lazyLoadMessages=false and customScanPaths supplied by the host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'edo-settings-'))
    // Keep the default scan path away from the developer's real sessions.
    vi.stubEnv('HOME', join(root, 'home'))
    vi.stubEnv('USERPROFILE', join(root, 'home'))
    try {
      await mkdir(join(root, 'C--Work-demo'))
      const record = (type: string) => JSON.stringify({ type, cwd: 'C:\\Work\\demo', message: { role: type, content: `${type} ${'x'.repeat(100)}` } })
      await writeFile(join(root, 'C--Work-demo', 'custom-session.jsonl'), `${record('user')}\n${record('assistant')}\n`)
      setExtractorSettingsReader(key => (key === 'customScanPaths' ? { claude: [root] } : false))

      const session = (await new ClaudeExtractor().extractAll()).find(s => s.sessionId === 'custom-session')
      expect(session?.messagesLoaded).toBe(true)
      expect(session?.messages).toHaveLength(2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
