# 模型共享图片输入伴随插件设计

- 日期：2026-12-29
- 状态：已实现；安装激活与真实跨设备借图待在交付环境验证
- 适用运行环境：DSH 0.3.0-rc.5（Desktop profile）与 ds-harness-remote 0.6.13

## 意图与背景

ds-harness-remote 已经具备跨设备借用模型时的图片协议：借用端通过 `model.share.attach` 把图片字节交给借出端，借用端把消息中的图片引用改写成 `${streamId}:${原附件 id}`，借出端 `ModelShareHost` 在内存里按流暂存图片，并在 `model.share.open` 后把 `options.attachments` 传给 `llm.stream`。当前借出端 DSH 0.3.0-rc.5 的 LLM 运行时不识别这个请求级附件对象，因此 remote 的 `supportsImages()` 返回 false，共享模型目录会过滤掉 image 模态，借图请求被拒绝。

我只需要让自己的借出端机器获得识图能力，不对 remote 提交上游改动，也不修改 DSH 核心文件或 `app.asar`。本仓库交付一个独立伴随插件，在插件运行时补齐这条链路。

## 目标、非目标与反目标

目标：

- 安装 `dsh-model-share-images` 后，借出端共享模型目录可以声明 `image` 模态，并接受远端借图请求。
- 借用图片的读取严格限定在对应请求流内；不同流、本机调用之间不能互相解析图片。
- 插件卸载或 DSH 不满足结构假设时自动退回文本能力，不破坏本机图片功能。
- 不修改 DSH 安装目录、`app.asar`、remote 插件包或 profile 手写配置；通过 DSH 插件管理安装。

非目标：

- 不向 ds-harness-remote 上游提交 PR，也不 fork/修改 remote 包。
- 不提供客户端 UI、配置页或跨版本兼容承诺。
- 不支持非图片附件（文件）的跨设备读取。

反目标：

- 不把借用图片写入本机附件库或持久缓存。
- 不为了让门控通过而伪造图片能力，却让 Provider 读不到图。
- 不在无法确认隔离语义时继续声明图片能力。

## 关键约束与既有事实

- remote 0.6.13 的 `ModelShareHost.supportsImages()` 要求 `llm.supportsRequestAttachments === true` 且 `llm.deriveRequestImage` 是函数（`dist/index.js` 106887-106889 行）。
- `ModelShareHost.buildRequestAttachments()` 构造请求级附件对象：`readImageRequest()` 从当前流的 `images` Map 取字节并调用 `llm.deriveRequestImage`，`imageHostPath()` 固定返回 `undefined`（106895-106932 行）。
- remote 0.6.13 通过 `this.llm.stream(options)` 发起借出调用，`options.attachments` 是请求级对象（106951-106967 行）；借用端把引用改写为 `${streamId}:${ref.attachmentId}`（108691-108694 行），与借出端暂存键一致。
- DSH 0.3.0-rc.5 的 `GenerateOptions` 还没有 `attachments` 字段，LLM 服务也没有上述两个能力成员；但 Provider 在每次调用时用 `ctx.get('attachments')` 取全局附件服务，并调用 `readImageRequest(ref, target, signal)`（`dsh-llm-deepseek/src/host.ts` 76 行；`dsh-llm-pi-ai/src/index.ts` 301 行）。
- 全局附件服务由 `dsh-attachment-local` 的 `LocalAttachmentStore` 提供；其实例上有可复用的私有运行时方法 `requestVersion(ref, target, stored, signal)`，可在给定 `StoredImageAttachment` 时直接编码请求图片（`src/index.ts` 281-313 行）。
- Cordis 的 `ctx.get()` 返回可追踪代理；代理的 `Symbol.for('cordis.original')` 属性指向原始服务实例，符合 `Service` 机制（`cordis/src/utils.ts` 173-228 行）。

## 实现方案

曾考虑的路线：

1. **恢复 remote 旧版全局附件桥接**：在 remote 包里重新引入按流 id 登记的内存表和全局包装。它需要改 remote 包，并且无法回答“某一读图调用属于哪条流”；不选。
2. **给 DSH 核心补请求级附件接口**：上游方向正确，但要改 `app.asar` 或自维护 DSH fork，分发与升级成本高，且用户只要求外挂；不选。
3. **独立伴随插件 + 请求作用域垫片（采用）**：伴随插件读取 remote 已经传入的 `options.attachments`，用 `AsyncLocalStorage` 把该请求作用域绑定到当前模型流，并包装全局附件服务的读图入口按作用域分流；插件同时补齐 capability 与图片派生函数。不改任何外部包文件，远端协议也不用变。

