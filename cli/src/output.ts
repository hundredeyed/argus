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

// A module table: an icon, the name, the version, the state, the needs, where it was installed from (a column only
// when some module was installed with argus install), and `↻ restart` for a module the running server does not run as
// the config says; a failed module's reason on a line under it.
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
  }[],
): string {
  const sources = modules.some((m) => m.source !== undefined)
  const rows = modules.map((m): Cell[] => {
    const { icon, format } = looks(m.state)
    return [
      { text: icon, format },
      { text: m.name, format: 'bold' },
      { text: m.version },
      { text: m.state, format },
      { text: m.needs, format: 'dim' },
      ...(sources ? [{ text: m.source ?? '', format: 'dim' } satisfies Cell] : []),
      m.restart === true ? { text: '↻ restart', format: ['yellow', 'bold'] } : { text: '' },
    ]
  })
  const header = ['', 'MODULE', 'VERSION', stateHeader, 'NEEDS', ...(sources ? ['SOURCE'] : []), '']
  const [head = '', ...lines] = table(header, rows)
  const out = [head]
  for (const [i, line] of lines.entries()) {
    out.push(line)
    const error = modules[i]?.error
    if (error !== undefined) out.push(`   ${paint('red', `└ ${error}`)}`)
  }
  return out.join('\n')
}
