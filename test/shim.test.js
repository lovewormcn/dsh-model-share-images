import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { installImageShim, unwrapService } from '../src/shim.js'

const ref = { attachmentId: 'stream-1:sha256:aaa', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
const target = { width: 2, height: 2, maxImageBytes: 100, imageTargetBytes: 100 }
const data = new Uint8Array([1, 2, 3])

let lastStoredData
let lastCacheRoot
let lastFailingCacheRoot
let llm
let attachments
let failingAttachments
let originalStream
let originalRead
let originalHostPath

const scopeA = { readImageRequest: async () => ({ marker: 'A' }), imageHostPath: () => undefined }
const scopeB = { readImageRequest: async () => ({ marker: 'B' }), imageHostPath: () => undefined }
const failingScope = {
  readImageRequest: async () => { throw new Error('SCOPE_FAILED') },
  imageHostPath: () => undefined,
}

function makeAttachments({ withRequestVersion = true, failRequestVersion = false, onRequestVersion } = {}) {
  class FakeAttachments {
    constructor() {
      this.requestImageResizePolicy = { maxBytes: 100, targetBytes: 100 }
    }

    readImageRequest() {
      return { marker: 'local' }
    }

    imageHostPath() {
      return 'local-image-path'
    }
  }

  if (withRequestVersion) {
    FakeAttachments.prototype.requestVersion = function requestVersion(ref, target, stored, signal) {
      onRequestVersion?.(this)
      if (failRequestVersion) {
        lastFailingCacheRoot = this.cacheRoot
        writeFileSync(join(this.cacheRoot, 'failed.bin'), stored.data)
        throw new Error('ENCODE_FAILED')
      }
      lastStoredData = stored.data
      lastCacheRoot = this.cacheRoot
      writeFileSync(join(this.cacheRoot, 'derived.bin'), stored.data)
      return {
        ref,
        data: stored.data,
        cacheRoot: this.cacheRoot,
        requestInflight: this.requestInflight,
        requestImageResizePolicy: this.requestImageResizePolicy,
      }
    }
  }

  return new FakeAttachments()
}

function makeLlm(attachmentService) {
  return {
    async *stream(options = {}) {
      if (options.delay !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delay))
      if (options.probeHostPath) {
        yield { hostPath: attachmentService.imageHostPath(ref) }
        return
      }
      const image = await attachmentService.readImageRequest(ref, target)
      yield { marker: image.marker }
    },
  }
}

async function collectMarker(iterable) {
  let marker
  for await (const chunk of iterable) {
    if (chunk && 'marker' in chunk) marker = chunk.marker
  }
  return marker
}

async function collectHostPath(iterable) {
  let hostPath
  for await (const chunk of iterable) {
    if (chunk && 'hostPath' in chunk) hostPath = chunk.hostPath
  }
  return hostPath
}

beforeEach(() => {
  lastStoredData = undefined
  lastCacheRoot = undefined
  lastFailingCacheRoot = undefined
  attachments = makeAttachments()
  failingAttachments = makeAttachments({ failRequestVersion: true })
  originalRead = attachments.readImageRequest
  originalHostPath = attachments.imageHostPath
  llm = makeLlm(attachments)
  originalStream = llm.stream
})

