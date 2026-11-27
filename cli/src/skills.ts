// `argus skill [<module> | all]`, the instructions for AI agents, as Markdown.
// - alone: what Argus is, every endpoint in a line (from GET /core/skill and each module's), how to work with argus
//   (cli/src/skill.md), and the modules. Without a server it still gives the instructions and the modules on disk.
// - <module>: one module in full, from GET /core/skill/<module>.
// - all: the first, then every module in full.
// --json prints the server's answers as they are.
import fs from 'node:fs'
import path from 'node:path'

import { readConfig } from '../../src/config.ts'
import type { Config } from '../../src/config.ts'
import type { ModuleSkillAnswer, SkillIndexAnswer } from '../../src/schemas.ts'
import pkg from '../package.json' with { type: 'json' }
import { connect, fetchModuleSkill, fetchSkillIndex } from './client.ts'
import { liveDaemon } from './daemon.ts'
import { CliError, print, printJson } from './output.ts'
import { nextStart, plan } from './plan.ts'

type Endpoint = ModuleSkillAnswer['endpoints'][number]

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// A JSON schema as a short type: { id: integer, text: string (1..10000) }, string[], 'a' | 'b'.
export function typeText(schema: unknown): string {
  if (!isObject(schema)) return 'unknown'
  const variants = schema.anyOf ?? schema.oneOf
  if (Array.isArray(variants)) return variants.map(typeText).join(' | ')
  if ('const' in schema) return JSON.stringify(schema.const)
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(' | ')
  const { type } = schema
  if (Array.isArray(type)) {
    const types: unknown[] = type
    return types.map((t) => typeText({ ...schema, type: t })).join(' | ')
  }
  if (type === 'object' || isObject(schema.properties)) {
    const properties = isObject(schema.properties) ? Object.entries(schema.properties) : []
    if (properties.length === 0) return 'object'
    const required = new Set(Array.isArray(schema.required) ? schema.required : [])
    const fields = properties.map(([key, value]) => `${key}${required.has(key) ? '' : '?'}: ${typeText(value)}`)
    return `{ ${fields.join(', ')} }`
  }
  if (type === 'array') {
    const item = typeText(schema.items)
    return item.includes(' ') && !item.startsWith('{') ? `(${item})[]` : `${item}[]`
  }
  if (type === 'string' || type === 'integer' || type === 'number') return `${type}${bounds(schema)}`
  return typeof type === 'string' ? type : 'unknown'
}

// The limits of a string or a number, as `(1..100)`.
function bounds(schema: Record<string, unknown>): string {
  const low = schema.minLength ?? schema.minimum
  const high = schema.maxLength ?? schema.maximum
  const parts: string[] = []
  if (typeof low === 'number' || typeof high === 'number') {
    parts.push(`${typeof low === 'number' ? String(low) : ''}..${typeof high === 'number' ? String(high) : ''}`)
  }
  if (typeof schema.pattern === 'string') parts.push(`/${schema.pattern}/`)
  if (typeof schema.format === 'string') parts.push(schema.format)
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`
}

function endpointText(endpoint: Endpoint, origin: string): string[] {
  const lines = [
    `### ${endpoint.method} ${endpoint.url}${endpoint.websocket ? ' (WebSocket)' : ''}`,
    '',
    endpoint.description,
    '',
  ]
  const { schema } = endpoint
  const takes: [string, string][] = [
    ['path parameters', 'params'],
    ['query', 'querystring'],
    ['headers', 'headers'],
    ['body (JSON)', 'body'],
  ]
  for (const [label, key] of takes) {
    if (schema[key] === undefined) continue
    lines.push(`- ${label}: \`${typeText(schema[key])}\``)
    lines.push(...exampleOf(schema[key]))
  }
  const { response } = schema
  if (isObject(response)) {
    for (const [code, answer] of Object.entries(response)) {
      lines.push(`- answers ${code}: \`${typeText(answer)}\``)
      lines.push(...exampleOf(answer))
    }
  }
  if (endpoint.websocket) {
    lines.push(
      `- connect to \`${origin.replace(/^http/, 'ws')}${endpoint.url}\`; a client that cannot set headers sends the token as the subprotocol \`argus-token.<token>\`, with one more protocol beside it`,
    )
  }
  if (lines.at(-1) !== '') lines.push('')
  return lines
}

// The first of a schema's `examples`, undefined when it has none.
function firstExample(schema: unknown): unknown {
  if (!isObject(schema) || !Array.isArray(schema.examples)) return undefined
  const examples: unknown[] = schema.examples
  return examples[0]
}

