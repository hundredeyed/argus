import fs from 'node:fs/promises'
import path from 'node:path'

import { Type, type Static } from '@fastify/type-provider-typebox'
import semver from 'semver'

import { StartError, codeOf, messageOf } from './errors.ts'
import { validator } from './validate.ts'

const Name = Type.String({ pattern: '^[a-z][a-z0-9-]*$' })
// A semver range, such as ^0.2.0; that it parses as one is checked after the schema.
const Range = Type.String({ minLength: 1, maxLength: 100 })

// The "argus" field of a module's package.json (docs/module-contract.md). One definition gives the checks, the
// defaults and the type; keys it does not list are ignored.
const Argus = Type.Object({
  name: Name,
  // The versions of the core the module works with.
  core: Range,
  // When the module last changed, YYYY-MM-DD.
  updated: Type.Optional(Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' })),
  needs: Type.Object(
    {
      // Each module it calls, with the versions of it that it works with.
      modules: Type.Record(Name, Range, { default: {}, additionalProperties: false }),
      stores: Type.Array(Type.String({ enum: ['postgres', 'redis'] }), { default: [] }),
    },
    { default: {} },
  ),
})

// The names of the modules and stores a module needs.
export interface Needs {
  modules: string[]
  stores: string[]
}

// Names no module may take: `argus skill all` shows every module at once, so `all` cannot be one of them.
const RESERVED_NAMES = new Set(['all'])

// The longest a package.json description may be: a sentence. The long description is MODULE.md.
const MAX_DESCRIPTION = 200
// The long description beside package.json; missing, it is a warning, not a failure.
const DOC_FILE = 'MODULE.md'

const problemInArgus = validator(Argus, 'argus')
const problemInName = validator(Name, 'argus.name')
export interface Found {
  folder: string // folder name under modulesDir
  dir: string // absolute
  name: string // argus.name when valid, else the folder name
  version: string // package.json version, '' when absent
  description: string // package.json description: what the module does, '' when absent
  core: string // argus.core, the range of core versions; '' when the field is invalid
  updated: string | null // argus.updated
  author: { name?: string; email?: string } | null // package.json author, as npm writes it
  repository: string | null // package.json repository URL
  doc: string | null // MODULE.md, null when there is none
  needs: Needs
  moduleRanges: Record<string, string> // argus.needs.modules: name -> range, null prototype
  warnings: string[] // what is wrong but does not stop the module
  entry: string | null // absolute path of index.ts, else index.js, else null
  error: string | null // why this cannot be a module
  claimed: boolean // true when name is a valid argus.name, false when it is only the folder name
}

const ENTRY_FILES = ['index.ts', 'index.js']

type Obj = Record<string, unknown>

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory()
  } catch {
    return false
  }
}

// Reads every module folder's package.json. Runs no module code. Sorted by folder.
// A warning for the log: the values as fields, and a message that does not change.
export type Warn = (fields: Record<string, string>, message: string) => void

export async function findModules(modulesDir: string, warn: Warn): Promise<Found[]> {
  let entries: string[]
  try {
    entries = await fs.readdir(modulesDir)
  } catch (e) {
    const code = codeOf(e)
    if (code === 'ENOENT') {
      warn({ modulesDir }, 'the modules folder does not exist')
      return []
    }
    if (code === 'ENOTDIR') throw new StartError(`modulesDir ${modulesDir} is not a folder`)
    throw new StartError(`cannot read modulesDir ${modulesDir}: ${messageOf(e)}`)
  }
  const found: Found[] = []
  for (const folder of entries.toSorted()) {
    if (folder.startsWith('.') || folder === 'node_modules') continue
    const dir = path.join(modulesDir, folder)
    if (!(await isDirectory(dir))) continue
    const f = await readModule(folder, dir, warn)
    if (f !== null) found.push(f)
  }
  return found
}

// One folder read as findModules reads it, for argus install to judge a module before it is in the modules folder.
// Null when the folder is no module (no package.json, or no "argus" field); the reasons it skips one are not kept.
export function readModuleAt(dir: string): Promise<Found | null> {
  return readModule(path.basename(dir), dir, () => undefined)
}

async function readModule(folder: string, dir: string, warn: Warn): Promise<Found | null> {
  const found: Found = {
    folder,
    dir,
    name: folder,
    version: '',
    description: '',
    core: '',
    updated: null,
    author: null,
    repository: null,
    doc: null,
    needs: { modules: [], stores: [] },
    moduleRanges: emptyRanges(),
    warnings: [],
    entry: null,
    error: null,
    claimed: false,
  }

  let text: string
  try {
    text = await fs.readFile(path.join(dir, 'package.json'), 'utf8')
  } catch (e) {
    if (codeOf(e) === 'ENOENT') {
      warn({ folder }, 'skipping a folder under the modules folder: it has no package.json')
      return null
    }
    return { ...found, error: `cannot read package.json: ${messageOf(e)}` }
  }
  let pkg: unknown
  try {
    pkg = JSON.parse(text)
  } catch {
    return { ...found, error: 'package.json is not valid JSON' }
  }
  if (!isObject(pkg)) return { ...found, error: 'package.json must contain a JSON object' }
  if (typeof pkg.version === 'string') found.version = pkg.version
  if (typeof pkg.description === 'string') found.description = pkg.description.trim()
  if (pkg.argus === undefined) {
    warn({ folder }, 'skipping a folder under the modules folder: its package.json has no "argus" field')
    return null
  }

  for (const file of ENTRY_FILES) {
    const entry = path.join(dir, file)
    if (await isFile(entry)) {
      found.entry = entry
      break
    }
  }

  found.error = checkArgus(pkg.argus, found) ?? checkPackage(found)
  if (found.error === null && found.entry === null) found.error = 'no index.ts or index.js'
  readAuthor(pkg.author, found)
  readRepository(pkg.repository, found)
  try {
    found.doc = await fs.readFile(path.join(dir, DOC_FILE), 'utf8')
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') found.warnings.push(`cannot read ${DOC_FILE}: ${messageOf(e)}`)
    else found.warnings.push(`${DOC_FILE} is missing: write it with the argus-module-docs skill`)
  }
  return found
}

