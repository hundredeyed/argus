// Files and their git changes, on this machine or any machine herdr-core reaches (`on`): a folder's entries, a file,
// what git sees changed under a folder, and one change's diff. Nothing runs here: every listing, git command and read
// goes through the terminals module (machine.exec, file.read), so a remote agent's folder looks like a local one.
import { STATUS_CODES } from 'node:http'

import { Type, type Static } from '@fastify/type-provider-typebox'
import type { ArgusModule } from 'argus'

// The largest diff answered, in characters; the rest is cut and `truncated` says so.
const MAX_DIFF = 400_000
// Lines of a file answered at most.
const MAX_LINES = 5000
// The largest picture answered, in bytes.
const MAX_IMAGE = 8_000_000
// Seconds a git command or a listing may take on its machine.
const EXEC_TIMEOUT = 20

/** What this module gives other modules: the same as its routes. */
export interface FilesApi {
  list(path: string, on?: string): Promise<Listing>
  status(path: string, on?: string): Promise<Status>
}

declare module 'argus' {
  interface ArgusModules {
    files: FilesApi
  }
}

export interface Listing {
  path: string
  entries: { name: string; type: 'dir' | 'file' }[]
}

export interface Change {
  path: string // absolute, on the machine
  status: string // M modified, A added, D deleted, R renamed, C copied, U conflict, ? untracked
  from?: string // a renamed file's old path
  added?: number
  removed?: number
}

export interface Status {
  path: string
  root: string | null // the repository's top folder; null outside git
  branch: string | null
  changes: Change[]
}

/** An answer in Fastify's shape. */
class FilesError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// herdr-core's error kinds, as the terminals module rejects with them, become statuses.
function failure(err: unknown): FilesError {
  if (err instanceof FilesError) return err
  if (isObject(err) && typeof err.kind === 'string' && typeof err.message === 'string') {
    const status =
      err.kind === 'not_found' || err.kind === 'machine_unknown'
        ? 404
        : err.kind === 'invalid_params' || err.kind === 'not_text'
          ? 400
          : err.kind === 'unavailable'
            ? 503
            : 502
    return new FilesError(status, `FILES_${err.kind.toUpperCase()}`, err.message)
  }
  throw err
}

// MARK: Parsing (exported for the tests)

/** `ls -1Ap`: one name a line, folders ending in `/`. The `.git` folder is left out. */
export function parseListing(output: string): Listing['entries'] {
  return output
    .split('\n')
    .filter((line) => line !== '' && line !== '.git/')
    .map((line) =>
      line.endsWith('/') ? { name: line.slice(0, -1), type: 'dir' as const } : { name: line, type: 'file' as const },
    )
    .toSorted((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
}

/** `git status --porcelain=v1 -z`: `XY path`, and for a rename or copy the old path in the next field. */
export function parseStatus(output: string): { path: string; status: string; from?: string }[] {
  const fields = output.split('\0')
  const changes: { path: string; status: string; from?: string }[] = []
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i] ?? ''
    if (field.length < 4) continue
    const x = field[0] ?? ' '
    const y = field[1] ?? ' '
    const path = field.slice(3)
    const code = `${x}${y}`
    let status: string
    if (code === '??') status = '?'
    else if (code === '!!') continue
    else if (x === 'U' || y === 'U' || code === 'AA' || code === 'DD') status = 'U'
    else {
      const letter = y === ' ' ? x : y
      status = letter === 'T' ? 'M' : letter
    }
    if (x === 'R' || x === 'C') {
      i += 1
      changes.push({ path, status: x, from: fields[i] ?? '' })
    } else {
      changes.push({ path, status })
    }
  }
  return changes
}

/** `git diff --numstat -z`: `added<TAB>removed<TAB>path`, or for a rename an empty path then old and new. */
export function parseNumstat(output: string): Map<string, { added?: number; removed?: number }> {
  const counts = new Map<string, { added?: number; removed?: number }>()
  const fields = output.split('\0')
  for (let i = 0; i < fields.length; i += 1) {
    const [added = '', removed = '', path = ''] = (fields[i] ?? '').split('\t')
    if (added === '' && removed === '') continue
    let file = path
    if (file === '') {
      // A rename: the old path, then the new one.
      i += 2
      file = fields[i] ?? ''
    }
    counts.set(file, {
      ...(added !== '-' && { added: Number(added) }),
      ...(removed !== '-' && { removed: Number(removed) }),
    })
  }
  return counts
}

// MARK: Schemas

const Path = Type.String({
  minLength: 1,
  maxLength: 4096,
  pattern: '^/',
  description: 'An absolute path on the machine.',
})
const On = Type.Optional(
  Type.String({ minLength: 1, maxLength: 200, description: 'A machine of machine.list; this one without it.' }),
)
const Refusal = Type.Object({
  statusCode: Type.Integer(),
  code: Type.String(),
  error: Type.String(),
  message: Type.String(),
})
const errors = { '4xx': Refusal, '5xx': Refusal }