推荐并采用第 3 条。它把隔离键交给 remote 现成的请求级对象，避免解析 `${streamId}:...` 或另建全局登记表；本机调用没有 `options.attachments`，路径完全不变。

### 组件与数据流

```text
remote ModelShareHost
  ├─ supportsImages() ── 看到插件补上的 llm.supportsRequestAttachments/deriveRequestImage
  └─ llm.stream({…, attachments: requestScope})
        │
        ▼
  [插件] llm.stream 包装：进入 AsyncLocalStorage(requestScope)
        │
        ▼
  dsh-llm 适配器 → prepareImages → ctx.attachments.readImageRequest(ref, target, signal)
        │
        ▼
  [插件] 附件服务包装：ALS 中命中 requestScope → requestScope.readImageRequest
        │
        ▼
  remote 按 streamId:原id 查 images Map → llm.deriveRequestImage（插件实现）
        │
        ▼
  复用 dsh-attachment-local 的 requestVersion 编码 → 返回 RequestImageAttachment
```

### 插件安装形态

- Host-only 插件包，`package.json`：`name: dsh-model-share-images`、`version: 0.1.0`、`private: true`、`type: module`、`exports` 提供 `.`、`./locale/*.json`、`./icon`，`dsh.bundle.patch` 指向 `cordis.patch.yml`。`engines.dsh` 声明 `^0.3.0-rc.5`。
- `cordis.patch.yml` 插入一行插件（id 与包名一致）。
- `index.js` 导出 `apply(ctx, config)` 与 `inject = ['llm', 'attachments']`；不提供客户端代码。
- 展示资源：`locale/en.json`、`locale/zh.json`，中英文标题与描述说明能力、使用位置和限制；README 作为详情页说明；原创建 SVGs 图标，不引用外部资源。
- 无需构建步骤，运行代码直接是 Node ESM；测试使用 Node 内置测试运行器。

### 垫片生命周期

1. `apply` 通过 `ctx.get('llm')` 与 `ctx.get('attachments')` 取得服务，并用 `Symbol.for('cordis.original')` 拆出原始实例（Cordis 代理会按需重新包装方法）。
2. 在 `ctx.effect()` 内安装垫片，返回清理函数；卸载时按“仍是我安装的版本才恢复”的原则还原，避免覆盖之后安装的其他垫片。
3. 安装前做结构自检：`llm.stream`、`attachments.readImageRequest`、`attachments.imageHostPath`、附件后端原型上的 `requestVersion` 与非空的 `requestImageResizePolicy`（对象）。缺少任一关键项时只记录警告并保持未安装状态：不声明图片能力，remote 自动退回文本。压缩器（`compression.run`）不是必需项，缺失时退回内联执行。
4. 若运行环境已原生具备 `llm.supportsRequestAttachments === true` 与 `llm.deriveRequestImage`，则不覆盖原生实现，保持观察（插件对 0.3.x 生效，0.4+ 预期由 DSH 自己提供）。

### 能力补齐与图片派生

- 在原始 llm 实例上补 `supportsRequestAttachments = true`，并补 `deriveRequestImage({ref, data}, target, signal)`。
- `deriveRequestImage` 不自己实现图像编码算法：临时构造一个只用于本次派生的附件后端视图（同一 `requestImageResizePolicy`；存在 `compression.run` 时复用压缩器，否则内联执行；`cacheRoot` 指向 `mkdtemp` 出的系统临时目录，`requestInflight` 用新的 Map，`readImage` 不可用），调用原始原型上的 `requestVersion(ref, target, {ref, data}, signal)`；清理前先等待 `view.requestInflight` 中仍在途的操作 settle，再删除临时目录。
- 这样得到的 `RequestImageAttachment` 与本地附件服务生成的结构、尺寸、字节上限策略一致；借用图片的原始字节只在 remote 的请求内存中，派生编码只短暂落在进程独占的临时目录并在返回前删除。
- 若无法调用 `requestVersion`，安装阶段就判为不支持，避免出现“声明了能力但派生永远失败”。

### 请求作用域隔离

