# 模型共享图片输入伴随插件实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在独立仓库中交付一个可安装的 Host-only 伴随插件，通过运行时垫片让借出端 ds-harness-remote 共享模型支持图片输入。

**架构：** 插件在 llm 服务上补齐 remote 检查的两个能力成员，用 AsyncLocalStorage 把 remote 传入 `llm.stream` 的请求级附件对象绑定到该次模型流；包装全局附件服务的 `readImageRequest`/`imageHostPath`，流内只委托给请求作用域，流外保持原样。图片派生复用本机 `LocalAttachmentStore` 的编码方法，但 `cacheRoot` 指向每次调用新建的临时目录，返回前删除。

**技术栈：** Node ESM、Node 内置测试运行器、Cordis（仅安装环境，不列为依赖）、Cordis 插件清单、无构建步骤。

**规格：** `docs/superpowers/specs/2026-12-29-model-share-images-shim-design.md`

## 全局约束

- 支持运行环境：DSH `0.3.0-rc.5`、ds-harness-remote `0.6.13`；插件 `engines.dsh` 为 `^0.3.0-rc.5`。
- 不修改 DSH 安装目录、`app.asar`、remote 包或 profile 中的手写文件；只通过插件包安装。
- 不引入运行时第三方依赖；插件代码只 import Node 内置模块。
- 借用图片不写入本机附件库或持久缓存；派生临时目录在返回或失败时删除。
- 不包装 `fileHostPath`、`readImage` 等其他附件方法；没有请求作用域时所有行为保持本机原样。
- 结构自检失败时不得声明图片能力（失败关闭）。
- 显示资源：`locale/en.json` 与 `locale/zh.json` 都要求可读标题和说明；图标为包内原创 SVG；README 作为详情页回退。

## 审查重点（Review Focus）

- 两个并发借出流各自带图请求串流：每个流只能读到自己的图片，本机请求不需要挂载任何流。对应测试：并发流隔离测试。
- 非借出请求（没有 `options.attachments`）被误拦截或行为变化：原样委托本机附件服务。对应测试：无作用域回退测试。
- 借出流提前取消、抛错或消费者中途 `break` 后作用域残留：后续请求不得继续解析旧图片。对应测试：取消/异常后的作用域清理测试。
- 借用图片或派生编码落盘：临时目录必须在成功和失败后都消失，本机附件服务不被写入借用字节。对应测试：派生使用传入字节且清理临时目录测试。
- DSH 内部方法改名或缺失时仍对外声明 image 模态：安装必须拒绝声明并记录原因。对应测试：结构自检失败关闭测试、原生能力跳过测试。

---

## 文件结构

- `package.json`：包身份、`exports`、`files`、`dsh.bundle.patch`、`engines.dsh`。
- `cordis.patch.yml`：插入 `dsh-model-share-images` 插件行。
- `index.js`：DSH 插件入口，只负责取 Cordis 服务、解包、调用垫片、注册卸载清理与日志。
- `src/shim.js`：全部可测试的垫片逻辑：自检、能力补齐、作用域绑定、附件方法包装、派生编码、恢复。
- `test/shim.test.js`：垫片单元测试（Node `node:test`）。
- `test/bundle.test.js`：包清单与展示资源测试（Node `node:test`）。
- `scripts/cordis-integration.mjs`：真实 Cordis 上下文下的集成脚本（需要 DSH 安装中的 Cordis，可由 Electron 运行时执行）。
- `locale/en.json`、`locale/zh.json`：展示标题、说明。
- `icon.svg`：原创建包图标。
- `README.md`：安装、启用、限制、验证与 DSH 升级复核说明。

---

## 任务 1：搭建可测试的插件包骨架与展示资源

**文件：**
- 创建：`package.json`、`cordis.patch.yml`、`index.js`、`locale/en.json`、`locale/zh.json`、`icon.svg`
- 创建：`test/bundle.test.js`

- [ ] **步骤 1：编写失败的清单与展示资源测试**

`test/bundle.test.js` 至少包含这些断言：