test('install adds image capability and routes scoped reads to request scope', async () => {
  const shim = installImageShim({ llm, attachments })
  assert.equal(shim.enabled, true)
  assert.equal(llm.supportsRequestAttachments, true)
  assert.equal(typeof llm.deriveRequestImage, 'function')
  const scope = { readImageRequest: async () => ({ marker: 'borrowed' }), imageHostPath: () => undefined }
  assert.equal(await collectMarker(llm.stream({ attachments: scope })), 'borrowed')
})
test('unscoped reads still use the local attachment service', async () => {
  installImageShim({ llm, attachments })
  assert.equal(await collectMarker(llm.stream({})), 'local')
  assert.equal(attachments.imageHostPath(ref), 'local-image-path')
})
test('scoped imageHostPath is undefined and unknown images fail in scope', async () => {
  installImageShim({ llm, attachments })
  const scope = { readImageRequest: async () => { throw new Error('ATTACHMENT_NOT_FOUND') }, imageHostPath: () => undefined }
  assert.equal(await collectHostPath(llm.stream({ attachments: scope, probeHostPath: true })), undefined)
  await assert.rejects(collectMarker(llm.stream({ attachments: scope })), /ATTACHMENT_NOT_FOUND/)
})
test('two concurrent scoped streams remain isolated and local calls stay local', async () => {
  installImageShim({ llm, attachments })
  const results = await Promise.all([
    collectMarker(llm.stream({ attachments: scopeA, delay: 10 })),
    collectMarker(llm.stream({ attachments: scopeB, delay: 5 })),
    collectMarker(llm.stream({ delay: 7 })),
  ])
  assert.deepEqual(results, ['A', 'B', 'local'])
})
test('scope does not leak after success, cancel or error', async () => {
  installImageShim({ llm, attachments })
  const scope = { readImageRequest: async () => ({ marker: 'borrowed' }), imageHostPath: () => undefined }
  const stream = llm.stream({ attachments: scope })
  const it = stream[Symbol.asyncIterator]()
  await it.next()
  await it.return?.()
  assert.equal(await collectMarker(llm.stream({})), 'local')
  await assert.rejects(collectMarker(llm.stream({ attachments: failingScope })))
  assert.equal(await collectMarker(llm.stream({})), 'local')
})
test('stream accepts an iterable that only implements Symbol.asyncIterator', async () => {
  const iterableLlm = {
    stream() {
      const source = (async function* () {
        const image = await attachments.readImageRequest(ref, target)
        yield { marker: image.marker }
      })()
      return { [Symbol.asyncIterator]: () => source }
    },
  }
  installImageShim({ llm: iterableLlm, attachments })
  const scope = { readImageRequest: async () => ({ marker: 'borrowed' }), imageHostPath: () => undefined }
  assert.equal(await collectMarker(iterableLlm.stream({ attachments: scope })), 'borrowed')
  assert.equal(await collectMarker(iterableLlm.stream({})), 'local')
})
test('a nested unscoped stream stays local while an outer scoped stream is active', async () => {
  const nestedLlm = {
    async *stream(options = {}) {
      if (options.nested) {
        let marker
        for await (const chunk of this.stream({})) {
          if (chunk && 'marker' in chunk) marker = chunk.marker
        }
        yield { marker }
        return
      }
      const image = await attachments.readImageRequest(ref, target)
      yield { marker: image.marker }
    },
  }
  installImageShim({ llm: nestedLlm, attachments })
  const scope = { readImageRequest: async () => ({ marker: 'borrowed' }), imageHostPath: () => undefined }
  assert.equal(await collectMarker(nestedLlm.stream({ attachments: scope, nested: true })), 'local')
})
test('deriveRequestImage uses supplied bytes and removes its temporary cache', async () => {
  const shim = installImageShim({ llm, attachments })
  const result = await llm.deriveRequestImage({ ref, data }, target)
  assert.equal(result.data, data)
  assert.equal(lastStoredData, data)
  assert.ok(lastCacheRoot)
  assert.equal(existsSync(lastCacheRoot), false)
})
test('derive failure also removes its temporary cache', async () => {
  installImageShim({ llm, attachments: failingAttachments })
  await assert.rejects(llm.deriveRequestImage({ ref, data }, target), /ENCODE_FAILED/)
  assert.ok(lastFailingCacheRoot)
  assert.equal(existsSync(lastFailingCacheRoot), false)
})
test('derive abort waits for in-flight cache writes before removing its temporary cache', async () => {
  let resolveStarted
  const started = new Promise((resolve) => { resolveStarted = resolve })
  let lateWriteFinished = false
  let raceCacheRoot
  class RacingAttachments {
    constructor() {
      this.requestImageResizePolicy = { maxBytes: 100, targetBytes: 100 }
    }

    readImageRequest() {
      return { marker: 'local' }
    }

    imageHostPath() {
      return 'local-image-path'
    }

    requestVersion(requestRef, requestTarget, stored, signal) {
      raceCacheRoot = this.cacheRoot
      const write = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
        mkdirSync(this.cacheRoot, { recursive: true })
        writeFileSync(join(this.cacheRoot, 'late.bin'), stored.data)
        await new Promise((resolve) => setTimeout(resolve, 5))
        lateWriteFinished = true
      })()
      const operation = { promise: write }
      this.requestInflight.set('race-variant', operation)
      write.finally(() => {
        if (this.requestInflight.get('race-variant') === operation) this.requestInflight.delete('race-variant')
      }).catch(() => {})
      resolveStarted()
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('ABORTED'))
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }
  const racingAttachments = new RacingAttachments()
  const racingLlm = makeLlm(racingAttachments)
  installImageShim({ llm: racingLlm, attachments: racingAttachments })
  const controller = new AbortController()
  const deriving = racingLlm.deriveRequestImage({ ref, data }, target, controller.signal)
  await started
  controller.abort(new Error('ABORTED'))
  await assert.rejects(deriving, /ABORTED/)
  assert.equal(lateWriteFinished, true, 'derive must settle in-flight writes before cleanup')
  assert.ok(raceCacheRoot)
  assert.equal(existsSync(raceCacheRoot), false)
})
test('dispose restores every original member', async () => {
  const shim = installImageShim({ llm, attachments })
  shim.dispose()
  assert.equal('supportsRequestAttachments' in llm, false)
  assert.equal('deriveRequestImage' in llm, false)
  assert.equal(llm.stream, originalStream)
  assert.equal(attachments.readImageRequest, originalRead)
  assert.equal(attachments.imageHostPath, originalHostPath)
  assert.equal(await collectMarker(llm.stream({})), 'local')
})
test('install fails closed when the attachment backend cannot derive request images', () => {
  const withoutEncoder = makeAttachments({ withRequestVersion: false })
  const shim = installImageShim({ llm, attachments: withoutEncoder })
  assert.equal(shim.enabled, false)
  assert.equal('supportsRequestAttachments' in llm, false)
})
test('install fails closed when requestImageResizePolicy has no value', () => {
  for (const value of [undefined, null]) {
    const candidateAttachments = makeAttachments()
    candidateAttachments.requestImageResizePolicy = value
    const candidateLlm = makeLlm(candidateAttachments)
    const shim = installImageShim({ llm: candidateLlm, attachments: candidateAttachments })
    assert.equal(shim.enabled, false)
    assert.equal('supportsRequestAttachments' in candidateLlm, false)
    assert.equal('deriveRequestImage' in candidateLlm, false)
  }
})
test('install does nothing when native request attachments are already present', () => {
  const derive = () => {}
  llm.supportsRequestAttachments = true
  llm.deriveRequestImage = derive
  const shim = installImageShim({ llm, attachments })
  assert.equal(shim.enabled, false)
  assert.equal(llm.deriveRequestImage, derive)
})