// The first of a schema's `examples`, as a line under it.
function exampleOf(schema: unknown): string[] {
  const first = firstExample(schema)
  return first === undefined ? [] : [`  - example: \`${JSON.stringify(first)}\``]
}

// The settings schema as a list: each key with its type, default, description and an example.
function settingsText(skill: ModuleSkillAnswer): string[] {
  const { settings } = skill
  if (settings === undefined) {
    return ['The module exports no settings schema: it takes none, or checks them itself.', '']
  }
  const lines = [
    `Set under \`modules.${skill.name}.settings\` in the config. The core checks them against this schema before the module starts, and fills in the defaults.`,
    '',
  ]
  const properties = isObject(settings.properties) ? Object.entries(settings.properties) : []
  const required = new Set(Array.isArray(settings.required) ? settings.required : [])
  if (properties.length === 0) lines.push(`- \`${typeText(settings)}\``)
  for (const [key, value] of properties) {
    const field = isObject(value) ? value : {}
    const parts = [`- \`${key}\`: \`${typeText(value)}\``]
    if ('default' in field) parts.push(`, default \`${JSON.stringify(field.default)}\``)
    else if (required.has(key)) parts.push(', required')
    if (typeof field.description === 'string') parts.push(`. ${field.description}`)
    const first = firstExample(field)
    if (first !== undefined) parts.push(` Example: \`${JSON.stringify(first)}\`.`)
    lines.push(parts.join(''))
  }
  lines.push('')
  return lines
}