function emptyRanges(): Record<string, string> {
  // Object.create returns any; the null prototype keeps a module named "constructor" from finding Object's.
  // oxlint-disable-next-line typescript/no-unsafe-return
  return Object.create(null)
}

// The package.json fields every module needs: a semver version and a short description.
function checkPackage(found: Found): string | null {
  if (semver.valid(found.version) === null) return 'package.json "version" must be a semver version, such as 0.1.0'
  if (found.description === '') return 'package.json has no "description": say what the module does'
  if (found.description.length > MAX_DESCRIPTION) {
    return `package.json "description" is longer than ${MAX_DESCRIPTION} characters: keep it to a sentence; the long description goes in ${DOC_FILE}`
  }
  return null
}

// npm's author: "Name <email> (url)", or { name, email, url }. Optional; what does not parse is a warning.
function readAuthor(author: unknown, found: Found): void {
  if (author === undefined) return
  let name: unknown
  let email: unknown
  if (typeof author === 'string') {
    const match = /^([^<(]*?)\s*(?:<([^>]*)>)?\s*(?:\(([^)]*)\))?$/.exec(author.trim())
    name = match?.[1]
    email = match?.[2]
  } else if (isObject(author)) {
    name = author.name
    email = author.email
  } else {
    found.warnings.push('package.json "author" is neither a string nor an object')
    return
  }
  const result: { name?: string; email?: string } = {}
  if (typeof name === 'string' && name !== '') result.name = name
  if (typeof email === 'string' && email !== '') {
    if (/^[^\s@]+@[^\s@]+$/.test(email)) result.email = email
    else found.warnings.push(`package.json "author" email "${email}" is not an email address`)
  }
  found.author = result.name === undefined && result.email === undefined ? null : result
}

// npm's repository: a URL or shorthand string, or { type, url }. Optional; what does not parse is a warning.
function readRepository(repository: unknown, found: Found): void {
  if (repository === undefined) return
  const url = typeof repository === 'string' ? repository : isObject(repository) ? repository.url : undefined
  if (typeof url !== 'string' || url === '') {
    found.warnings.push('package.json "repository" has no URL')
    return
  }
  found.repository = url
}

// Fills name, core, updated and needs into found from the argus field; returns why the field is invalid, else null.
function checkArgus(argus: unknown, found: Found): string | null {
  // A valid name counts whatever else is wrong: the module is then listed by it and owns its prefix. A reserved one
  // does not: the folder is listed under its own name, and owns nothing.
  if (isObject(argus) && typeof argus.name === 'string' && problemInName(argus.name) === null) {
    if (RESERVED_NAMES.has(argus.name)) {
      return `argus.name "${argus.name}" is reserved (argus skill ${argus.name} means every module): choose another`
    }
    found.name = argus.name
    found.claimed = true
  }
  // The list the contract had before; the schema's own message would not say what to write instead.
  if (isObject(argus) && isObject(argus.needs) && Array.isArray(argus.needs.modules)) {
    return 'argus.needs.modules must name each module with the versions it works with, such as { "hello": "^0.2.0" }'
  }
  const problem = problemInArgus(argus)
  if (problem !== null) return problem
  // The check above is the proof: the field fits the schema, with its defaults filled in.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const checked = argus as Static<typeof Argus>
  if (semver.validRange(checked.core) === null) return `argus.core "${checked.core}" is not a version range`
  for (const [name, range] of Object.entries(checked.needs.modules)) {
    if (semver.validRange(range) === null) return `argus.needs.modules.${name} "${range}" is not a version range`
    found.moduleRanges[name] = range
  }
  if (checked.updated !== undefined) {
    const problemInDate = checkDate(checked.updated)
    if (problemInDate !== null) return problemInDate
    found.updated = checked.updated
  }
  found.core = checked.core
  found.needs = { modules: Object.keys(checked.needs.modules), stores: checked.needs.stores }
  return null
}

// A real date, and not a day ahead of today (a day of slack for the time zones).
function checkDate(date: string): string | null {
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return `argus.updated "${date}" is not a date`
  }
  if (parsed.getTime() > Date.now() + 24 * 60 * 60 * 1000) return `argus.updated "${date}" is in the future`
  return null
}
