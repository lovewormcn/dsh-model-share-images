import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('manifest is a Host-only DSH bundle with required exports and files', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(pkg.name, 'dsh-model-share-images')
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', './icon', './locale/*.json'].sort())
  for (const file of ['index.js', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md']) {
    assert.ok(pkg.files.includes(file), `files should include ${file}`)
  }
})

test('patch inserts a row matching the package name', () => {
  const patch = readFileSync('cordis.patch.yml', 'utf8')
  assert.match(patch, /id:\s*dsh-model-share-images/)
  assert.match(patch, /name:\s*['"]?dsh-model-share-images['"]?/)
})

test('locales provide meta title and description', () => {
  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(readFileSync(`locale/${locale}.json`, 'utf8'))
    assert.ok(data.meta.title.length > 0)
    assert.ok(data.meta.description.length > 0)
  }
})

test('icon is a self-contained SVG', () => {
  const svg = readFileSync('icon.svg', 'utf8')
  assert.match(svg, /^<svg[\s>]/, 'root element is svg')
  assert.match(svg, /<svg\b[^>]*\bxmlns\s*=\s*['"]http:\/\/www\.w3\.org\/2000\/svg['"]/, 'svg declares the SVG namespace')
  const withoutXmlns = svg.replace(/\s+xmlns\s*=\s*(['"])[^'"]*\1/, '')
  assert.doesNotMatch(withoutXmlns, /https?:\/\//)
  assert.doesNotMatch(svg, /<script\b|<text\b|<image\b|<use\b/i)
  assert.doesNotMatch(svg, /\s(?:href|src)\s*=/i)
})
