import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = process.argv[2]
const needles = process.argv.slice(3)

let dir
try {
  dir = path.dirname(require.resolve(`${pkg}/package.json`, { paths: [process.env.DSH_INSTALL_DIR] }))
} catch {
  console.log(`cannot resolve ${pkg}`)
  process.exit(1)
}
console.log('pkg dir:', dir)

const files = []
const walk = (d) => {
  for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      walk(p)
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
      files.push(p)
    }
  }
}
walk(dir)

for (const needle of needles) {
  let hits = 0
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    let from = 0
    for (;;) {
      const at = text.indexOf(needle, from)
      if (at < 0 || hits >= 6) break
      console.log(`\n=== ${file.replace(dir, '')} @${at} :: ${needle}`)
      console.log(text.slice(Math.max(0, at - 300), at + 500))
      hits += 1
      from = at + needle.length
    }
    if (hits >= 6) break
  }
  if (hits === 0) console.log(`\n(no hit) ${needle}`)
}
