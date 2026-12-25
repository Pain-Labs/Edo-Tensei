import * as fs from 'fs'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answer, copilotAgentLog, createFixtureHome, question, SESSION_IDS, WORKSPACE, type FixtureHome } from '../../../mcp-server/src/test/fixtureHome'
import { CopilotExtractor } from '../../core/extractors/CopilotExtractor'
import { setExtractorSettingsReader } from '../../core/extractors/extractorSettings'

describe('sessions of the Copilot agent', () => {
  let home: FixtureHome
  const conversation = [
    { role: 'user', content: question('agent') },
    { role: 'assistant', content: answer('agent') },
  ]
  const add = (id: string, text: string) => {
    const file = path.join(home.root, '.copilot', 'session-state', id, 'events.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    return file
  }

  beforeEach(() => {
    home = createFixtureHome()
    for (const [name, value] of Object.entries(home.env)) vi.stubEnv(name, value)
  })
  afterEach(() => {
    setExtractorSettingsReader(undefined)
    vi.unstubAllEnvs()
    home.remove()
  })

  it.each([undefined, { limit: 50 }])('lists them with the other Copilot sessions, and loads the text later (%o)', async options => {
    const file = add('agent-session', copilotAgentLog())
    const extractor = new CopilotExtractor()
    const sessions = await extractor.extractAll(undefined, [], options)
    expect(sessions).toHaveLength(2)
    const session = sessions.find(s => s.rawPath === file)!
    expect(session.workspacePath).toBe(WORKSPACE)

    await extractor.hydrateSessionSummary(session)
    expect(session).toMatchObject({ sessionId: 'agent-session', readStatus: 'success', messages: [conversation[0]] })
    await extractor.loadFullMessages(session)
    expect(session.messages).toMatchObject(conversation)
    expect(session.messages).toHaveLength(2)
  })

  it('reads the whole text at once when lazy loading is off', async () => {
    setExtractorSettingsReader(key => key === 'lazyLoadMessages' ? false : undefined)
    add('agent-session', copilotAgentLog())
    const session = (await new CopilotExtractor().extractAll()).find(s => s.sessionId === 'agent-session')
    expect(session?.messages).toMatchObject(conversation)
  })

  it('filters by folder, and skips sessions without a message', async () => {
    add('here', copilotAgentLog())
    add('elsewhere', copilotAgentLog('C:\\Work\\other'))
    add('unused', copilotAgentLog().split('\n')[0])
    fs.mkdirSync(path.join(home.root, '.copilot', 'session-state', 'no-log'))
    const sessions = await new CopilotExtractor().extractAll(WORKSPACE)
    expect(sessions.map(s => s.sessionId).sort()).toEqual([SESSION_IDS.copilot, 'here'].sort())
  })
})
