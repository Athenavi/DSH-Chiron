import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const base = path.dirname(require.resolve('@deepseek-ai/dsh/package.json', { paths: [process.env.DSH_INSTALL_DIR] }))
const packagesDir = path.join(base, '..')
const needle = process.argv[2] ?? 'settings.section'
const results = []

for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const dir = path.join(packagesDir, entry.name)
  walk(dir, entry.name)
}

function walk(dir, name) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      walk(p, name)
      continue
    }
    if (!/\.(ts|tsx|js|mjs)$/.test(entry.name)) continue
    let text
    try {
      text = fs.readFileSync(p, 'utf8')
    } catch {
      continue
    }
    const count = text.split(needle).length - 1
    if (count > 0) results.push({ name, file: p.replace(packagesDir, ''), count })
  }
}

results.sort((a, b) => b.count - a.count)
for (const row of results.slice(0, 25)) console.log(`${String(row.count).padStart(3)}  ${row.file}`)
console.log(`\n${results.length} file(s) mention "${needle}"`)