const ChangeSchema = Type.Object({
  path: Type.String(),
  status: Type.String({ description: 'M modified, A added, D deleted, R renamed, C copied, U conflict, ? untracked.' }),
  from: Type.Optional(Type.String()),
  added: Type.Optional(Type.Integer()),
  removed: Type.Optional(Type.Integer()),
})

// A picture's type, by how its bytes begin (a name's ending proves nothing).
function imageType(bytes: Buffer): string | undefined {
  const starts = (...values: number[]) => values.every((value, at) => bytes[at] === value)
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif'
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'image/webp'
  return undefined
}

// machine.exec gives what a command wrote as base64.
const text = (value: unknown): string =>
  typeof value === 'string' ? Buffer.from(value, 'base64').toString('utf8') : ''

// The answer, in Fastify's shape, for a FilesError or herdr-core's error: the status is set on the reply.
function refuse(reply: { code(status: number): unknown }, err: unknown): Static<typeof Refusal> {
  const known = failure(err)
  reply.code(known.statusCode)
  return {
    statusCode: known.statusCode,
    code: known.code,
    error: STATUS_CODES[known.statusCode] ?? 'Error',
    message: known.message,
  }
}

const files: ArgusModule<FilesApi> = async (app) => {
  const { terminals } = app.modules

  // A command on the machine; its exit code and what it wrote, as text.
  const exec = async (argv: string[], on: string | undefined) => {
    const answer = await terminals
      .call('machine.exec', { argv, timeout: EXEC_TIMEOUT, ...(on !== undefined && { on }) })
      .catch((err: unknown) => {
        throw failure(err)
      })
    if (!isObject(answer)) throw new FilesError(502, 'FILES_PROTOCOL', 'machine.exec gave no answer')
    return {
      code: typeof answer.code === 'number' ? answer.code : -1,
      stdout: text(answer.stdout),
      stderr: text(answer.stderr),
      truncated: answer.truncated === true,
    }
  }

  const list = async (path: string, on?: string): Promise<Listing> => {
    const ran = await exec(['ls', '-1Ap', '--', path], on)
    if (ran.code !== 0) throw new FilesError(404, 'FILES_NOT_FOUND', ran.stderr.trim() || `cannot list ${path}`)
    return { path, entries: parseListing(ran.stdout) }
  }

  const status = async (path: string, on?: string): Promise<Status> => {
    const git = (...args: string[]) => exec(['git', '-C', path, '-c', 'core.quotepath=off', ...args], on)
    const top = await git('rev-parse', '--show-toplevel')
    if (top.code !== 0) return { path, root: null, branch: null, changes: [] }
    const root = top.stdout.trim()
    const [branch, porcelain, numstat] = await Promise.all([
      git('rev-parse', '--abbrev-ref', 'HEAD'),
      git('-c', 'status.relativePaths=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'),
      git('diff', 'HEAD', '--numstat', '-z', '--', '.'),
    ])
    const counts =
      numstat.code === 0 ? parseNumstat(numstat.stdout) : new Map<string, { added?: number; removed?: number }>()
    const absolute = (file: string) => `${root}/${file}`
    return {
      path,
      root,
      branch: branch.code === 0 ? branch.stdout.trim() : null,
      changes: parseStatus(porcelain.stdout).map((change) => ({
        path: absolute(change.path),
        status: change.status,
        ...(change.from !== undefined && { from: absolute(change.from) }),
        ...counts.get(change.path),
      })),
    }
  }

  app.post(
    '/files.list',
    {
      schema: {
        description:
          "A folder's entries, folders first then files, each by name (dot files included, .git left out), on this machine or on one herdr-core reaches (on).",
        body: Type.Object(
          { path: Path, on: On },
          { additionalProperties: false, examples: [{ path: '/home/me/app' }] },
        ),
        response: {
          200: Type.Object(
            {
              path: Type.String(),
              entries: Type.Array(
                Type.Object({ name: Type.String(), type: Type.String({ description: 'dir or file' }) }),
              ),
            },
            {
              examples: [
                {
                  path: '/home/me/app',
                  entries: [
                    { name: 'src', type: 'dir' },
                    { name: 'package.json', type: 'file' },
                  ],
                },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      try {
        return await list(request.body.path, request.body.on)
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/files.status',
    {
      schema: {
        description:
          "What git sees changed under a folder (its working tree against HEAD): each changed file's absolute path, its status letter, and the lines added and removed. Outside a repository, root is null and there are no changes.",
        body: Type.Object(
          { path: Path, on: On },
          { additionalProperties: false, examples: [{ path: '/home/me/app' }] },
        ),
        response: {
          200: Type.Object(
            {
              path: Type.String(),
              root: Type.Union([Type.String(), Type.Null()]),
              branch: Type.Union([Type.String(), Type.Null()]),
              changes: Type.Array(ChangeSchema),
            },
            {
              examples: [
                {
                  path: '/home/me/app',
                  root: '/home/me/app',
                  branch: 'main',
                  changes: [
                    { path: '/home/me/app/src/auth.ts', status: 'M', added: 12, removed: 3 },
                    { path: '/home/me/app/notes.md', status: '?' },
                  ],
                },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      try {
        return await status(request.body.path, request.body.on)
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/files.diff',
    {
      schema: {
        description:
          "One file's change as a unified diff against HEAD; an untracked file as all added. Empty when the file is unchanged. At most 400 000 characters (truncated says when it was cut).",
        body: Type.Object(
          { path: Path, on: On },
          { additionalProperties: false, examples: [{ path: '/home/me/app/src/auth.ts' }] },
        ),
        response: {
          200: Type.Object(
            { path: Type.String(), diff: Type.String(), truncated: Type.Boolean() },
            {
              examples: [
                {
                  path: '/home/me/app/src/auth.ts',
                  diff: 'diff --git a/src/auth.ts b/src/auth.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n',
                  truncated: false,
                },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      const { path, on } = request.body
      const folder = path.slice(0, path.lastIndexOf('/')) || '/'
      try {
        const git = (...args: string[]) =>
          exec(['git', '-C', folder, '-c', 'core.quotepath=off', '--no-pager', ...args], on)
        let ran = await git('diff', 'HEAD', '--no-color', '--', path)
        // Untracked: the whole file as added (git diff --no-index exits 1 when the files differ).
        if (ran.stdout === '') {
          const tracked = await git('ls-files', '--error-unmatch', '--', path)
          if (tracked.code !== 0) ran = await git('diff', '--no-index', '--no-color', '--', '/dev/null', path)
        }
        const diff = ran.stdout
        return { path, diff: diff.slice(0, MAX_DIFF), truncated: ran.truncated || diff.length > MAX_DIFF }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/files.image',
    {
      schema: {
        description: `A picture file (png, jpeg, gif or webp, told by its bytes, ${String(MAX_IMAGE / 1_000_000)} MB at most): its type and its bytes in base64. For a client to show a picture an agent made or names in its answer, wherever the agent's machine is.`,
        body: Type.Object(
          { path: Path, on: On },
          { additionalProperties: false, examples: [{ path: '/home/me/app/screenshot.png' }] },
        ),
        response: {
          200: Type.Object(
            {
              path: Type.String(),
              mimeType: Type.String(),
              bytes: Type.Integer(),
              data: Type.String({ description: 'The bytes, in base64.' }),
            },
            {
              examples: [
                {
                  path: '/home/me/app/screenshot.png',
                  mimeType: 'image/png',
                  bytes: 70,
                  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
                },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      const { path, on } = request.body
      try {
        // Its size first, so a large file is refused without being read.
        const sized = await exec(['wc', '-c', '--', path], on)
        const size = Number.parseInt(sized.stdout.trim(), 10)
        if (sized.code !== 0 || Number.isNaN(size))
          throw new FilesError(404, 'FILES_NOT_FOUND', sized.stderr.trim() || `cannot read ${path}`)
        if (size > MAX_IMAGE)
          throw new FilesError(
            413,
            'FILES_TOO_LARGE',
            `${path} is ${String(size)} bytes, more than ${String(MAX_IMAGE)}`,
          )
        const answer = await terminals
          .call('machine.exec', { argv: ['cat', '--', path], timeout: EXEC_TIMEOUT, ...(on !== undefined && { on }) })
          .catch((err: unknown) => {
            throw failure(err)
          })
        if (!isObject(answer) || typeof answer.stdout !== 'string' || answer.code !== 0 || answer.truncated === true)
          throw new FilesError(502, 'FILES_PROTOCOL', `cannot read ${path}`)
        const bytes = Buffer.from(answer.stdout, 'base64')
        const mimeType = imageType(bytes)
        if (mimeType === undefined) throw new FilesError(415, 'FILES_NOT_AN_IMAGE', `${path} is not a picture`)
        return { path, mimeType, bytes: bytes.length, data: answer.stdout }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/files.read',
    {
      schema: {
        description: `A text file's lines, the first ${String(MAX_LINES)} at most (truncated says when there are more), from herdr-core's file.read.`,
        body: Type.Object(
          { path: Path, on: On },
          { additionalProperties: false, examples: [{ path: '/home/me/app/package.json' }] },
        ),
        response: {
          200: Type.Object(
            {
              path: Type.String(),
              text: Type.String(),
              lines: Type.Integer(),
              truncated: Type.Boolean(),
            },
            {
              examples: [
                { path: '/home/me/app/package.json', text: '{\n  "name": "app"\n}\n', lines: 3, truncated: false },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      const { path, on } = request.body
      try {
        const answer = await terminals
          .call('file.read', { path, limit: MAX_LINES, ...(on !== undefined && { on }) })
          .catch((err: unknown) => {
            throw failure(err)
          })
        if (!isObject(answer) || typeof answer.text !== 'string')
          throw new FilesError(502, 'FILES_PROTOCOL', 'file.read gave no text')
        const lines = typeof answer.lines === 'number' ? answer.lines : 0
        return { path, text: answer.text, lines, truncated: lines > MAX_LINES }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  return { list, status }
}

export default files
