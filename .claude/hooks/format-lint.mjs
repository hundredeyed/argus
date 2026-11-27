// Claude Code PostToolUse hook for Edit and Write. Fixes what the linter can fix in the edited file, formats it, and
// hands the findings that remain back to Claude (exit code 2). Left alone: files outside the repository, files git
// ignores, files the tools do not handle, and a checkout without node_modules.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')

let raw = ''
for await (const chunk of process.stdin) raw += chunk
const input = JSON.parse(raw)
const edited = input.tool_response?.filePath ?? input.tool_input?.file_path
if (typeof edited !== 'string') process.exit(0)

const file = path.relative(root, path.resolve(root, edited))
if (file.startsWith('..') || path.isAbsolute(file) || !fs.existsSync(path.join(root, file))) process.exit(0)
if (spawnSync('git', ['check-ignore', '-q', file], { cwd: root }).status === 0) process.exit(0)

function run(tool, args) {
  const bin = path.join(root, 'node_modules/.bin', tool)
  if (!fs.existsSync(bin)) process.exit(0)
  return spawnSync(bin, args, { cwd: root, encoding: 'utf8' })
}

// Handed only a path it ignores, oxlint finds no file and fails: its own ignore patterns are checked first.
const { ignorePatterns = [] } = JSON.parse(fs.readFileSync(path.join(root, '.oxlintrc.json'), 'utf8'))
const linted = file.endsWith('.ts') && !ignorePatterns.some((pattern) => path.matchesGlob(file, pattern))
const lint = linted ? run('oxlint', ['--deny-warnings', '--fix', '--format=unix', file]) : null
if (/\.(ts|js|mjs|cjs|json|jsonc|md|ya?ml)$/.test(file)) run('oxfmt', ['--no-error-on-unmatched-pattern', file])

if (lint !== null && lint.status !== 0) {
  process.stderr.write(
    `oxlint findings left in ${file} (fix them, or justify a suppression):\n${lint.stdout}${lint.stderr}`,
  )
  process.exit(2)
}
