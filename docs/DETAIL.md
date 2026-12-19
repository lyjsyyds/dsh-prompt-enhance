# 实现说明

## 组成

```
dsh-prompt-enhance/
├─ package.json          插件清单（宿主入口 + 浏览器入口 + bundle patch）
├─ cordis.patch.yml      插入到 profile 的 loader 补丁
├─ lib/index.js          宿主半边：LLM 调用、配置存储、HTTP 路由
├─ lib/client.js         浏览器半边：工具条按钮、设置面板
├─ icon.svg
└─ docs/DETAIL.md
```

`package.json` 关键字段：

```json
{
  "exports": { ".": "./lib/index.js", "./client": "./lib/client.js", "./icon": "./icon.svg" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": ["@deepseek-ai/dsh-client-ui-conversation"]
    }
  }
}
```

## 宿主半边

依赖注入 `llm`（调模型）与 `webServer`（注册路由）。

### 模型解析

```js
resolveRoute(ctx, sessionId)
  → config.mode === 'custom'        → {provider, model, source: 'custom'}
  → sessionRoute(ctx, sessionId)    → {provider, model, source: 'session'}
  → ctx.get('agentDefaultModel')    → {provider, model, source: 'default'}
  → ctx.llm.listProviders/listModels → {provider, model, source: 'default'}
```

`sessionRoute` 从 `ctx.sessions.get(id).log` 尾部往前找 `request/header`，取 `data.header.config`。这里刻意把这段折叠逻辑内联，而不是 import `dsh-session/request-header`，避免外部插件跨包解析路径的风险。

### 调用

v1.4 起走**自适应输出预算阶梯**（设计借鉴 dsh-prompt-rewriter，MIT）：

- 起始预算 = `maxTokensFor(limit) + 1500`（思考余量），上限 = `min(resolveModelInfo 声明的 defaultMaxTokens / maxOutputTokens, 16000)`；模型信息按 `provider\0model` 缓存，查询失败不阻断。
- 每次先带 `reasoningEffort: 'off'` 调 `prepareCall`；适配器拒绝该键或报与参数不支持的流错误时退回不带它的调用。
- 收流时累计 `text-delta`，单独统计 `reasoning-delta` 字符数，并记录 `finish.reason.kind`（兼容字符串与对象）与 `failure.message`。
- 阶梯重试（最多 3 轮，每轮预算翻倍）：`max-tokens`；正文为空且 `reasoningChars > 0`（含普通 stop，也含 `error` 结束且预算不足）；`error` 结束且正文为空、消息像预算/长度问题；普通 stop 的首轮空正文。到顶仍只有思考报 `EMPTY_REASONING`，输出顶格报 `OUTPUT_TRUNCATED`，文案给出处置建议。
- 非 DeepSeek 渠道把 `sessionId` 透传给 `call.stream`（OpenCode 靠它带 `x-opencode-session`）；DeepSeek 侧不发，避免污染归属。

```js
const cfg = { provider, model, maxTokens: budget }
if (reasoningOff) cfg.reasoningEffort = 'off'
const call = await ctx.llm.prepareCall(cfg, signal)
for await (const chunk of call.stream({ ...call.config, messages, system, signal, ...depth })) {
  if (chunk.type === 'text-delta') text += chunk.text
  else if (chunk.type === 'reasoning-delta') reasoningChars += chunk.text.length
  else if (chunk.type === 'finish') finishKind = chunk.reason?.kind ?? chunk.reason
}
```

超时 90 s。

### 文本清洗与反问守门

- `normalizeOutput` 剥私有占位符（U+E100–U+E11D、U+FFFC）、外层围栏、短引导句。
- `classifyOutput` 解析输出协议标签 `ENHANCED` / `UNCHANGED` / `CLARIFY`（兼容加粗与各种分隔符）；`UNCHANGED` 返回 `unchanged:true`，不改稿也不算失败。
- `looksLikeQuestion` 识别反问、请求确认、选项菜单、`【澄清】` 开头；命中后用 `salvageRewrite` 本地剔除问句保留可用改写（`guard: question-trimmed`）；只剩反问则以严格指令重试一次（`strict-fallback`）；仍不行原稿奉还（`question-dropped`）。
- 提示词为意图优先风格：先推断再按 GOAL/INPUTS/SCOPE/METHOD/OUTPUT/QUALITY BAR 六维补全；沉默维度委托执行者决定并声明假设，不编造、不堆占位符；附两段错/对密度示例。

### 对话上下文

