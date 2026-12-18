import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('package.json declares a complete DSH bundle', () => {
  assert.equal(packageJson.name, 'cross-review-plugin')
  assert.equal(packageJson.type, 'module')
  assert.equal(packageJson.dsh?.bundle?.patch, './cordis.patch.yml')

  const patchPath = path.join(root, packageJson.dsh.bundle.patch)
  assert.ok(fs.existsSync(patchPath), 'cordis.patch.yml is missing')
  const patch = fs.readFileSync(patchPath, 'utf8')
  assert.match(patch, /id:\s*cross-review/)
  assert.match(patch, /id:\s*preset-cross-review/)
})

test('project is licensed under MPL-2.0', () => {
  assert.equal(packageJson.license, 'MPL-2.0')
  const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8')
  assert.match(license, /^Mozilla Public License Version 2\.0/)
})

test('published entry points and documentation exist', () => {
  assert.equal(packageJson.exports['.'], './index.js')
  assert.equal(packageJson.exports['./icon'], './icon.svg')

  for (const relativePath of [
    'index.js',
    'lib/cross-review.js',
    'cordis.patch.yml',
    'locale/en.json',
    'locale/zh.json',
    'README.md',
    'README.zh-CN.md',
    'CHANGELOG.md',
    'LICENSE',
    'icon.svg',
  ]) {
    assert.ok(fs.existsSync(path.join(root, relativePath)), `${relativePath} is missing`)
  }
})
