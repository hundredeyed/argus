// What the commands print, and how they fail. Colour comes from Node's styleText, which leaves the text plain when the
// stream is not a terminal or NO_COLOR is set (FORCE_COLOR forces it): piped output and agents get the words only.
import os from 'node:os'
import path from 'node:path'
import { styleText } from 'node:util'

// A refusal by a command: printed as one line, `argus: <message>`, with exit code 1.
export class CliError extends Error {}

type Format = Parameters<typeof styleText>[0]

export const paint = (format: Format, text: string): string => styleText(format, text)
export const paintErr = (format: Format, text: string): string => styleText(format, text, { stream: process.stderr })

// A reader that stops early (`argus logs | head`) closes the pipe: that ends the command quietly, as it does for other
// command-line tools, instead of with a stack.
process.stdout.on('error', (err) => {
  if ('code' in err && err.code === 'EPIPE') process.exit(0)
  throw err
})

export function print(text = ''): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
}

export function printJson(value: unknown): void {
  print(JSON.stringify(value, null, 2))
}

// One `label  value` line of a command's heading.
export function field(label: string, value: string): string {
  return `${paint('dim', label.padEnd(8))} ${value}`
}

// A path for people to read: the home folder as ~. Messages and JSON keep the full path.
export function tilde(file: string): string {
  const home = os.homedir()
  return file === home || file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file
}

// How a module's state reads: an icon and a colour.
const LOOKS = new Map<string, { icon: string; format: Format }>([
  ['running', { icon: '●', format: 'green' }],
  ['starts', { icon: '●', format: 'green' }],
  ['failed', { icon: '✗', format: 'red' }],
  ['fails', { icon: '✗', format: 'red' }],
  ['disabled', { icon: '○', format: 'gray' }],
  ['pending', { icon: '◌', format: 'yellow' }],
])

export function looks(state: string): { icon: string; format: Format } {
  return LOOKS.get(state) ?? { icon: '?', format: 'reset' }
}

export interface Cell {
  text: string
  format?: Format
}

// Columns padded to the widest cell, two spaces apart, the header dim. A cell is styled after it is padded, so colour
// codes take no width; the last cell with text is not padded, so no line ends in spaces. One line per row, header first.
export function table(header: string[], rows: Cell[][]): string[] {
  const all: Cell[][] = [header.map((text) => ({ text, format: 'dim' })), ...rows]
  const widths = header.map((_, i) => Math.max(...all.map((row) => row[i]?.text.length ?? 0)))
  return all.map((row) => {
    const end = row.findLastIndex((cell) => cell.text !== '')
    return row
      .slice(0, end + 1)
      .map((cell, i) => {
        const text = i === end ? cell.text : cell.text.padEnd(widths[i] ?? 0)
        return cell.format === undefined ? text : paint(cell.format, text)
      })
      .join('  ')
  })
}

/**
 * A module's description cut to its first clause: the part before `: ` (`Workspaces from hvm`), and when that is still
 * long, the part before its first `, ` or ` (`; without a full stop.
 */
function shortDescription(description: string): string {
  const head = (description.split(': ')[0] ?? description).trim().replace(/\.$/, '')
  if (head.length <= 48) return head
  const cut = Math.min(...[', ', ' ('].map((mark) => head.indexOf(mark)).filter((at) => at >= 12))
  return Number.isFinite(cut) ? head.slice(0, cut) : head
}

// A description that takes no more than `room` columns, cut with an ellipsis.
const fit = (text: string, room: number): string => (text.length <= room ? text : `${text.slice(0, room - 1)}…`)

// The narrowest a description is shown in; a terminal with less room left shows none.
const MIN_DESCRIPTION = 12

// A module table: an icon, the name, the version, the state, the needs, where it was installed from (a column only
// when some module was installed with argus install), `↻ restart` for a module the running server does not run as the
// config says (a column only when one needs it), and the module's description cut to its first clause, last, and in a
// terminal cut to the line's width so that no row wraps; a failed module's reason on a line under it. Disabled modules
// come last.
export function moduleTable(
  stateHeader: string,
  modules: {
    name: string
    version: string
    state: string
    needs: string
    error: string | undefined
    restart?: boolean
    source?: string | undefined
    description?: string | undefined
  }[],
  width: number | undefined = process.stdout.isTTY ? process.stdout.columns : undefined,
): string {
  // The disabled ones last, each part in the order given (by name).
  const ordered = [...modules.filter((m) => m.state !== 'disabled'), ...modules.filter((m) => m.state === 'disabled')]
  return tableOf(stateHeader, ordered, width)
}

function tableOf(stateHeader: string, modules: Parameters<typeof moduleTable>[1], width: number | undefined): string {
  const sources = modules.some((m) => m.source !== undefined)
  const restarts = modules.some((m) => m.restart === true)
  const rows = modules.map((m): Cell[] => {
    const { icon, format } = looks(m.state)
    return [
      { text: icon, format },
      { text: m.name, format: 'bold' },
      { text: m.version },
      { text: m.state, format },
      { text: m.needs, format: 'dim' },
      ...(sources ? [{ text: m.source ?? '', format: 'dim' } satisfies Cell] : []),
      ...(restarts
        ? [m.restart === true ? ({ text: '↻ restart', format: ['yellow', 'bold'] } satisfies Cell) : { text: '' }]
        : []),
    ]
  })
  const header = [
    '',
    'MODULE',
    'VERSION',
    stateHeader,
    'NEEDS',
    ...(sources ? ['SOURCE'] : []),
    ...(restarts ? [''] : []),
  ]
  // The room the columns before the description leave on a line: each as wide as its widest cell, two spaces apart.
  const used = header.reduce(
    (sum, title, i) => sum + Math.max(title.length, ...rows.map((row) => row[i]?.text.length ?? 0)) + 2,
    0,
  )
  const room = width === undefined ? Infinity : width - used
  if (modules.some((m) => m.description !== undefined) && room >= MIN_DESCRIPTION) {
    header.push('DESCRIPTION')
    for (const [i, row] of rows.entries()) {
      const description = modules[i]?.description
      row.push({ text: description === undefined ? '' : fit(shortDescription(description), room), format: 'dim' })
    }
  }
  const [head = '', ...lines] = table(header, rows)
  const out = [head]
  for (const [i, line] of lines.entries()) {
    out.push(line)
    const error = modules[i]?.error
    if (error !== undefined) out.push(`   ${paint('red', `└ ${error}`)}`)
  }
  return out.join('\n')
}