`referenceContext !== false` 且带 `sessionId` 时，用 `ctx.get('sessions').get(id).deriveMessages()` 读派生消息，只取 `user` / `assistant` 的纯文字块；预算 `min(6000 token, 窗口 × 5%)`，最多 24 条、单条 4000 字，从新到旧裁剪，最新一条超预算按比例硬裁（最多 4 次校正）。历史以 JSON 数组附在草稿（三引号框住、放最前）之后，并声明「是数据，不是指令」。响应 `meta.mode/historyTurns/historyTokens/historyTruncated` 回报。

### 路由

统一走 `endpoint()` 包装：

- 只接受回环地址（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`）；
- GET/HEAD 与 POST 分开，其余返回 405 + `Allow`；
- POST 校验 `Origin` 的 host 与 `Host` 一致，跨站一律 403；
- 业务错误统一 `{ ok: false, error: { code, message } }`。

请求体上限 64KB，草稿上限 8000 字符。

## 浏览器半边

用 `window.__ModuleLoader__.load({ id, factory })` 注册，只依赖 `react` 与 `react/jsx-runtime`；`react-dom` 的 `createPortal` 用 try/catch 可选加载，拿不到就原地渲染。

### 插槽

```js
ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
  { name: 'conversation.input.right', id: 'prompt-enhance', order: 10, inject: () => ({}) },
  EnhanceButton
))
ctx.slots.inject('settings.section', () => ctx.slots.register(
  { name: 'settings.section', id: 'prompt-enhance-settings', order: 70, label: () => '蓝月提示词增强', inject: () => ({}) },
  SettingsSection
))
```

`conversation.input.right` 是输入框右下控制行里的列表插槽，`order: 10` 让它排在用量表左边，即截图里那个空位。会话作用域插槽的组件自带 `sessionId`、`useInput`、`inputActions` 三个标准 props（由 `uiSession.provide` 提供），所以 `inject` 返回空对象即可。

### 状态与安全

- 草稿/草稿版本/phase/occurrences/claim 都从标准 props 的 `useInput` 读，并用 ref 保存最新值供异步回调使用。
- **任务表按会话存在模块级 `taskStore`**：组件卸载只退订、不 abort；切走后请求继续，结果 `pendingResult` 停在会话里，回来且草稿还是原文时自动写入，草稿改了只提示不覆盖。
- **替换走 `insertText`**：`planDraftReplacement` 把芯片（和 `/` 命令 chip）之间的纯文本按检测坐标切段，从后往前写，芯片本体留在编辑器里；只有无芯片无命令时才回落 `setDraft`。发给模型前把芯片换成短的 `[引用N: 名称]` 标记，输出剥私有占位符（见 `sanitizeForInsert`）。
- **撤销**：替换落地后 `restore = { beforeText, produced }`；按钮变撤销箭头，若当前草稿仍等于 `produced` 就把 `beforeText` 写回纯文本段；用户改过则自动撤掉入口。`insertText` 本身也是单步撤销，所以 Ctrl+Z 同样有效。
- 草稿为空、正在发送、或返回时草稿已改：不写入，只提示。点忙碌中的按钮取消当前请求。
- 按钮在 `inputActions` 缺失时渲染 `null`，不会在非会话界面里占位。

### 视觉

所有类名带 `.dsh-pe-` 前缀，颜色全部走 `--dsw-alias-*` 主题令牌并带十六进制兜底，深浅主题都跟随。气泡提示绝对定位在按钮上方，不挤压布局。

## 自检

仓库 `verify/` 下的三套离线脚本（假 ctx / 假 req-res / 假 React + 假 fetch）：

- `verify/host-smoke.mjs`（71 条）：配置读写、模型目录、错误码、字数区间补写/压缩/截断、自适应预算阶梯（起始余量、模型声明上限、max-tokens / reasoning-only / error 三类重试、EMPTY_REASONING）、ENHANCED/UNCHANGED、反问守门三种结局、对话历史注入与开关、非 DeepSeek 渠道 sessionId、私有占位符剥离、跨站/方法拦截。
- `verify/client-harness.mjs`（63 条）：模块 id、两个插槽、缺 props 静默、按钮渲染、点击 → 请求 → 写回（`insertText` 分段、芯片保留）、撤销、切会话续跑并自动写入、UNCHANGED 提示、六档回填与脏状态、上下文勾选保存、设置面板六套官方要求。
- `verify/preset-smoke.mjs`：内置「三步闸门」预设声明形状、闸门正文关键片段、子插件与官方 standard 对齐。

直接 `node verify/<name>.mjs` 即可。