// MODULE.md as a part of this page: its headings one level under the page's title.
function docText(doc: string | undefined): string[] {
  if (doc === undefined) return ['_This module has no MODULE.md: write it with the argus-module-docs skill._', '']
  if (doc.trim() === '') return ['_MODULE.md is empty: write it with the argus-module-docs skill._', '']
  const hasTitle = /^# /m.test(doc)
  const text = hasTitle ? doc.replaceAll(/^(#+) /gm, '#$1 ') : doc
  return [text.trim(), '']
}

function moduleMarkdown(skill: ModuleSkillAnswer, origin: string): string {
  const needs =
    [
      ...skill.needs.modules.map((m) => `module ${m} ${skill.moduleVersions[m] ?? ''}`.trimEnd()),
      ...skill.needs.stores,
    ].join(', ') || 'nothing'
  const author = skill.author
  const lines = [
    `# ${skill.name} ${skill.version}`,
    '',
    skill.description,
    '',
    `- state: ${skill.state}${skill.error === undefined ? '' : ` (${skill.error})`}`,
    ...(skill.updated === undefined ? [] : [`- updated: ${skill.updated}`]),
    ...(author === undefined
      ? []
      : [
          `- author: ${[author.name, author.email === undefined ? undefined : `<${author.email}>`].filter(Boolean).join(' ')}`,
        ]),
    ...(skill.repository === undefined ? [] : [`- repository: ${skill.repository}`]),
    `- works with argus: ${skill.argusCore} (this core is ${skill.core})`,
    `- needs: ${needs}`,
    `- served at: ${origin}/api/${skill.name}/`,
    '- every request needs the token: `Authorization: Bearer $(argus token)`',
    '- errors come as `{ statusCode, code, error, message }`; 503 with code ARGUS_MODULE_FAILED or ARGUS_MODULE_DISABLED means the module is not running',
    ...skill.warnings.map((w) => `- warning: ${w}`),
    '',
    ...docText(skill.doc),
    '## Settings',
    '',
    ...settingsText(skill),
    '## Endpoints',
    '',
  ]
  if (!skill.endpointsKnown) {
    lines.push(
      skill.state === 'disabled'
        ? 'Not known: the module is disabled, so its code never ran. Enable it (argus enable), restart, and ask again.'
        : 'Not known: the module failed before its code ran. See the state above.',
      '',
    )
  } else if (skill.endpoints.length === 0) {
    lines.push('None: the module offers no HTTP endpoints, only its API to other modules.', '')
  } else {
    for (const endpoint of skill.endpoints) lines.push(...endpointText(endpoint, origin))
  }
  return lines.join('\n').trimEnd()
}

// The instructions for agents, cli/src/skill.md, in its two parts: what Argus is (before the endpoints), and how to
// work with argus (after them). They ship beside the code, so they match the argus that prints them.
function instructions(): { before: string; after: string } {
  const text = fs
    .readFileSync(path.join(import.meta.dirname, 'skill.md'), 'utf8')
    .replaceAll('{{version}}', pkg.version)
  const [before = '', after = ''] = text.split('<!-- endpoints -->')
  return { before: before.trim(), after: after.trim() }
}

// What the overview knows: the server's answers when one answers, else why not and the modules on disk.
type Overview =
  | { live: true; origin: string; index: SkillIndexAnswer; modules: ModuleSkillAnswer[] }
  | { live: false; reason: string; modules: { name: string; version: string; state: string; description: string }[] }

async function overview(config: Config): Promise<Overview> {
  try {
    const { server, token, tokenFile } = connect(config, liveDaemon(config.stateDir)?.port ?? null)
    const index = await fetchSkillIndex(server, token, tokenFile)
    const modules: ModuleSkillAnswer[] = []
    // Every module's endpoints go in the overview; all of each module, with `all`.
    for (const m of index.modules) {
      // oxlint-disable-next-line no-await-in-loop -- one module after another, in the order of the index
      modules.push(await fetchModuleSkill(server, token, tokenFile, m.name))
    }
    return { live: true, origin: server.origin, index, modules }
  } catch (err) {
    if (!(err instanceof CliError)) throw err
    const { records } = await plan(config)
    return {
      live: false,
      reason: err.message,
      modules: records
        .filter((r) => r.claimed)
        .map((r) => ({
          name: r.name,
          version: r.version,
          state: `${nextStart(r)} on the next start`,
          description: r.description,
        })),
    }
  }
}

function overviewMarkdown(view: Overview): string {
  const { before, after } = instructions()
  const lines = [`# Argus: how to work with it (argus ${pkg.version})`, '']
  if (view.live) {
    lines.push(
      `The Argus server ${view.index.version} answers at ${view.origin}. Send every request with \`Authorization: Bearer $(argus token)\`, except \`GET /healthz\`.`,
    )
  } else {
    lines.push(
      `The server of this config could not be asked (${view.reason}). Start it with \`argus start\` to learn its endpoints.`,
    )
  }
  lines.push('', before, '', '## Endpoints', '')
  if (!view.live) {
    lines.push(
      'Not known: the endpoints are the routes the core and its modules add when the server starts. Start it (`argus start`) and run `argus skill` again.',
      '',
    )
  } else {
    lines.push('### The core', '')
    for (const e of view.index.endpoints) lines.push(`- \`${e.method} ${e.url}\`: ${e.description}`)
    for (const m of view.modules) {
      lines.push('', `### ${m.name} ${m.version} (${m.state}): ${m.description}`, '')
      if (!m.endpointsKnown)
        lines.push(
          `- not known: ${m.state === 'disabled' ? 'the module is disabled' : `it failed before its code ran (${m.error ?? 'see argus status'})`}`,
        )
      else if (m.endpoints.length === 0) lines.push('- none: it offers only its API to other modules')
      for (const e of m.endpoints) {
        lines.push(`- \`${e.method} ${e.url}\`${e.websocket ? ' (WebSocket)' : ''}: ${e.description}`)
      }
    }
    lines.push('', 'What each endpoint takes and answers, with examples: `argus skill <module>`.', '')
  }
  lines.push(after, '', '## Modules', '')
  if (view.modules.length === 0) lines.push('None.')
  for (const m of view.modules) lines.push(`- **${m.name}** ${m.version}, ${m.state}: ${m.description}`)
  lines.push(
    '',
    'One module in full (its MODULE.md, settings, endpoints with schemas and examples): `argus skill <module>`. Everything at once: `argus skill all`.',
  )
  return lines.join('\n')
}

export async function skillCommand(
  name: string | undefined,
  opts: { configPath: string | undefined; json: boolean },
): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  if (name === undefined || name === 'all') {
    const full = name === 'all'
    const view = await overview(config)
    if (opts.json) {
      printJson(
        view.live
          ? { server: view.origin, index: view.index, ...(full && { modules: view.modules }) }
          : { server: null, reason: view.reason, modules: view.modules },
      )
      return
    }
    const parts = [overviewMarkdown(view)]
    if (full && view.live) for (const m of view.modules) parts.push(moduleMarkdown(m, view.origin))
    print(parts.join('\n\n---\n\n'))
    return
  }
  const { server, token, tokenFile } = connect(config, liveDaemon(config.stateDir)?.port ?? null)
  const skill = await fetchModuleSkill(server, token, tokenFile, name)
  if (opts.json) printJson(skill)
  else print(moduleMarkdown(skill, server.origin))
}
