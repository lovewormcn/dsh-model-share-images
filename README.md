# dsh-model-share-images

`ds-harness-remote` 模型共享的 DSH 伴随插件（Host-only bundle）：在**借出端**补齐请求级图片附件路径，让通过 `ds-harness-remote` 共享的模型能够接收借用端发来的图片。通过插件级运行时垫片实现，不修改 DSH 核心文件、`app.asar`、remote 包或手写 profile 配置，也不引入运行时依赖。

## 用途与边界

- 让借出端 remote 的 `supportsImages()` 看到图片能力（`llm.supportsRequestAttachments` + `llm.deriveRequestImage`），共享模型目录因此可声明 `image` 模态并接受借图请求。
- 仅当调用带 `options.attachments`（remote 注入的请求级附件对象）时，把该次 `llm.stream` 的生命周期绑定到 `AsyncLocalStorage` 作用域，并将作用域内 `attachments.readImageRequest` / `imageHostPath` 导流到 remote 的请求对象；无作用域的本机调用保持原路径。
- 不提供 UI 或配置项；不改变 remote 协议；不提升模型本身的视觉能力；不写入本机附件库或持久缓存。

## 安装与启用

安装目标：DSH `0.4.0-rc.1` / `0.4.0-rc.2`（Desktop profile）+ `ds-harness-remote` `0.6.13`。

本仓库公开在 GitHub：<https://github.com/lovewormcn/dsh-model-share-images>。先获取插件（二选一）：

```powershell
git clone https://github.com/lovewormcn/dsh-model-share-images.git
```

或者从仓库页面下载 ZIP 并解压。后续步骤中的“本目录”即包含 `package.json` 与 `cordis.patch.yml` 的包根目录。

1. 在 DSH 打开 **Plugins** → **Add plugin**，选择本仓库目录的绝对路径（本目录即 bundle 包根，含 `package.json` / `cordis.patch.yml`）。
2. 或者调用 `plugin_manager` 的 `install_bundle`，`target` 为本目录绝对路径。该操作需要审批（或 Full access）；本包没有依赖和构建脚本，正常不会出现 `pendingBuilds`。
3. 安装结果里确认 `application: applied`、`warnings` 为空，并在 Plugins 页确认插件行「共享模型图片输入 / Model Share Images」已启用。若安装的是本地目录，后续文件变更后可用 `set_plugin` 对该行设 `enabled: true` 触发重组/重载。

不要手工改 profile 的 `package.json` 或 `cordis.patch.yml`，也不要把本目录内容复制进 profile。

## 启用后如何观察

- **Plugins 页**：出现插件行「共享模型图片输入」（英文 locale：Model Share Images），带本包 `icon.svg` 图标；详情页为本文 README。
- **模型目录**：在借出端 `ds-harness-remote` 开启模型共享后，自身元数据已声明 `image` 的共享模型可在目录中出现 `image` 模态；借用端配对后的模型列表应能看到该能力并可发送图片。插件只补齐请求级图片通道，不提升纯文本模型的视觉能力，未声明 `image` 的模型不会因插件出现图片能力。
- **日志**：垫片成功安装时不额外打印成功日志；结构自检不通过时会记录 `dsh-model-share-images` 警告/原因（见下）。若 DSH 已原生提供请求级图片附件能力，插件会主动让位（`native-support`），不覆盖原生实现。

## 关闭与回退

在 Plugins 页关掉本插件（或用 `plugin_manager` 的 `set_plugin` 设 `enabled: false`，或卸载）后，`ctx.effect` 的清理函数会还原垫片安装的成员（仅还原仍由本插件包装的成员，不覆盖后来者）。此时 `llm.supportsRequestAttachments` 回到安装前状态，remote 的 `supportsImages()` 返回 false，共享模型退回纯文本；本机图片功能不受影响。上述还原行为仅适用于插件实际安装垫片的 DSH 0.4.0-rc.1 环境；`llm.supportsRequestAttachments` 是单所有者能力声明，若后来者改动同一布尔值，卸载不保证保留后来者的设置。

## 图片的作用域与生命周期

- 借用图片字节只由 remote 在内存中按流暂存；垫片只在对应 `llm.stream` 的异步迭代作用域内读取它，不跨流、不跨并发请求共享。
- 流正常结束、取消或出错后，作用域随迭代器生命周期消失，remote 释放该流暂存的图片内存。
- `deriveRequestImage` 编码借用图片时仅使用操作系统临时目录下的 `dsh-model-share-images-*` 目录；正常结束或异常失败时都会尝试删除，清理失败会在日志中记录警告。不写入本机附件库或持久缓存。作用域内 `imageHostPath` 返回 `undefined`，借用图片不会获得本机路径。
- 本机调用（无 `options.attachments`）不走垫片导流，行为不变。

## 兼容版本

| 组件 | 版本 |
|---|---|
| DSH | `0.4.0-rc.1`、`0.4.0-rc.2`（Desktop profile）；`package.json` 声明 `engines.dsh: ^0.4.0-rc.1`（该范围同时覆盖 0.4.x 预发布，包含 rc.2） |
| ds-harness-remote | `0.6.13` |

本包没有运行时依赖、没有构建步骤；需要 Node ESM 与 Cordis 插件运行时。

## DSH 升级后需要重新核对的内部接口

本插件依赖以下未作为公开 API 承诺的内部结构；升级 DSH（或 remote）后请逐项复核：