- 包装原始 `llm.stream`：仅当 `options.attachments` 存在且带有可调用的 `readImageRequest` 时，在该调用的整个异步迭代生命周期内建立 `AsyncLocalStorage` 作用域；没有该字段时在无请求作用域（退出 ALS）下调用，避免外层借出流作用域内的嵌套调用继承作用域，作用域内嵌套流始终走本机路径。
- 包装原始附件服务的 `readImageRequest(ref, target, signal)` 与 `imageHostPath(ref)`：ALS 中存在作用域时完全委托给作用域对象（不做本机回退）；否则调用原方法。
- 作用域内的 `readImageRequest` 由 remote 实现，未知 ref 会抛 `ATTACHMENT_NOT_FOUND`；作用域内 `imageHostPath` 返回 `undefined`，借用图片不会获得本机路径。
- 包装后的流迭代器把 `next/return/throw` 都放在同一个 ALS 作用域内执行；作用域在流结束、取消或异常时随迭代器生命周期消失，不发全局登记表，不跨并发流共享。
- 不包装 `fileHostPath`、不拦截 `readImage` 等其他附件方法；它们保持本机语义。

### 错误处理与可观测性

- 结构自检失败：`ctx.logger.warn` 记录缺少的具体成员和原因；不声明能力。
- 作用域内读图失败：由 remote 请求级对象抛出的 AttachmentError/Llm 失败沿现有流协议终止该次调用，不吞错、不污染本机附件服务。
- 每流不缓存派生结果到持久层；派生临时目录在成功、失败或取消时都先等待在途写入 settle 再清理，清理失败记录警告。
- 不新增 UI；结构自检失败或主动让位时会记录原因，成功安装与卸载本身不输出日志。

## 留给建造者的决定

- 文件布局：`index.js` + `src/shim.js`（可测试的纯垫片逻辑）+ `test/*.test.js`，保持零运行时依赖。
- 内部分隔类型与自检的具体断言写法，以测试覆盖为准。
- 图标与文案的视觉细节，遵守 dsh-doc 的展示资源要求。

## 验证计划

1. 单元/集成测试（Node 内置 `node:test`）：
   - 作用域内读图只走 `options.attachments`，不回退本机；无作用域（包括借出流内嵌套的无附件流）时本机路径不变；
   - 两个并发流各自图片不串流，流结束/取消后作用域不可再用；
   - `deriveRequestImage` 在模拟的 `requestVersion` 后端上返回传入字节与尺寸，临时目录在成功、失败与中途 abort（等待在途写入 settle 后）均被清理（真实 `LocalAttachmentStore` 编码器不在单元测试覆盖范围，见下一条）；
   - 缺少关键内部方法时安装被拒绝且没有任何能力声明；卸载后原始成员恢复。
2. 真实附件后端校验（`scripts/real-backend-check.mjs`）：在 Electron 运行时加载真实 `LocalAttachmentStore` 编码器与真实 `LlmRuntime`，用 mock `LlmAdapter` 与模拟的请求级对象验证借用图派生（32x32 PNG 派生为 16x16 webp、68 字节）、无作用域 `imageHostPath` 返回非空字符串路径、临时目录清理、插件 dispose 后成员恢复；成功输出 `real backend probe ok`。该脚本只覆盖真实附件后端与 LLM 运行时路径，不等于真实跨设备借图；需显式运行，不被 `node --test` 默认发现。
3. Cordis 集成测试（`scripts/cordis-integration.mjs`）：用真实 Cordis 上下文与模拟的请求级对象，验证服务代理下方法包装生效、ALS 跨异步迭代保持、卸载后附件方法与 derive 包装恢复为原始成员。
4. 安装验证：通过 `plugin_manager` 安装本地目录，确认返回 `application: applied`、插件行激活、展示元数据可读。
5. 真实链路验证：借出端启动后，用借用端（或在无法进行跨设备验证时，至少通过模拟 `ModelShareHost` 请求形状的集成测试）发起包含图片的请求，确认共享目录出现 image 模态、Provider 收到图片并能在流结束后清理。若缺少第二台设备或无法自动化真实远端借用，将如实说明未验证项，不把安装成功当成端到端成功。上述 `real-backend-check.mjs` 只验证借出端真实附件后端与 LLM 运行时路径，不等于真实跨设备借图。
6. DSH 升级复核：记录版本与内部结构假设；升级后若结构变化，插件应自动不声明能力并要求重新核对。
