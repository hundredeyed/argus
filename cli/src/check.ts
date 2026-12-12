// `argus check [<module>]`: does each module keep the contract (docs/module-contract.md)? It starts the modules of the
// config in this process, as the server does but listening nowhere, so the routes they add are checked too, then
// asks GET /core/skill/<module> what it found, and stops them. Errors break the contract and make the exit code 1;
// warnings and tips do not.
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import path from 'node:path'

import { readConfig } from '../../src/config.ts'
import type { Config } from '../../src/config.ts'
import { StartError, messageOf } from '../../src/errors.ts'
import type { ModuleSkillAnswer, SkillIndexAnswer } from '../../src/schemas.ts'
import { buildServer } from '../../src/server.ts'
import { isObject } from './configfile.ts'
import { CliError, paint, print, printJson, tilde } from './output.ts'

// The sections MODULE.md must have; the argus-module-docs skill writes them, with the others when they apply.
const REQUIRED_SECTIONS = ['Purpose', 'Problem', 'Examples']

// A module that the config, not its code, kept from starting: its endpoints are not checked, which is not its fault.
const NOT_STARTED = [
  /^needs (postgres|redis), which is not enabled$/,
  /^needs module "[^"]+", which (is missing|is disabled|failed)$/,
]

export interface Verdict {
  name: string
  version: string
  errors: string[]
  warnings: string[]
  tips: string[]
}

function judge(skill: ModuleSkillAnswer): Verdict {
  const verdict: Verdict = {
    name: skill.name,
    version: skill.version,
    errors: [],
    warnings: [...skill.warnings],
    tips: [],
  }
  if (skill.state === 'disabled') {
    verdict.warnings.push(
      `disabled in the config, so only its manifest was checked: argus enable ${skill.name} to check the rest`,
    )
  } else if (skill.error !== undefined) {
    if (NOT_STARTED.some((re) => re.test(skill.error ?? ''))) {
      verdict.warnings.push(`not started (${skill.error}): its endpoints and settings were not checked`)
    } else verdict.errors.push(skill.error)
  }
  if (skill.doc !== undefined) {
    if (skill.doc.trim() === '') verdict.warnings.push('MODULE.md is empty: write it with the argus-module-docs skill')
    else {
      for (const section of REQUIRED_SECTIONS) {
        if (!new RegExp(`^## ${section}\\b`, 'm').test(skill.doc)) {
          verdict.warnings.push(`MODULE.md has no "## ${section}" section`)
        }
      }
    }
  }
  if (skill.endpointsKnown) {
    if (skill.settings === undefined) {
      verdict.tips.push('it exports no settings schema: a module that takes settings should export one as `settings`')
    }
    for (const e of skill.endpoints) {
      const { body, response } = e.schema
      const answers: unknown[] = typeof response === 'object' && response !== null ? Object.values(response) : []
      const parts: unknown[] = [body, ...answers]
      const bare = parts.some((part) => typeof part === 'object' && part !== null && !('examples' in part))
      if (bare) verdict.tips.push(`${e.method} ${e.url}: give its body and answer schemas \`examples\``)
    }
  }
  return verdict
}

