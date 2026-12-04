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

## 内置预设：三步闸门

装完插件、重启 DSH，会话的**预设选择**里就会多一项 **「三步闸门」**（副标题：先澄清、再框架、后工具方案；信息不足必先提问，不臆造）。选中它，这个会话就按下面的顺序走：

1. **阶段 A · 澄清**：任务描述里有关键缺口（目标/验收、对象、环境、输入、输出、约束、权限、与已知事实冲突）时，先提问不干活；一次最多 3 问、每问带选项与默认值，答完先复述【共识】。
2. **阶段 B · 框架**：目标、范围（含不做清单）、编号步骤、验收判据、假设与风险。
3. **阶段 C · 工具方案**：「步骤 | 工具 | 关键参数 | 成功判据 | 失败回退」表，工具名必须真实存在。
4. **阶段 D · 执行**：只在 A/B/C 都给出后才开工；偏离框架要说明并补修订。

外加三条硬规则：信息不足只提问或标假设，不编造事实/路径/版本/报错/API/数据；占位符 `[待填]` 原样保留；用户说「别问，直接做」时用三行【假设代替澄清】开头继续，不拿提问卡住任务。

预设的子树是官方 `standard` 预设的原样拷贝（persona、工具、压缩、委派、plan mode 全在），只把 persona 换成闸门文本——见 [cordis.patch.yml](cordis.patch.yml) 里的 `preset-step-gate` 行。子插件清单按 DSH 0.2.2-rc.5 对齐，DSH 换版本后 `verify/preset-smoke.mjs` 会报出缺失的子插件。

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
