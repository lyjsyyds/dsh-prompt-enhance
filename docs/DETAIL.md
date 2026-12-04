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

```js
const call = await ctx.llm.prepareCall({ provider, model, maxTokens: 2048 }, signal)
for await (const chunk of call.stream({ ...call.config, messages, system, signal })) {
  if (chunk.type === 'text-delta') text += chunk.text
}
```

`stream` 的 controls 必须与 `prepareCall` 的 config 相等（宿主会校验），所以用 `...call.config` 展开。超时 60s，返回空文本或 `finish.reason === 'error'` 都按失败处理（502）。

### 文本清洗

模型偶尔会把整段包在 ```` ```markdown ```` 里，或在开头加一句「增强后的提示词：」。`cleanOutput` 只剥这两种外壳，其余原样保留；清洗后若与原文完全一致，视为失败而不是覆盖。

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

- 草稿取自 `useInput(s => s.draft)`；`phase !== 'plain'`（正在发送）时拒绝执行。
- 请求发出前记下原文；返回后若 `draftRef.current` 已经变了，直接放弃写入，避免覆盖用户刚敲的内容。
- 写入只用 `inputActions.setDraft(text)`，不进撤销栈以外的任何通道，也不触发发送。
- 按钮在 `inputActions` 缺失时渲染 `null`，不会在非会话界面里占位。

### 视觉

所有类名带 `.dsh-pe-` 前缀，颜色全部走 `--dsw-alias-*` 主题令牌并带十六进制兜底，深浅主题都跟随。气泡提示绝对定位在按钮上方，不挤压布局。

## 自检

`_verify/host-smoke.mjs`：假 `ctx`（inject/effect/get/logger/sessions/llm）+ 假 `req`/`res`，覆盖配置读写、模型目录、四类错误码、模型解析优先级、围栏清洗、跨站拦截、方法拦截。

`_verify/client-harness.mjs`：`vm` 里跑 `lib/client.js`，假 `window.__ModuleLoader__`、假 React（hook 槽按组件实例记账、首轮执行 effect）、假 `fetch`，覆盖模块 id、两个插槽的 name/id/order/label、缺 props 静默、按钮渲染、点击 → 请求 → 回写草稿、右键打开设置、设置面板挂载即拉取配置与模型。

两者都在仓库外运行时也可直接 `node` 执行（脚本用绝对路径指向 `lib/`）。
