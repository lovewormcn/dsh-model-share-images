import assert from 'node:assert/strict'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'

const cordisEntry = process.env.DSH_CORDIS_ENTRY
  ?? 'E:/DeepSeekHarness/resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
const cordisUrl = pathToFileURL(cordisEntry)
const packagesRoot = resolve(fileURLToPath(new URL('.', cordisUrl)), '../..')
const packageEntry = (name) => pathToFileURL(join(packagesRoot, name, 'lib/index.js')).href

const { Context } = await import(cordisUrl.href)
const llmMod = await import(packageEntry('dsh-llm'))
const attMod = await import(packageEntry('dsh-attachment-local'))
const pluginMod = await import(new URL('../index.js', import.meta.url).href)
const sharpEntry = createRequire(packageEntry('dsh-attachment-local')).resolve('sharp')
const sharp = (await import(pathToFileURL(sharpEntry).href)).default

async function main() {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-shim-probe-home-'))
  const root = new Context()
  let attFiber, llmFiber, pluginFiber
  try {
    attFiber = await root.plugin(attMod.LocalAttachmentStore, { dshHome })
    const attachments0 = root.get('attachments')
    assert.equal(typeof attachments0?.readImageRequest, 'function', 'real attachments service missing')
    llmFiber = await root.plugin(llmMod.LlmRuntime)
    const llm0 = root.get('llm')
    assert.equal(typeof llm0?.stream, 'function', 'real llm service missing')
    const rawAtt = attachments0[Symbol.for('cordis.original')] ?? attachments0
    const rawLlm = llm0[Symbol.for('cordis.original')] ?? llm0

    class ProbeAdapter extends llmMod.LlmAdapter {
      constructor(ctx) { super(); this.ctx = ctx; this.captured = undefined; }
      async *stream(options) {
        const block = options.messages[0].content.find((b) => b.type === 'image')
        this.captured = await this.ctx.get('attachments').readImageRequest(block.attachment, { width: 16, height: 16, maxImageBytes: 200000, imageTargetBytes: 200000 }, options.signal)
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const adapter = new ProbeAdapter(root)
    root.get('llm').registerAdapter(['probe'], adapter)

    pluginFiber = await root.plugin({ apply: pluginMod.apply, inject: pluginMod.inject })
    assert.equal(root.get('llm').supportsRequestAttachments, true)
    assert.equal(typeof root.get('llm').deriveRequestImage, 'function')

    const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).png().toBuffer()
    const data = new Uint8Array(png)
    const ref = { attachmentId: 'stream-probe:sha256:abc', mediaType: 'image/png', bytes: data.byteLength, width: 32, height: 32 }
    const stored = { data, mediaType: 'image/png', bytes: data.byteLength }
    const images = new Map([[ref.attachmentId, stored]])
    const scope = {
      readImageRequest: async (inRef, target, signal) => {
        const s = images.get(String(inRef.attachmentId))
        if (!s) throw new Error('ATTACHMENT_NOT_FOUND')
        return await root.get('llm').deriveRequestImage({ ref: { attachmentId: String(inRef.attachmentId), mediaType: s.mediaType, bytes: s.bytes, width: 32, height: 32 }, data: s.data }, target, signal)
      },
      imageHostPath: () => undefined,
    }
    const beforeTemp = new Set((await readdir(tmpdir())).filter((n) => n.startsWith('dsh-model-share-images-')))
    for await (const _chunk of root.get('llm').stream({ provider: 'probe', model: 'probe-model', messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }], attachments: scope })) {}
    assert.ok(adapter.captured, 'scoped capture missing')
    const v = adapter.captured
    console.log('scoped result', { width: v.width, height: v.height, bytes: v.bytes, dataLen: v.data?.byteLength, depth: v.depth, space: v.space, hasAlpha: v.hasAlpha, mediaType: v.mediaType })
    assert.ok(v.data instanceof Uint8Array)
    assert.equal(v.bytes, v.data.byteLength)
    assert.ok(v.width <= 16 && v.height <= 16)
    assert.ok(v.bytes <= 200000)
    const afterTemp = new Set((await readdir(tmpdir())).filter((n) => n.startsWith('dsh-model-share-images-')))
    assert.equal([...afterTemp].filter((n) => !beforeTemp.has(n)).length, 0, 'derive temp dir leaked')

    const saved = await root.get('attachments').saveImage({ data, mediaType: 'image/png' })
    const hostPath = root.get('attachments').imageHostPath(saved)
    assert.equal(typeof hostPath, 'string', 'unscoped imageHostPath must return a path string')
    assert.ok(hostPath.length > 0, 'unscoped imageHostPath must be non-empty')
    console.log('local host path', { pathLength: hostPath.length })
    adapter.captured = undefined
    for await (const _chunk of root.get('llm').stream({ provider: 'probe', model: 'probe-model', messages: [{ role: 'user', content: [{ type: 'image', attachment: saved }] }] })) {}
    assert.ok(adapter.captured, 'local capture missing')
    assert.ok(adapter.captured.bytes > 0)
    console.log('local result', { width: adapter.captured.width, height: adapter.captured.height, bytes: adapter.captured.bytes })

    await pluginFiber.dispose()
    assert.equal('supportsRequestAttachments' in rawLlm, false)
    assert.equal(Object.hasOwn(rawAtt, 'readImageRequest'), false)
    assert.equal(Object.hasOwn(rawAtt, 'imageHostPath'), false)
    assert.equal(Object.hasOwn(rawLlm, 'stream'), false)
    console.log('real backend probe ok')
  } finally {
    try { if (pluginFiber) await pluginFiber.dispose() } catch {}
    try { if (llmFiber) await llmFiber.dispose() } catch {}
    try { if (attFiber) await attFiber.dispose() } catch {}
    try { await root.fiber.dispose() } catch {}
    await rm(dshHome, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