test('unwrapService follows cordis.original and otherwise returns the input', () => {
  const original = { name: 'raw' }
  const proxy = { [Symbol.for('cordis.original')]: original }
  assert.equal(unwrapService(proxy), original)
  assert.equal(unwrapService(original), original)
  assert.equal(unwrapService(undefined), undefined)
})
test('install unwraps cordis service proxies before patching', async () => {
  const rawAttachments = makeAttachments()
  const rawLlm = makeLlm(rawAttachments)
  const llmProxy = { [Symbol.for('cordis.original')]: rawLlm }
  const attachmentsProxy = { [Symbol.for('cordis.original')]: rawAttachments }
  const shim = installImageShim({ llm: llmProxy, attachments: attachmentsProxy })
  assert.equal(shim.enabled, true)
  assert.equal(rawLlm.supportsRequestAttachments, true)
  assert.equal('supportsRequestAttachments' in llmProxy, false)
  assert.equal('readImageRequest' in attachmentsProxy, false)
  const scope = { readImageRequest: async () => ({ marker: 'borrowed' }), imageHostPath: () => undefined }
  assert.equal(await collectMarker(rawLlm.stream({ attachments: scope })), 'borrowed')
})
test('dispose restores pre-existing own members to their original values', () => {
  const ownRead = async () => ({ marker: 'local-own' })
  const ownHost = () => 'own-host'
  attachments.readImageRequest = ownRead
  attachments.imageHostPath = ownHost
  llm.supportsRequestAttachments = false
  const shim = installImageShim({ llm, attachments })
  assert.equal(shim.enabled, true)
  assert.equal(llm.supportsRequestAttachments, true)
  shim.dispose()
  assert.equal(llm.supportsRequestAttachments, false)
  assert.equal('deriveRequestImage' in llm, false)
  assert.equal(attachments.readImageRequest, ownRead)
  assert.equal(attachments.imageHostPath, ownHost)
})
test('dispose leaves members replaced by other code in place', () => {
  const shim = installImageShim({ llm, attachments })
  const replacementDerive = () => 'replaced'
  const replacementRead = () => ({ marker: 'replaced' })
  llm.deriveRequestImage = replacementDerive
  attachments.readImageRequest = replacementRead
  shim.dispose()
  assert.equal(llm.deriveRequestImage, replacementDerive)
  assert.equal(attachments.readImageRequest, replacementRead)
  assert.equal('supportsRequestAttachments' in llm, false)
  assert.equal(attachments.imageHostPath, originalHostPath)
})
test('deriveRequestImage passes the temporary view to requestVersion', async () => {
  let view
  const inspectingAttachments = makeAttachments({ onRequestVersion: (candidate) => { view = candidate } })
  const customCompression = { run: (fn) => fn() }
  inspectingAttachments.compression = customCompression
  const inspectingLlm = makeLlm(inspectingAttachments)
  installImageShim({ llm: inspectingLlm, attachments: inspectingAttachments })
  await inspectingLlm.deriveRequestImage({ ref, data }, target)
  assert.ok(view)
  assert.ok(view.cacheRoot)
  assert.equal(view.requestImageResizePolicy, inspectingAttachments.requestImageResizePolicy)
  assert.ok(view.requestInflight instanceof Map)
  assert.equal(view.compression, customCompression)
  assert.throws(() => view.readImage(ref, target), Error)
  assert.equal(existsSync(view.cacheRoot), false)
})
test('deriveRequestImage falls back to an inline compressor when attachments have none', async () => {
  let view
  const inspectingAttachments = makeAttachments({ onRequestVersion: (candidate) => { view = candidate } })
  delete inspectingAttachments.compression
  const inspectingLlm = makeLlm(inspectingAttachments)
  installImageShim({ llm: inspectingLlm, attachments: inspectingAttachments })
  await inspectingLlm.deriveRequestImage({ ref, data }, target)
  assert.ok(view)
  assert.equal(typeof view.compression.run, 'function')
  assert.equal(view.compression.run(() => 'compressed'), 'compressed')
})
