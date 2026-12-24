/**
 * Runs the UI suites with a temporary home folder that holds one synthetic session per IDE,
 * so that results do not depend on (and never read) the sessions on this machine.
 *
 * Usage: node --experimental-strip-types src/test/ui/run-ui-tests.mjs [more extest options]
 */
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, rmSync } from 'fs'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join } from 'path'
import { createFixtureHome } from '../../../mcp-server/src/test/fixtureHome.ts'

const extraArgs = process.argv.slice(2)
const storageIndex = extraArgs.findIndex(arg => arg === '-s' || arg === '--storage')
const storage = storageIndex >= 0 ? extraArgs[storageIndex + 1] : join(tmpdir(), 'test-resources')
// Stale user settings of an earlier run would change what the tests see.
rmSync(join(storage, 'settings'), { recursive: true, force: true })

const home = createFixtureHome()
const workspace = join(home.root, 'workspace')
mkdirSync(workspace)
const before = home.snapshot()

const env = { ...process.env, ...home.env, EDO_UI_HOME: home.root, EDO_UI_WORKSPACE: workspace, EDO_UI_CLAUDE_FILE: home.files.claude }
for (const name of Object.keys(env)) {
  // Inherited from a VS Code terminal or agent, these break the VS Code under test.
  if (/^(ELECTRON_|VSCODE_)/.test(name)) delete env[name]
}

const extest = createRequire(import.meta.url).resolve('vscode-extension-tester/out/cli.js')
const result = spawnSync(process.execPath, [
  extest, 'setup-and-run', 'out/test/ui/**/*.ui.test.js',
  '-e', '.vscode-test/extensions', '-c', '1.96.0', '-r', workspace, ...extraArgs,
], { env, stdio: 'inherit' })

let status = result.status ?? 1
const after = home.snapshot()
const changed = Object.keys(before).filter(file => before[file] !== after[file])
if (changed.length > 0) {
  console.error(`Session files must stay untouched, but these changed:\n${changed.join('\n')}`)
  status = 1
}
if (existsSync(home.root)) home.remove()
process.exit(status)
