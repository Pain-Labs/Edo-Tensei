import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { ActivityBar, EditorView, InputBox, VSBrowser, WebView, Workbench } from 'vscode-extension-tester'
import { By, Key, WebElement } from 'selenium-webdriver'
import { expect } from 'chai'

/**
 * What a user does with a session: find it, read it, hand it over, export it.
 * Runs against the synthetic sessions installed by run-ui-tests.mjs.
 */
const IDES = ['Claude', 'Copilot', 'Cursor', 'Antigravity', 'Kiro', 'Codex', 'Cowork']
const claudeAnswer = 'The claude reader stops before the final newline; flushing the buffer fixes it.'
const claudeQuestion = 'Why does the claude parser drop the last line?'

const driver = () => VSBrowser.instance.driver

function readClipboard(): string {
  const [command, ...args] = process.platform === 'win32'
    ? ['powershell', '-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw']
    : process.platform === 'darwin' ? ['pbpaste'] : ['xclip', '-selection', 'clipboard', '-o']
  return execFileSync(command, args, { encoding: 'utf8' }).replace(/\r\n/g, '\n').trim()
}

type Row = { text: string; level: number }

async function rows(): Promise<Row[]> {
  return driver().executeScript(`
    return Array.from(document.querySelectorAll('.sidebar .monaco-list-row'))
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
      .map(r => ({ text: (r.textContent || '').replace(/\\s+/g, ' ').trim(), level: Number(r.getAttribute('aria-level')) }));
  `)
}

async function childrenOf(ide: string): Promise<string[]> {
  const all = await rows()
  const start = all.findIndex(row => row.level === 1 && isIde(row.text, ide))
  const rest = all.slice(start + 1)
  const end = rest.findIndex(row => row.level === 1)
  return start < 0 ? [] : (end < 0 ? rest : rest.slice(0, end)).map(row => row.text)
}

const isIde = (text: string, ide: string) => new RegExp(`^(Claude )?${ide}`).test(text)
  && !(ide === 'Claude' && /Cowork/.test(text))

async function rowElement(index: number): Promise<WebElement> {
  return driver().findElement(By.css(`.sidebar .monaco-list-row[data-index="${index}"]`))
}

async function ideRow(ide: string): Promise<WebElement> {
  const index = (await rows()).findIndex(row => row.level === 1 && isIde(row.text, ide))
  expect(index, `${ide} is not listed`).to.be.at.least(0)
  return rowElement(index)
}

async function expand(ide: string): Promise<void> {
  const row = await ideRow(ide)
  if (await row.getAttribute('aria-expanded') !== 'true') await row.click()
  await driver().wait(async () => {
    const children = await childrenOf(ide)
    return children.length > 0 && !children.some(text => /loading|scanning/i.test(text))
  }, 20_000, `${ide} did not list its sessions`)
}

async function collapseAll(): Promise<void> {
  for (const ide of IDES) {
    const row = await ideRow(ide)
    if (await row.getAttribute('aria-expanded') === 'true') {
      await row.click()
      await driver().sleep(250)
    }
  }
}

/** The first session of an IDE. */
async function sessionRow(ide: string): Promise<WebElement> {
  await expand(ide)
  const all = await rows()
  return rowElement(all.findIndex(row => row.level === 1 && isIde(row.text, ide)) + 1)
}

async function runMenu(row: WebElement, title: string): Promise<void> {
  await driver().actions().contextClick(row).perform()
  const entry = await driver().wait(async () => {
    for (const label of await driver().findElements(By.css('.monaco-menu-container .action-item:not(.separator) .action-label'))) {
      try {
        if ((await label.getText()).trim() === title) return label
      } catch { /* stale, retry */ }
    }
    return null
  }, 6_000, `Menu entry "${title}" not found`) as WebElement
  await driver().sleep(200)
  await entry.click()
}

async function clickInline(row: WebElement, title: string): Promise<void> {
  await driver().actions().move({ origin: row }).perform()
  await driver().wait(async () => {
    for (const action of await row.findElements(By.css('.actions .action-label'))) {
      if ((await action.getAttribute('aria-label') ?? '').includes(title) && await action.isDisplayed()) {
        await action.click()
        return true
      }
    }
    return false
  }, 6_000, `Inline action "${title}" not found`)
}

async function waitForClipboard(expected: string): Promise<string> {
  await driver().wait(() => readClipboard().includes(expected), 15_000, `Clipboard does not contain "${expected}"`)
  return readClipboard()
}

