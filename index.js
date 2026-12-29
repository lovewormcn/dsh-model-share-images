import { installImageShim } from './src/shim.js'

export const inject = ['llm', 'attachments']

export function apply(ctx) {
  ctx.effect(() => {
    const shim = installImageShim({
      llm: ctx.get('llm'),
      attachments: ctx.get('attachments'),
      logger: ctx.logger,
    })
    if (!shim.enabled) ctx.logger.info(`dsh-model-share-images: ${shim.reason}`)
    return () => shim.dispose()
  }, 'dsh-model-share-images: runtime shim')
}
