import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ORIGINAL = Symbol.for('cordis.original')
const TEMP_PREFIX = 'dsh-model-share-images-'
const requestScope = new AsyncLocalStorage()

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

function warn(logger, message, error) {
  try {
    if (error === undefined) logger?.warn?.(message)
    else logger?.warn?.(message, error)
  } catch {
    // Logging must never break installation, derivation or cleanup.
  }
}

function disabled(reason) {
  return { enabled: false, reason, dispose() {} }
}

function findPrototypeMethod(object, name) {
  let prototype = Object.getPrototypeOf(object)
  while (prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name)
    if (descriptor) {
      return typeof descriptor.value === 'function' ? descriptor.value : undefined
    }
    prototype = Object.getPrototypeOf(prototype)
  }
  return undefined
}

export function unwrapService(service) {
  return service?.[ORIGINAL] ?? service
}

function withScope(scope, callback) {
  return scope === undefined ? requestScope.exit(callback) : requestScope.run(scope, callback)
}

function wrapIterator(iterator, scope) {
  const wrapped = {
    next(...args) {
      return withScope(scope, () => iterator.next(...args))
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }

  for (const method of ['return', 'throw']) {
    if (typeof iterator?.[method] === 'function') {
      wrapped[method] = (...args) => withScope(scope, () => iterator[method](...args))
    }
  }

  return wrapped
}

export function installImageShim({ llm: llmService, attachments: attachmentsService, logger } = {}) {
  const llm = unwrapService(llmService)
  const attachments = unwrapService(attachmentsService)

  if (llm?.supportsRequestAttachments === true && typeof llm.deriveRequestImage === 'function') {
    return disabled('native-support')
  }

  const fail = (reason) => {
    warn(logger, `[dsh-model-share-images] image shim disabled: ${reason}`)
    return disabled(reason)
  }

  if (!llm || typeof llm.stream !== 'function') return fail('missing-llm-stream')
  if (!attachments) return fail('missing-attachments')
  if (typeof attachments.readImageRequest !== 'function') return fail('missing-read-image-request')
  if (typeof attachments.imageHostPath !== 'function') return fail('missing-image-host-path')

  const requestVersion = findPrototypeMethod(attachments, 'requestVersion')
  if (typeof requestVersion !== 'function') return fail('missing-request-version')
  const resizePolicy = attachments.requestImageResizePolicy
  if (resizePolicy === null || typeof resizePolicy !== 'object') return fail('missing-request-image-resize-policy')

  const compression = typeof attachments.compression?.run === 'function'
    ? attachments.compression
    : { run: (fn) => fn() }

  const previousStream = llm.stream
  const hadOwnStream = hasOwn(llm, 'stream')
  const previousSupports = llm.supportsRequestAttachments
  const hadOwnSupports = hasOwn(llm, 'supportsRequestAttachments')
  const previousDerive = llm.deriveRequestImage
  const hadOwnDerive = hasOwn(llm, 'deriveRequestImage')
  const previousRead = attachments.readImageRequest
  const hadOwnRead = hasOwn(attachments, 'readImageRequest')
  const previousHostPath = attachments.imageHostPath
  const hadOwnHostPath = hasOwn(attachments, 'imageHostPath')
  const setSupports = llm.supportsRequestAttachments !== true

  const wrappedStream = function (...args) {
    const scope = args[0]?.attachments
    const activeScope = typeof scope?.readImageRequest === 'function' ? scope : undefined
    return withScope(activeScope, () => {
      const iterable = previousStream.apply(this, args)
      return wrapIterator(iterable[Symbol.asyncIterator](), activeScope)
    })
  }

  const wrappedReadImageRequest = function (ref, target, signal) {
    const scope = requestScope.getStore()
    if (scope) return scope.readImageRequest(ref, target, signal)
    return previousRead.call(this, ref, target, signal)
  }

  const wrappedImageHostPath = function (ref) {
    const scope = requestScope.getStore()
    if (scope) {
      return typeof scope.imageHostPath === 'function' ? scope.imageHostPath(ref) : undefined
    }
    return previousHostPath.call(this, ref)
  }

  const wrappedDeriveRequestImage = async ({ ref, data }, target, signal) => {
    const tempDir = await mkdtemp(join(tmpdir(), TEMP_PREFIX))
    let view
    try {
      view = {
        cacheRoot: tempDir,
        requestImageResizePolicy: resizePolicy,
        requestInflight: new Map(),
        compression,
        readImage() {
          throw new Error('readImage is unavailable while deriving a request image')
        },
      }
      return await requestVersion.call(view, ref, target, { ref, data }, signal)
    } finally {
      try {
        const inflight = view?.requestInflight
        if (inflight && typeof inflight.values === 'function') {
          const pending = []
          for (const operation of inflight.values()) {
            const promise = operation?.promise
            if (promise && typeof promise.then === 'function') pending.push(Promise.resolve(promise))
          }
          if (pending.length > 0) await Promise.allSettled(pending)
        }
      } catch (error) {
        warn(logger, '[dsh-model-share-images] failed to settle in-flight request image operations', error)
      }
      try {
        await rm(tempDir, { recursive: true, force: true })
      } catch (error) {
        warn(logger, '[dsh-model-share-images] failed to remove temporary request image cache', error)
      }
    }
  }

  llm.stream = wrappedStream
  attachments.readImageRequest = wrappedReadImageRequest
  attachments.imageHostPath = wrappedImageHostPath
  llm.deriveRequestImage = wrappedDeriveRequestImage
  if (setSupports) llm.supportsRequestAttachments = true

  const dispose = () => {
    if (llm.stream === wrappedStream) {
      if (hadOwnStream) llm.stream = previousStream
      else delete llm.stream
    }
    if (llm.deriveRequestImage === wrappedDeriveRequestImage) {
      if (hadOwnDerive) llm.deriveRequestImage = previousDerive
      else delete llm.deriveRequestImage
    }
    if (setSupports && llm.supportsRequestAttachments === true) {
      if (hadOwnSupports) llm.supportsRequestAttachments = previousSupports
      else delete llm.supportsRequestAttachments
    }
    if (attachments.readImageRequest === wrappedReadImageRequest) {
      if (hadOwnRead) attachments.readImageRequest = previousRead
      else delete attachments.readImageRequest
    }
    if (attachments.imageHostPath === wrappedImageHostPath) {
      if (hadOwnHostPath) attachments.imageHostPath = previousHostPath
      else delete attachments.imageHostPath
    }
  }

  return { enabled: true, reason: 'installed', dispose }
}