1. **`llm.stream(options)` 的 `options.attachments`**：remote 通过该字段传入请求级附件对象（含 `readImageRequest`、`imageHostPath`）。垫片仅在它存在且带可调用的 `readImageRequest` 时建立作用域。
2. **`llm.supportsRequestAttachments` 与 `llm.deriveRequestImage`**：remote `ModelShareHost.supportsImages()` 要求前者为 `true`、后者为函数；两者也是垫片补齐的能力成员。若 DSH 原生两者齐备，插件不再安装。
3. **`ctx.attachments.readImageRequest(ref, target, signal)` 与 `imageHostPath(ref)`**：Provider 与借图路径的读图入口，也是垫片的导流点。
4. **附件后端（`LocalAttachmentStore`）的 `requestVersion(ref, target, stored, signal)` 与 `requestImageResizePolicy`**：编码借用图片和尺寸/字节策略的来源；`compression.run` 存在时复用，缺失时退化为内联执行。任一必需成员缺失时垫片拒绝安装并保持未声明图片能力（fail-closed），只记录原因。
5. **Cordis 服务代理的 `Symbol.for('cordis.original')`**：`ctx.get()` 返回代理，垫片据此拆出原始服务实例并在其上包装方法。

升级后若结构不匹配，插件会停在未安装状态，借出端退回文本；这时应核对上述接口、更新测试与代码后再启用。

## 验证范围与未验证项

已通过（本地自动化）：

```powershell
node --test --test-isolation=none test/shim.test.js test/bundle.test.js
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH 安装目录>\DeepSeek Harness.exe' scripts/cordis-integration.mjs
if ($LASTEXITCODE -ne 0) { throw "cordis integration failed (exit $LASTEXITCODE)" }
& '<DSH 安装目录>\DeepSeek Harness.exe' scripts/real-backend-check.mjs
if ($LASTEXITCODE -ne 0) { throw "real backend check failed (exit $LASTEXITCODE)" }
```

两个 Electron 脚本默认使用上述本机 Cordis 入口，可用 `$env:DSH_CORDIS_ENTRY='<Cordis lib/index.js 绝对路径>'` 覆盖；脚本失败会设置非零退出码，上面的 `if ($LASTEXITCODE -ne 0)` 在 PowerShell 中会显式报错（也可用 `Start-Process -Wait -PassThru` 检查退出码）。

- 单元与清单/资源测试：24 项通过（作用域隔离与嵌套无作用域流回退、并发流、取消/出错后不泄漏、临时目录清理、派生 abort 时等待在途写入后清理、resize 策略缺失 fail-closed、卸载还原、Cordis 代理拆包等）。其中 `deriveRequestImage` 用模拟的 `requestVersion` 后端验证传入字节与临时目录清理，并非真实附件编码器。
- Cordis 集成脚本（真实 Cordis `Context`/`Service` 与模拟服务）：通过（`cordis integration ok`），验证代理下方法包装生效、ALS 跨异步迭代保持、卸载还原；卸载后断言附件方法与 derive 包装已移除且原始引用恢复。
- 真实附件后端校验脚本（真实 `LocalAttachmentStore` 编码器 + 真实 `LlmRuntime` + mock adapter，Electron 运行时）：通过（`real backend probe ok`，exit 0）。借用图 32x32 PNG 派生为 16x16 webp、68 字节；无作用域 `imageHostPath` 返回非空字符串路径；临时目录已清理；插件 dispose 后成员恢复。该脚本只验证借出端真实附件后端与 LLM 运行时路径，不等于真实跨设备借图；脚本需显式运行，不被 `node --test` 默认发现。

未验证（交付环境缺少条件）：

- 通过 `plugin_manager install_bundle` / Plugins → Add plugin 的实际安装与激活：本次交付未完成实际安装与激活验证（需要 profile 写权限/审批），未做运行时/页面检查。
- Plugins 页展示元数据（中英文标题、描述）与图标渲染。
- **真实跨设备借图**：本次交付没有使用第二台已配对设备，也没有自动化真实远端借图，因此未验证；安装成功不等于端到端成功。
- 真实 DSH 原生能力路径（插件自动让位）：0.4.0-rc.1 的 DSH 包中仍未提供 `llm.supportsRequestAttachments` / `llm.deriveRequestImage`，因此该让位分支尚未在真实原生环境触发，只由单元测试的模拟原生能力覆盖。

### 借用端人工验证步骤（安装并启用插件后）

1. 在借出端 Plugins 页确认本插件行已启用；在 `ds-harness-remote` 中共享模型，确认共享模型目录出现 `image` 模态。
2. 在另一台已配对的借用端设备上刷新模型列表，确认该共享模型带图片能力；选择它并发送一条包含图片的消息。
3. 预期：借出端模型收到图片并正常回复；借出端 DSH 日志没有 `dsh-model-share-images` 自检警告；请求结束后本机附件库没有新增借用图片记录，且临时目录没有残留 `dsh-model-share-images-*`。
4. 反向检查：在借出端禁用本插件，借用端模型列表不再声明图片模态，带图请求被拒绝或退回文本；纯文本请求仍正常。

## 许可证

本仓库采用 [MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/the-shop/mitnc/blob/main/versions/MITNC-1.0/LICENSE)，协议全文见 [LICENSE](LICENSE)。

它在 MIT 式宽松授权的基础上，明确将 Anthropic, PBC 及其关联方排除在授权范围之外；`MITNC-1.0` 是源代码可用（source-available）协议，不是 OSI 认可的开源许可证。商业使用、修改、分发、再许可对非 Excluded Party 仍然免费。
