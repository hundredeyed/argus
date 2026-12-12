// The git and npm that argus install, update and remove run. Each is bounded in time and never asks for a password
// (a repository that wants one fails with git's own words), and a failure is a CliError naming what failed.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { messageOf } from '../../src/errors.ts'
import { CliError } from './output.ts'

const run = promisify(execFile)

// A clone of a large module over a slow line takes a while; a fetch or a checkout far less.
const TIMEOUT_MS = 5 * 60 * 1000

const QUIET_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  // ssh asks nothing either: a key it cannot use is a failure, not a prompt.
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
}

// The last line the program wrote to stderr: git and npm put the reason there.
function reasonOf(err: unknown): string {
  if (err instanceof Error && 'stderr' in err && typeof err.stderr === 'string') {
    const lines = err.stderr
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
    const last = lines.at(-1)
    if (last !== undefined) return last.replace(/^(fatal|error|npm error):\s*/i, '')
  }
  return messageOf(err)
}

async function exec(program: string, args: string[], cwd: string | undefined, what: string): Promise<string> {
  try {
    const { stdout } = await run(program, args, {
      cwd,
      env: QUIET_ENV,
      timeout: TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    })
    return stdout.trim()
  } catch (err) {
    throw new CliError(`${what}: ${reasonOf(err)}`)
  }
}

export function git(args: string[], cwd?: string): Promise<string> {
  const [command = 'git'] = args
  return exec('git', args, cwd, `git ${command} failed`)
}

// git, answering false instead of failing: for questions such as "is this a branch?".
export async function gitOk(args: string[], cwd: string): Promise<boolean> {
  try {
    await run('git', args, { cwd, env: QUIET_ENV, timeout: TIMEOUT_MS })
    return true
  } catch {
    return false
  }
}

// The packages a module lists as its own, into its own node_modules: from its lock file when it has one.
export async function installPackages(dir: string, locked: boolean): Promise<void> {
  const args = locked
    ? ['ci', '--omit=dev', '--no-audit', '--no-fund']
    : ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock']
  await exec('npm', args, dir, `npm ${args[0] ?? ''} failed`)
}

// The packages of the core's own checkout, after it moved. In place, so a server running from the checkout keeps
// every package it has not loaded yet: `npm ci` would empty node_modules first.
export async function installCorePackages(dir: string): Promise<void> {
  await exec('npm', ['install', '--no-audit', '--no-fund'], dir, 'npm install failed')
}
