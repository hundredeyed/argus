// What the next start would run: the modules folder and the config, resolved the way the server resolves them. No
// module code runs, so a module that would fail while starting shows here as one that starts.
import type { Config } from '../../src/config.ts'
import { findModules } from '../../src/manifest.ts'
import { resolveModules, resolveOptions } from '../../src/resolve.ts'
import type { ModuleRecord } from '../../src/resolve.ts'
import { paintErr } from './output.ts'

export interface Plan {
  records: ModuleRecord[]
  warnings: string[] // what the server would log as warnings about the modules folder and the config
}

export async function plan(config: Config): Promise<Plan> {
  const warnings: string[] = []
  const found = await findModules(config.modulesDir, (fields, message) => {
    const values = Object.entries(fields).map(([key, value]) => `${key} ${value}`)
    warnings.push(`${message} (${values.join(', ')})`)
  })
  const { records } = resolveModules(found, resolveOptions(config))
  const claimed = new Set(records.filter((r) => r.claimed).map((r) => r.name))
  for (const name of Object.keys(config.modules)) {
    if (!claimed.has(name))
      warnings.push(`the config has an entry for a module that is not in the modules folder (${name})`)
  }
  return { records, warnings }
}

// The resolver's verdict in the words of the next start.
export function nextStart(record: ModuleRecord): 'starts' | 'disabled' | 'fails' {
  if (record.state === 'disabled') return 'disabled'
  if (record.state === 'failed') return 'fails'
  return 'starts'
}

export function needsOf(record: { needs: { modules: string[]; stores: string[] } }): string {
  return [...record.needs.modules, ...record.needs.stores].join(', ')
}

// The name, and the folder when it is not the same.
export function nameOf(record: { name: string; folder: string }): string {
  return record.name === record.folder ? record.name : `${record.name} (folder ${record.folder})`
}

export function printWarnings(warnings: string[]): void {
  for (const warning of warnings) process.stderr.write(`${paintErr('yellow', 'argus: warning:')} ${warning}\n`)
}