```js
test('manifest is a Host-only DSH bundle with required exports and files', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(pkg.name, 'dsh-model-share-images')
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.5')
  assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', './icon', './locale/*.json'].sort())
  for (const file of ['index.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md']) {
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
  assert.match(svg, /<svg[\s>]/)
  assert.doesNotMatch(svg, /https?:\/\//)
})
```

`index.js` 的初始形态只要能让包被加载即可：

```js
export const inject = ['llm', 'attachments']
export function apply() {}
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test test/bundle.test.js`
预期：FAIL，报错找不到 `package.json`（或断言字段缺失）。

- [ ] **步骤 3：创建最小清单、补丁、入口、双语文案和原创 SVG 图标**

`package.json` 的精确取值：`version` 为 `0.1.0`，`type` 为 `module`，`exports` 为 `.` → `./index.js`、`./locale/*.json` → `./locale/*.json`、`./icon` → `./icon.svg`；`dsh.bundle.patch` 为 `./cordis.patch.yml`；`engines.dsh` 为 `^0.3.0-rc.5`。`cordis.patch.yml` 使用 `- insert:`，行 `id` 与 `name` 都为 `dsh-model-share-images`。图标用自包含 SVG，不含外链、脚本和文字。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test test/bundle.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add package.json cordis.patch.yml index.js locale icon.svg test/bundle.test.js
git commit -m "feat: scaffold companion plugin bundle"
```

---

## 任务 2：实现可测试的垫片核心

**文件：**
- 创建：`src/shim.js`
- 创建：`test/shim.test.js`

**接口（本任务锁定，后续任务直接使用）：**

```js
// src/shim.js
export function unwrapService(service)
export function installImageShim({ llm, attachments, logger })
// 返回 { enabled: boolean, reason: string, dispose: () => void }
```

`installImageShim` 对原始对象（非 Cordis 代理）工作；传代理时自行 `unwrapService`。

- [ ] **步骤 1：编写失败的垫片测试**

`test/shim.test.js` 使用垫片导出的 `installImageShim` 与本地假服务；假附件服务需把 `requestVersion(ref, target, stored, signal)` 放在原型上，并在调用时把 `this.cacheRoot` 记录到测试变量、向其中写入一个文件，再返回结构完整、`data === stored.data` 的结果。假 llm 服务的 `stream(options)` 是异步生成器，内部模拟 Provider：调用假附件对象的 `readImageRequest` 或 `imageHostPath`，yield 其 `marker` 字段。必须覆盖：

```js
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
  const stream = llm.stream({ attachments: scope })
  const it = stream[Symbol.asyncIterator]()
  await it.next()
  await it.return?.()
  assert.equal(await collectMarker(llm.stream({})), 'local')
  await assert.rejects(collectMarker(llm.stream({ attachments: failingScope })))
  assert.equal(await collectMarker(llm.stream({})), 'local')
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
test('dispose restores every original member', async () => {
  const shim = installImageShim({ llm, attachments })
  shim.dispose()
  assert.equal('supportsRequestAttachments' in llm, false)
  assert.equal('deriveRequestImage' in llm, false)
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
test('install does nothing when native request attachments are already present', () => {
  const derive = () => {}
  llm.supportsRequestAttachments = true
  llm.deriveRequestImage = derive
  const shim = installImageShim({ llm, attachments })
  assert.equal(shim.enabled, false)
  assert.equal(llm.deriveRequestImage, derive)
})
```

测试辅助的约定：`ref = { attachmentId: 'stream-1:sha256:aaa', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }`；`target = { width: 2, height: 2, maxImageBytes: 100, imageTargetBytes: 100 }`；`data = new Uint8Array([1, 2, 3])`。`collectMarker(iterable)` 迭代流并返回 `marker`；`collectHostPath(iterable)` 返回流产生的 `hostPath`。`probeHostPath: true` 只是让假 Provider 在该次 stream 内同时读取 `imageHostPath`；`failingAttachments` 的 `requestVersion` 在写入临时目录后抛出 `Error('ENCODE_FAILED')` 并记录 `this.cacheRoot`。这些辅助都在测试文件内定义，不向生产代码加入测试开关。

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test test/shim.test.js`
预期：FAIL，报错找不到 `src/shim.js` 或缺少导出。

- [ ] **步骤 3：实现 `src/shim.js`**

必须的行为：

- `unwrapService(service)` 返回 `service?.[Symbol.for('cordis.original')] ?? service`。
- `installImageShim` 先解包；若 `llm.supportsRequestAttachments === true` 且 `typeof llm.deriveRequestImage === 'function'`，返回 `{ enabled: false, reason: 'native-support', dispose() {} }` 且不改动。
- 自检：`llm.stream` 为函数；`attachments.readImageRequest`、`attachments.imageHostPath` 为函数；从 `attachments` 的原型链上找到 `requestVersion` 函数；存在 `attachments.requestImageResizePolicy`；压缩器可用时用 `attachments.compression`，否则使用 `{ run: fn => fn() }`。缺项返回 `{ enabled: false, reason: <具体原因>, dispose() {} }`。
- 用模块级 `AsyncLocalStorage` 承载请求作用域。包装 `llm.stream`：`options?.attachments` 有可调用 `readImageRequest` 时，在作用域内调用原 `stream` 并包装迭代器，使 `next/return/throw` 都在同一作用域内执行；否则原样调用。
- 包装 `attachments.readImageRequest`：有作用域时 `return scope.readImageRequest(ref, target, signal)`，不回退；无作用域时用调用者的 `this` 调原方法。
- 包装 `attachments.imageHostPath`：有作用域时调用 `scope.imageHostPath(ref)`（不可调用则返回 `undefined`）；无作用域时用调用者的 `this` 调原方法。
- `llm.deriveRequestImage = async ({ ref, data }, target, signal) => …`：`await mkdtemp(join(tmpdir(), 'dsh-model-share-images-'))` 得到临时目录；临时视图对象包含 `cacheRoot: tempDir`、`requestImageResizePolicy`、`requestInflight: new Map()`、`compression`、`readImage`（抛错）；调用 `requestVersion.call(view, ref, target, { ref, data }, signal)`；`finally` 中 `rm(tempDir, { recursive: true, force: true })`，清理失败仅记录警告不覆盖派生结果。
- `dispose` 仅在当前成员仍是本次安装的包装/值时才恢复：capability 成员原来是自有属性则恢复旧值，否则 `delete`；附件方法同理。若已被其他代码替换则保留现状。清理失败与结构自检失败可接受 `logger.warn` 记录。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test test/shim.test.js`
预期：全部 PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/shim.js test/shim.test.js
git commit -m "feat: add request-scoped image shim"
```

---

## 任务 3：接入 Cordis 生命周期并验证真实 Cordis 行为

**文件：**
- 修改：`index.js`
- 创建：`scripts/cordis-integration.mjs`
- 可选创建：`scripts/run-cordis-integration.ps1`（仅当直接执行命令不便时）

- [ ] **步骤 1：编写失败的 Cordis 集成脚本**

`scripts/cordis-integration.mjs` 用真实 Cordis（从安装目录 `node_modules/@deepseek-ai/cordis/lib/index.js` 导入，路径通过环境变量 `DSH_CORDIS_ENTRY` 传入，默认可用本机 `E:/DeepSeekHarness/resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js`）执行：

```js
import { Context, Service } from cordisUrl
import { apply, inject } from '../index.js'
import assert from 'node:assert/strict'
attachments = new MockAttachments(ctx)   // extends Service，super(ctx, 'attachments')，原型含 requestVersion
llm = new MockLlm(ctx)                   // extends Service，super(ctx, 'llm')；stream 迭代器内调用 this.ctx.get('attachments').readImageRequest(...)
await root.plugin(MockLlm); await root.plugin(MockAttachments)
const fiber = await root.plugin({ apply, inject })
assert.equal(root.get('llm').supportsRequestAttachments, true)
assert.equal(await collectMarker(root.get('llm').stream({ attachments: scope })), 'borrowed')
assert.equal(await collectMarker(root.get('llm').stream({})), 'local')
await fiber.dispose()
assert.equal('supportsRequestAttachments' in root.get('llm'), false)
assert.equal(await collectMarker(root.get('llm').stream({})), 'local')
console.log('cordis integration ok')
```

`MockLlm.stream` 必须通过 Cordis 代理路径 `this.ctx.get('attachments')` 读图，以验证服务实例包装对 Proxy 可见；`MockAttachments` 的 `requestVersion` 放在原型上，模拟 `LocalAttachmentStore` 的结构。脚本失败必须非零退出。

- [ ] **步骤 2：运行脚本验证失败**

运行（Electron 运行时）：`$env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE scripts/cordis-integration.mjs`
预期：FAIL，因为当前 `index.js` 的 `apply` 还没有安装垫片，`supportsRequestAttachments` 不为 true。

- [ ] **步骤 3：实现 `index.js` 的 apply**

```js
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
```

若 `installImageShim` 对结构缺失返回 disabled，要按原样记录原因，不得抛出导致插件加载失败（前提是 Cordis 服务存在；不存在由 `inject` 处理）。

- [ ] **步骤 4：重新运行单元测试与 Cordis 集成脚本验证通过**

运行：`node --test test/`（若集成脚本不被 Node 测试运行器自动执行，则分别运行 `node --test test/shim.test.js test/bundle.test.js`）与 Electron 的 `scripts/cordis-integration.mjs`。
预期：全部 PASS，集成脚本输出 `cordis integration ok`。

- [ ] **步骤 5：Commit**

```bash
git add index.js scripts/cordis-integration.mjs
git commit -m "feat: register companion shim with Cordis lifecycle"
```

---

## 任务 4：安装激活、文档与交付验证

**文件：**
- 修改：`README.md`
- 修改：`docs/superpowers/specs/2026-12-29-model-share-images-shim-design.md`（仅当实现发现与设计不符时，先说明再改）

- [ ] **步骤 1：运行完整本地测试**

运行 `node --test test/shim.test.js test/bundle.test.js` 与 Cordis 集成脚本；记录实际输出。若失败，回到对应任务修复，不得跳过。

- [ ] **步骤 2：更新 README**

README 必须包含：插件用途；如何通过 DSH **Plugins** 的 **Add plugin** 或 `plugin_manager` 安装本目录；启用后在哪里观察图片能力；关掉插件等于关闭垫片并退回文本；借出图片只在内存、流结束释放；兼容版本（DSH `0.3.0-rc.5`、remote `0.6.13`）；DSH 升级后需要重新核对的内部接口清单；无法验证项。

- [ ] **步骤 3：安装插件并验证激活**

通过会话的 `plugin_manager` 对工作区绝对路径执行 `install_bundle`（该动作会请求审批）。读取结果中的 `application`、`warnings`；必须看到 `application: applied`。若结果给出 `pendingBuilds`，本插件没有构建脚本，不应有需要同意的项。随后以审批允许的方式确认插件行激活；如果没有 `cordis_inspect`，读取安装结果与 profile 记录，并如实说明未能做运行时/页面检查。

- [ ] **步骤 4：尝试真实链路验证并记录限制**

检查已安装插件的日志/激活状态，确认没有结构自检警告（`dsh-model-share-images: ...`）且 remote 的共享模型列表在可用时包含 image 模态。若当前环境没有第二台已配对设备或无法自动化真实远端借图，明确记录“真实跨设备借图未验证”，并给出借用端发起一张图片请求的人工验证步骤；不得把安装成功当成端到端成功。

- [ ] **步骤 5：Commit 与交付**

```bash
git add README.md
git commit -m "docs: document companion image shim"
```

整理交付报告：改了什么、测试命令与实际结果、插件安装状态、显示元数据检查范围、真实链路是否验证以及剩余限制。