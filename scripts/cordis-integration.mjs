import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

import { apply, inject } from '../index.js'

const cordisEntry = process.env.DSH_CORDIS_ENTRY
  ?? 'E:/DeepSeekHarness/resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
const { Context, Service } = await import(pathToFileURL(cordisEntry).href)

const ref = { attachmentId: 'stream-1:sha256:aaa', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
const target = { width: 2, height: 2, maxImageBytes: 100, imageTargetBytes: 100 }

class MockAttachments extends Service {
  constructor(ctx) {
    super(ctx, 'attachments')
    this.requestImageResizePolicy = { maxBytes: 100, targetBytes: 100 }
  }

  requestVersion(requestRef, requestTarget, stored) {
    return { ref: requestRef, data: stored.data }
  }

  readImageRequest() {
    return { marker: 'local' }
  }

  imageHostPath() {
    return 'local-image-path'
  }
}

class MockLlm extends Service {
  constructor(ctx) {
    super(ctx, 'llm')
  }

  async *stream() {
    const image = await this.ctx.get('attachments').readImageRequest(ref, target)
    yield { marker: image.marker }
  }
}

async function collectMarker(iterable) {
  let marker
  for await (const chunk of iterable) {
    if (chunk && 'marker' in chunk) marker = chunk.marker
  }
  return marker
}

async function main() {
  const root = new Context()
  await root.plugin(MockAttachments)
  await root.plugin(MockLlm)

  const rawAttachments = root.get('attachments')[Symbol.for('cordis.original')] ?? root.get('attachments')
  const rawLlm = root.get('llm')[Symbol.for('cordis.original')] ?? root.get('llm')
  const originalStream = rawLlm.stream
  const originalDerive = rawLlm.deriveRequestImage
  const originalRead = rawAttachments.readImageRequest
  const originalHostPath = rawAttachments.imageHostPath
  assert.equal(Object.hasOwn(rawAttachments, 'readImageRequest'), false)
  assert.equal(Object.hasOwn(rawAttachments, 'imageHostPath'), false)
  assert.equal(Object.hasOwn(rawLlm, 'stream'), false)

  assert.equal(root.get('llm').supportsRequestAttachments, undefined)

  const fiber = await root.plugin({ apply, inject })
  const scope = {
    readImageRequest: async () => ({ marker: 'borrowed' }),
    imageHostPath: () => undefined,
  }
  assert.equal(root.get('llm').supportsRequestAttachments, true)
  assert.equal(Object.hasOwn(rawAttachments, 'readImageRequest'), true)
  assert.equal(Object.hasOwn(rawAttachments, 'imageHostPath'), true)
  assert.equal(Object.hasOwn(rawLlm, 'stream'), true)
  assert.equal(Object.hasOwn(rawLlm, 'deriveRequestImage'), true)
  assert.equal(await collectMarker(root.get('llm').stream({ attachments: scope })), 'borrowed')
  assert.equal(await collectMarker(root.get('llm').stream({})), 'local')

  await fiber.dispose()
  assert.equal('supportsRequestAttachments' in root.get('llm'), false)
  assert.equal(Object.hasOwn(rawAttachments, 'readImageRequest'), false)
  assert.equal(Object.hasOwn(rawAttachments, 'imageHostPath'), false)
  assert.equal(Object.hasOwn(rawLlm, 'stream'), false)
  assert.equal(Object.hasOwn(rawLlm, 'deriveRequestImage'), false)
  assert.equal(Object.hasOwn(rawLlm, 'supportsRequestAttachments'), false)
  assert.equal(rawLlm.stream, originalStream)
  assert.equal(rawLlm.deriveRequestImage, originalDerive)
  assert.equal(rawAttachments.readImageRequest, originalRead)
  assert.equal(rawAttachments.imageHostPath, originalHostPath)
  assert.equal(await collectMarker(root.get('llm').stream({})), 'local')
  console.log('cordis integration ok')
}

try {
  await main()
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
