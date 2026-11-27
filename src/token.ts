import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { StartError, codeOf, messageOf } from './errors.ts'

const VALID_TOKEN = /^[0-9a-f]{64}$/

// The token in <stateDir>/token, made first when there is none: 32 random bytes as hex, in a file only its owner can
// read. A file that holds anything else, or that other users can read, is refused and left as it is; neither message
// quotes the content.
export function readOrCreateToken(stateDir: string): { token: string; file: string } {
  const file = path.join(stateDir, 'token')
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  } catch (err) {
    throw new StartError(`cannot create state folder ${stateDir}: ${messageOf(err)}`)
  }
  try {
    // 'wx' refuses a file that exists, so a token is never overwritten, also when two servers start at once.
    fs.writeFileSync(file, `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  } catch (err) {
    if (codeOf(err) !== 'EEXIST') throw new StartError(`cannot create token file ${file}: ${messageOf(err)}`)
  }

  let text: string
  let mode: number
  try {
    mode = fs.statSync(file).mode
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    throw new StartError(`cannot read token file ${file}: ${messageOf(err)}`)
  }
  const token = text.trim()
  if (!VALID_TOKEN.test(token)) {
    throw new StartError(`token file ${file} does not hold a valid token; delete it to have a new one made`)
  }
  if ((mode & 0o077) !== 0) {
    const octal = (mode & 0o7777).toString(8).padStart(4, '0')
    throw new StartError(`token file ${file} can be read by other users (mode ${octal}); run: chmod 600 ${file}`)
  }
  return { token, file }
}
