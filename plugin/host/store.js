/**
 * Shared storage helpers.
 *
 * Everything lives under `<DSH_HOME>/dsh-chiron/`. Writes are atomic
 * (temp file + rename) so a crash never leaves a half-written document.
 */

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'

export function homeDir() {
  const base = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(base, 'dsh-chiron')
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
  return dir
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

export async function writeJson(file, value) {
  await ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await fs.rename(tmp, file)
}

export function pathExists(file) {
  return existsSync(file)
}

export async function removeFile(file) {
  try {
    await fs.unlink(file)
    return true
  } catch {
    return false
  }
}

export const ids = {
  /** Short, collision-resistant, sortable enough for a local store. */
  next(prefix = '') {
    const time = Date.now().toString(36)
    const random = Math.random().toString(36).slice(2, 8)
    return `${prefix}${time}-${random}`
  },
}
