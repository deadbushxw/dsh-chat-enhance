import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('all tr(...) keys in lib/client.js exist in locale/zh.json and locale/en.json', () => {
  const clientSrc = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  const zh = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'))

  const usedKeys = new Set()
  for (const m of clientSrc.matchAll(/\btr\('([A-Za-z0-9_.-]+)'\)/g)) {
    usedKeys.add(m[1])
  }
  assert.ok(usedKeys.size >= 15, `expected >= 15 i18n keys, found ${usedKeys.size}`)

  for (const key of usedKeys) {
    assert.equal(typeof zh[key], 'string', `missing zh locale key: ${key}`)
    assert.equal(typeof en[key], 'string', `missing en locale key: ${key}`)
    assert.ok(zh[key].length > 0, `empty zh locale key: ${key}`)
    assert.ok(en[key].length > 0, `empty en locale key: ${key}`)
  }
})

test('host modules have zero @deepseek-ai runtime imports (safe for link: profile dependency)', () => {
  for (const file of ['index.js', 'channel.js', 'content.js', 'versions.js', 'session-ops.js']) {
    const src = readFileSync(join(root, 'lib', file), 'utf8')
    assert.equal(
      /from\s+['"]@deepseek-ai\//.test(src) || /import\s*\(\s*['"]@deepseek-ai\//.test(src),
      false,
      `lib/${file} must not import @deepseek-ai/* at runtime`,
    )
  }
})