// Starts the modules of the config here, listening nowhere, and judges the one named, or every one the config does not
// disable (those are `skipped`). Refuses (CliError) when the modules cannot be started at all, or no module has the name.
export async function checkModules(
  config: Config,
  name: string | undefined,
): Promise<{ verdicts: Verdict[]; skipped: string[] }> {
  const token = crypto.randomBytes(32).toString('hex')
  let app: Awaited<ReturnType<typeof buildServer>>
  try {
    app = await buildServer({ config, token })
  } catch (err) {
    throw new CliError(
      `cannot start the modules to check them: ${err instanceof StartError ? err.message : messageOf(err)}`,
    )
  }
  const headers = { authorization: `Bearer ${token}` }
  let verdicts: Verdict[]
  // A module the config disables never runs: a check of every module leaves it out, and says so in a line.
  let skipped: string[] = []
  try {
    const index = (await app.inject({ url: '/core/skill', headers })).json<SkillIndexAnswer>()
    const names = index.modules.map((m) => m.name)
    if (name !== undefined && !names.includes(name)) {
      throw new CliError(`no module named "${name}" in ${config.modulesDir} (it has ${names.join(', ') || 'none'})`)
    }
    verdicts = []
    if (name === undefined) skipped = index.modules.filter((m) => m.state === 'disabled').map((m) => m.name)
    for (const m of name === undefined ? names.filter((n) => !skipped.includes(n)) : [name]) {
      // oxlint-disable-next-line no-await-in-loop -- one module after another, in the order of the index
      const skill = (
        await app.inject({ url: `/core/skill/${encodeURIComponent(m)}`, headers })
      ).json<ModuleSkillAnswer>()
      verdicts.push(judge(skill))
    }
  } finally {
    await app.close()
  }
  return { verdicts, skipped }
}

// The longest a check in a process of its own may take: every module starts in it.
const AFRESH_TIMEOUT_MS = 2 * 60 * 1000

// checkModules in a process of its own, for every module: that process runs the code on disk now, which after an
// update of the core this one does not. Each module's errors; refuses when the process cannot say.
export async function checkModulesAfresh(configPath: string | undefined): Promise<Pick<Verdict, 'name' | 'errors'>[]> {
  const args = [path.join(import.meta.dirname, 'main.ts'), 'check', '--json']
  if (configPath !== undefined) args.push('--config', path.resolve(configPath))
  // The exit code is 1 when a module breaks the contract; the JSON says which.
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      args,
      { timeout: AFRESH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, out, errOut) => {
        resolve({ stdout: out, stderr: err !== null && errOut.trim() === '' ? err.message : errOut })
      },
    )
  })
  let answer: unknown
  try {
    answer = JSON.parse(stdout)
  } catch {
    const reason = stderr.trim().split('\n').at(-1) ?? ''
    throw new CliError(`the updated argus cannot check the modules (${reason.replace(/^argus: /, '')})`)
  }
  const modules: unknown[] = isObject(answer) && Array.isArray(answer.modules) ? answer.modules : []
  return modules.flatMap((m) =>
    isObject(m) && typeof m.name === 'string' && Array.isArray(m.errors)
      ? [{ name: m.name, errors: m.errors.filter((e): e is string => typeof e === 'string') }]
      : [],
  )
}

export async function checkCommand(
  name: string | undefined,
  opts: { configPath: string | undefined; json: boolean },
): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  const { verdicts, skipped } = await checkModules(config, name)
  const failed = verdicts.filter((v) => v.errors.length > 0).length
  if (opts.json) printJson({ modulesDir: config.modulesDir, ok: failed === 0, modules: verdicts, skipped })
  else {
    print(
      paint(
        'dim',
        `checked ${String(verdicts.length)} module(s) in ${tilde(config.modulesDir)}, started in this process`,
      ),
    )
    for (const v of verdicts) {
      print()
      const ok = v.errors.length === 0
      print(`${ok ? paint('green', '✓') : paint('red', '✗')} ${paint('bold', v.name)} ${v.version}`)
      for (const e of v.errors) print(`  ${paint('red', `✗ ${e}`)}`)
      for (const w of v.warnings) print(`  ${paint('yellow', `⚠ ${w}`)}`)
      for (const t of v.tips) print(`  ${paint('dim', `· ${t}`)}`)
    }
    if (skipped.length > 0) {
      print()
      print(paint('dim', `○ not checked, disabled in the config: ${skipped.join(', ')}`))
    }
    print()
    print(
      failed === 0
        ? paint('green', '✓ every module keeps the contract')
        : paint('red', `✗ ${String(failed)} module(s) break the contract`),
    )
  }
  if (failed > 0) process.exitCode = 1
}
