# 蓝月提示词增强

DSH Web 客户端插件：在输入框工具条上放一个小按钮，左键把你**还没发出去**的草稿交给 AI 重写成更完整、更可执行的提示词，右键进入设置页。

```
[+] 工作区内修改 | 计划 | AI 控制电脑 | ✦ 增强 | 5小时 4% 周 9% | DeepSeek V4.1 Flash
```

## 它做什么

- **左键**：读当前会话输入框里的草稿 → 交给增强模型 → 用改写结果**整段替换**草稿。不发送、不写入会话日志、不改系统提示词。
- **右键**：打开增强设置，可选择「跟随会话主模型」或指定任意模型，并可填一段额外的增强要求。
- 改写规则：保留你的语言、事实、路径、命令、报错原文、代码块、URL 与占位符；把你没写清的目标、环境、输入输出、验收标准、边界情况补齐；缺的信息标 `[待填]` 而不是编造；篇幅不超过原文约 2.5 倍且不超过 1200 字。
- 草稿为空、正在发送、或增强期间你又改过草稿时，一律不动你的内容（后者会提示「草稿改过了，没覆盖」）。
- 提示气泡会自己淡出（3.4 秒）；点页面别处、按 Esc、或开始打字都会立刻收起。

## 安装

```bash
# 本机目录方式（开发/自用）
dsh plugin install --path ./dsh-prompt-enhance
```

或在 DSH 插件管理里安装本目录，装完重启 DSH 生效。

依赖：DeepSeek Harness ≥ 0.2.2；插件上半部分跑在宿主（`llm`、`webServer` 服务），下半部分是浏览器模块（`conversation.input.right` 与 `settings.section` 两个插槽）。

## 模型解析顺序

1. 设置里指定了模型 → 用它；
2. 否则读当前会话最近一条 `request/header` 的模型（即「跟随会话主模型」）；
3. 会话里还没有请求头 → 部署默认模型；
4. 全都没有 → 模型目录第一个可用项。

响应里的 `meta.source` 会告诉你这次走的是哪一条（`custom` / `session` / `default`）。

## 配置

设置页保存到 `$DSH_HOME/prompt-enhance.json`：

```json
{
  "version": 1,
  "mode": "session",
  "provider": "",
  "model": "",
  "extraInstruction": ""
}
```

`mode` 为 `session` 时忽略 provider/model。删掉该文件即回到默认。

## 接口

宿主侧注册 4 条只对本机回环开放的路由（同一 Host 校验，跨站 POST 一律 403）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/dsh-prompt-enhance/config` | 读配置 |
| POST | `/api/dsh-prompt-enhance/config` | 写配置（指定模型时必须同时给 provider 与 model） |
| GET | `/api/dsh-prompt-enhance/models` | 模型目录 + 当前解析结果 |
| POST | `/api/dsh-prompt-enhance/enhance` | `{sessionId, text}` → `{text, meta}` |

## 开发与自检

```bash
node --check lib/index.js      # 宿主半边
node --check lib/client.js     # 浏览器半边
```

仓库附带的离线自检脚本在 `verify/`（假 ctx / 假 req-res / 假 React + 假 fetch），覆盖 15 项宿主行为与 19 项客户端契约，可不启动 DSH 直接跑。

## 许可

MIT