/** Text of the Markdown preview that is currently open. */
async function previewText(): Promise<string> {
  const view = new WebView()
  await view.switchToFrame(10_000)
  try {
    return await (await view.findWebElement(By.css('body'))).getText()
  } finally {
    await view.switchBack()
  }
}

async function waitForPreview(expected: string): Promise<void> {
  await driver().wait(async () => {
    try { return (await previewText()).includes(expected) } catch { return false }
  }, 30_000, `The transcript does not show "${expected}"`)
}

describe('Edo Tensei sessions', function () {
  this.timeout(120_000)

  const workspace = process.env.EDO_UI_WORKSPACE ?? ''

  before(async function () {
    expect(workspace, 'Run this suite with "npm run test:ui", which prepares the sessions').to.not.equal('')
    await VSBrowser.instance.waitForWorkbench()
    const control = await driver().wait(() => new ActivityBar().getViewControl('Edo Tensei'), 30_000, 'Edo Tensei icon not found')
    await control!.openView()
    await driver().wait(async () => (await rows()).length >= IDES.length, 30_000, 'IDE list did not appear')
  })

  beforeEach(async function () {
    await driver().actions().sendKeys(Key.ESCAPE).perform()
    execFileSync(process.platform === 'win32' ? 'cmd' : 'sh', process.platform === 'win32' ? ['/c', 'echo cleared|clip'] : ['-c', 'true'])
    await collapseAll()
  })

  after(async function () {
    await new EditorView().closeAllEditors().catch(() => undefined)
  })

  for (const ide of IDES) {
    it(`lists the ${ide} session when the IDE is expanded`, async function () {
      await expand(ide)
      expect(await childrenOf(ide)).to.have.length(1)
    })
  }

  it('clicking a session shows its whole conversation', async function () {
    await (await sessionRow('Claude')).click()
    await waitForPreview(claudeAnswer)
    expect(await previewText()).to.include(claudeQuestion)
  })

  it('Copy Handoff Prompt and Copy Reference Prompt point to the session file', async function () {
    await clickInline(await sessionRow('Claude'), 'Copy Handoff Prompt')
    await waitForClipboard('claude-session.jsonl')
    await runMenu(await sessionRow('Codex'), 'Copy Reference Prompt')
    await waitForClipboard('rollout-1.jsonl')
  })

  it('Copy Context Prompt contains the conversation itself', async function () {
    await runMenu(await sessionRow('Claude'), 'Copy Context Prompt')
    expect(await waitForClipboard(claudeAnswer)).to.include(claudeQuestion)
  })

  it('Copy Raw File Path copies an existing file', async function () {
    await clickInline(await sessionRow('Claude'), 'Copy Raw File Path')
    expect(fs.existsSync(await waitForClipboard('claude-session.jsonl'))).to.equal(true)
  })

  it('exporting a session writes the conversation into the workspace', async function () {
    await runMenu(await sessionRow('Claude'), 'Export Parsed Session to .edo_tensei')
    const folder = path.join(workspace, '.edo_tensei')
    const exported = () => fs.existsSync(folder)
      ? (fs.readdirSync(folder, { recursive: true }) as string[]).filter(file => file.endsWith('.md')) : []
    await driver().wait(() => exported().length > 0, 15_000, 'Nothing was exported')
    await driver().wait(() => fs.readFileSync(path.join(folder, exported()[0]), 'utf8').includes(claudeAnswer), 5_000,
      'The exported file lacks the conversation')
  })

  it('Scan All IDEs finds every session, and search finds one by the text of a message', async function () {
    await new Workbench().executeCommand('Scan All IDEs')
    await driver().wait(async () => (await driver().findElement(By.css('body')).getText()).includes('Found 7 sessions'), 30_000,
      'The scan did not report 7 sessions')
    await new Workbench().executeCommand('Search Sessions')
    const input = await InputBox.create()
    await input.setText('codex reader stops')
    await driver().wait(async () => (await input.getQuickPicks()).length === 1, 15_000, 'Search should leave one session')
    await input.confirm()
    await waitForPreview('The codex reader stops before the final newline')
  })

  it('refreshing an IDE picks up a new session', async function () {
    await expand('Claude')
    const source = process.env.EDO_UI_CLAUDE_FILE!
    const added = path.join(path.dirname(source), 'second-session.jsonl')
    fs.writeFileSync(added, fs.readFileSync(source, 'utf8').split('claude parser').join('second parser'))
    try {
      await clickInline(await ideRow('Claude'), 'Refresh This IDE')
      await driver().wait(async () => (await childrenOf('Claude')).length === 2, 20_000, 'The new session is not listed')
    } finally {
      fs.rmSync(added)
    }
  })
})
