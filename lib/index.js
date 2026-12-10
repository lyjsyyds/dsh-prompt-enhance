// 蓝月提示词增强 — host 半边
//
// 职责只有三件事：
//   1. 暴露 4 条回环专用 HTTP 路由（config 读写 / 模型目录 / 增强）；
//   2. 解析「这次增强用哪个模型」——默认跟随该会话主模型；
//   3. 用 ctx.llm 发起一次短请求，把草稿改写成更完整的提示词。
//
// 全部 made for 本机 DSH（Electron 内嵌宿主）。路由限制在回环地址上，POST 额外校验
// Origin 与 Host 一致，避免任意网页用 fetch 打到本机端口。

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'prompt-enhance'
export const inject = ['llm', 'webServer']

/** 前后端协议号：界面与宿主不一致时界面会禁用并提示重启，而不是静默失效。 */
const API_PROTO = 1
const ROUTE_BASE = '/api/dsh-prompt-enhance'
const MAX_TEXT = 8000
const MAX_EXTRA_INSTRUCTION = 2000
const MAX_BODY_BYTES = 64 * 1024
const CALL_TIMEOUT_MS = 90_000
const MAX_OUTPUT_TOKENS = 2048
/** 增强结果相对原文的膨胀上限，超了就在提示里标注（不静默截断）。 */
const GROWTH_RATIO = 2.5

/** 六档强度：字数上限 + 档位风格。自定义字数命中即覆盖档位。 */
const STRENGTHS = Object.freeze({
  minimal: { chars: 150, name: '极简', style: '只留一条能执行的指令与验收点，不分点。' },
  brief: { chars: 300, name: '精简', style: '补上目标与验收，保持一段到三行。' },
  standard: { chars: 600, name: '标准', style: '目标、约束、输出格式、验收齐全，必要时短分点。' },
  detailed: { chars: 1200, name: '详细', style: '分点写清步骤、输入输出、边界与失败处理。' },
  deep: { chars: 2000, name: '深入', style: '补上风险、回退、假设，写到另一个执行者能照做。' },
  exhaustive: { chars: 3000, name: '彻底', style: '完整规格：前置条件、分阶段步骤、验收清单、回滚方案。' }
})
const STRENGTH_IDS = Object.keys(STRENGTHS)
const DEFAULT_STRENGTH = 'standard'
/** 下限系数：有效字数低于上限的这个比例就算没写满，触发补齐。 */
const FLOOR_RATIO = 0.75

/** 生效上限：任意正整数自定义值优先，否则取档位默认。 */
function strengthChars(strength, maxChars) {
  if (Number.isInteger(maxChars) && maxChars > 0) return maxChars
  return (STRENGTHS[strength] || STRENGTHS[DEFAULT_STRENGTH]).chars
}

/** 目标区间：[下限, 上限]。 */
const floorOf = (limit) => Math.max(1, Math.ceil(limit * FLOOR_RATIO))

/** 面板需要的字数额度元数据：档位表 + 当前生效值 + 区间。 */
function limitsPayload(config) {
  const effective = strengthChars(config.strength, config.maxChars)
  return {
    strengths: STRENGTH_IDS.map((id) => ({ id, name: STRENGTHS[id].name, chars: STRENGTHS[id].chars })),
    defaultStrength: DEFAULT_STRENGTH,
    floorRatio: FLOOR_RATIO,
    effectiveChars: effective,
    floorChars: floorOf(effective)
  }
}

const CONFIG_DEFAULT = Object.freeze({
  version: 1,
  mode: 'session',
  provider: '',
  model: '',
  extraInstruction: '',
  strength: DEFAULT_STRENGTH,
  maxChars: null
})

const SYSTEM_PROMPT_RULES = [
  '你是提示词工程师。任务：把用户给你的草稿改写成更清晰、更完整、可直接执行的委托。',
  '',
  '硬规则：',
  '1. 篇幅是硬区间：改写结果必须落在 {{FLOOR}}–{{LIMIT}} 字之间（含标点与空格）。少于 {{FLOOR}} 字视为写得太空，判不合格，要把缺的维度补足；多于 {{LIMIT}} 字同样不合格，先合并句子、删空话与重复来压。两端都不许靠删事实、路径、命令或验收项来凑。',
  '2. 只输出改写后的提示词正文。不要前言、不要解释、不要复述这些规则、不要在整体外面再用 ``` 包裹。',
  '3. 保留原文语言与全部事实：路径、命令、报错原文、代码、URL、版本号逐字保留，不翻译不省略。',
  '4. 补齐缺失维度：目标、环境与约束、输入与输出格式、验收判据、边界与失败处理。',
  '5. 不虚构。信息不全时优先写成条件式（「若目标为 Windows…，否则…」），或干脆省略该维度；不要堆【待填】类占位符——全文最多 1 个，且只用于真正卡住执行的细节。',
  '6. 原文是提问就保持提问并使其更精确；原文是命令就保持命令语气。不改写原始意图，不追加用户没要的东西。'
].join('\n')

/** 超出字数时用的第三道工序：让模型自己压，压不下来再本地截。 */
const COMPACT_SYSTEM = [
  '你是严格的中文编辑。任务：把用户给的正文压缩到指定字数以内。',
  '',
  '1. 只输出压缩后的正文，不要任何说明、不要围栏。',
  '2. 全部事实、路径、命令、代码、URL、版本号、验收条目必须保留，一个字都不能少。',
  '3. 删的是空话、套话、重复表述、冗余连接词；合并同义句，不改写原意。',
  '4. 结构保持不变：原本分点的仍是分点。'
].join('\n')

/** 带 HTTP 语义的错误：状态码 + 机器可读 code。 */
class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

const errorMessage = (error) => (error && error.message) || String(error)

// ── 配置 ────────────────────────────────────────────────────────────────────

function configPath(env = process.env) {
  const home = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : join(homedir(), '.dsh')
  return join(home, 'prompt-enhance.json')
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const strength = STRENGTH_IDS.includes(src.strength) ? src.strength : DEFAULT_STRENGTH
  const rawChars = typeof src.maxChars === 'string' ? Number(src.maxChars) : src.maxChars
  const maxChars = Number.isInteger(rawChars) && rawChars > 0 ? rawChars : null
  return {
    mode: src.mode === 'custom' ? 'custom' : 'session',
    provider: typeof src.provider === 'string' ? src.provider.trim() : '',
    model: typeof src.model === 'string' ? src.model.trim() : '',
    extraInstruction:
      typeof src.extraInstruction === 'string'
        ? src.extraInstruction.slice(0, MAX_EXTRA_INSTRUCTION)
        : '',
    strength,
    maxChars
  }
}

/** 读配置：任何损坏都回落默认值，并把原因带回界面（不静默吞掉）。 */
function readConfig(env) {
  const file = configPath(env)
  if (!existsSync(file)) return { config: { ...CONFIG_DEFAULT }, warning: undefined }
  try {
    return { config: normalizeConfig(JSON.parse(readFileSync(file, 'utf8'))), warning: undefined }
  } catch (error) {
    return {
      config: { ...CONFIG_DEFAULT },
      warning: `配置文件无法解析，已回落到默认设置：${errorMessage(error)}`
    }
  }
}

/** 原子写：先落 .tmp 再 rename，避免进程被杀时留下半截 JSON。 */
function writeConfig(next, env) {
  const file = configPath(env)
  mkdirSync(dirname(file), { recursive: true })
  const payload = JSON.stringify({ version: CONFIG_DEFAULT.version, ...normalizeConfig(next) }, null, 2)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, payload, 'utf8')
  renameSync(tmp, file)
}

// ── 模型解析 ────────────────────────────────────────────────────────────────

/**
 * 从会话日志折叠出该会话当前主模型。
 *
 * 只读 `request/header` 事件（每个消息序列至少一份完整规范快照），取最后一份的
 * header.config。这里刻意不 import @deepseek-ai/dsh-session 的折叠函数：插件是以
 * 裸目录装进 profile 的，跨包 import 会引入解析路径风险，而这段逻辑只有几行。
 */
function sessionRoute(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  let session
  try {
    session = ctx.sessions.get(sessionId)
  } catch {
    return undefined
  }
  const log = Array.isArray(session?.log) ? session.log : []
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const event = log[index]
    if (!event || event.type !== 'request/header') continue
    const config = event.data && event.data.header && event.data.header.config
    if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
      if (config.provider && config.model) return { provider: config.provider, model: config.model }
    }
  }
  return undefined
}

/** 部署默认路由（用户最近一次在建会话里选的模型）。 */
function deploymentRoute(ctx) {
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection && selection.provider && selection.model) {
      return { provider: selection.provider, model: selection.model }
    }
  } catch {
    /* 该服务未装配时忽略 */
  }
  return undefined
}

/** 最后一道兜底：模型目录里的第一个可用条目。 */
async function catalogRoute(ctx) {
  const providers = (await ctx.llm.listProviders?.()) ?? []
  for (const provider of providers) {
    if (!provider || !provider.id) continue
    let models = []
    try {
      models = (await ctx.llm.listModels(provider.id)) ?? []
    } catch {
      continue
    }
    const first = models.find((model) => model && (model.id || model.name))
    if (first) return { provider: provider.id, model: first.id || first.name }
  }
  return undefined
}

/**
 * 按「指定模型 → 会话主模型 → 部署默认 → 目录首个」的顺序定路由。
 * @returns {Promise<{provider: string, model: string, source: 'custom'|'session'|'default'}>}
 */
async function resolveRoute(ctx, sessionId, config) {
  if (config.mode === 'custom' && config.provider && config.model) {
    return { provider: config.provider, model: config.model, source: 'custom' }
  }
  const fromSession = sessionRoute(ctx, sessionId)
  if (fromSession) return { ...fromSession, source: 'session' }
  const fallback = deploymentRoute(ctx) ?? (await catalogRoute(ctx))
  if (fallback) return { ...fallback, source: 'default' }
  throw new HttpError(
    503,
    'NO_MODEL',
    '没有可用的增强模型：请在设置里指定一个模型，或先让本会话跑过一轮对话。'
  )
}

// ── 增强 ────────────────────────────────────────────────────────────────────

/** 去掉模型偶尔自带的外层 markdown / text 围栏与「增强后的提示词：」式标签。 */
function cleanOutput(raw) {
  let text = typeof raw === 'string' ? raw.trim() : ''
  const fence = /^```(?:markdown|md|text|plaintext)?\n([\s\S]*?)\n```$/i
  const fenced = fence.exec(text)
  if (fenced) text = fenced[1].trim()
  text = text.replace(/^(?:增强后(?:的)?提示词|改写后(?:的)?提示词|增强结果)\s*[:：]\s*\n?/u, '')
  return text.trim()
}

/** 最后一道：本地截断到句末标点，保证绝不超字数。 */
function trimToLimit(text, limit) {
  if (text.length <= limit) return text
  const head = text.slice(0, limit)
  const candidates = ['。', '；', '！', '？', '\n', '.', ';']
  let cut = -1
  for (const mark of candidates) cut = Math.max(cut, head.lastIndexOf(mark))
  const body = cut >= Math.floor(limit * 0.6) ? head.slice(0, cut + 1) : head
  return body.trim()
}

/** 输出 token 预算随字数走，避免三千字被截断。 */
const maxTokensFor = (limit) => Math.min(8192, Math.max(2048, Math.ceil(limit * 1.6)))

/** 第三道：篇幅没到下限时补写，只补维度、不编事实。 */
const EXPAND_SYSTEM = [
  '你是提示词补写器。输入是一段改写后篇幅不足的提示词。',
  '',
  '任务：在不编造事实的前提下把它补进目标字数区间，成为可直接执行的完整提示词。',
  '',
  '规则：',
  '1. 只补原文缺失或过简的维度：上下文与输入、约束、输出格式、执行步骤、验收标准、失败处理。',
  '2. 原文已有的目标、路径、命令、参数、验收项一字不改，不许删。',
  '3. 原文没有的事实不许臆造：需要用户提供的信息写成条件式（例如「若目标是 Windows，则…」），拿不准就整句省略。',
  '4. 不用【待填】【TODO】或重复句灌水，全文最多 1 个占位符。',
  '5. 保持原文语言与语气，不改写意图。',
  '6. 只输出补写后的提示词正文，不要解释、不要前言后记、不要代码围栏。',
  ''
].join('\n')

function composeSystem(extraInstruction, limit, strength) {
  const preset = STRENGTHS[strength] || STRENGTHS[DEFAULT_STRENGTH]
  const floor = floorOf(limit)
  const base = SYSTEM_PROMPT_RULES.replace('{{FLOOR}}', String(floor)).replace('{{LIMIT}}', String(limit))
  const head = [
    base,
    '',
    '篇幅与强度：',
    `· 本轮硬区间 ${floor}–${limit} 字：低于 ${floor} 字同样不合格，必须把缺的维度补足。`,
    `· 当前强度「${preset.name}」：${preset.style}`,
    '· 原文很短而上限较高时按维度补写（输入、约束、输出格式、验收、失败处理），不是灌水凑字数。',
    '· 结构：短稿输出一段紧凑指令；维度多或长稿才用短分点，不写空话套话。',
    '· 输出前自检：数一遍字数，低于下限就补，高于上限就删空话。'
  ].join('\n')
  const extra = typeof extraInstruction === 'string' ? extraInstruction.trim() : ''
  if (!extra) return head
  return `${head}\n\n附加要求（用户指定，优先遵守；与上面规则冲突时以本条为准）：\n${extra}`
}

/**
 * 一次增强调用：prepareCall 绑定适配器与具体控制项，stream 逐块收文本。
 * 流程：改写 → 不足下限则补写 → 超上限则自压 → 仍超则本地截断。
 * @returns {Promise<{text: string, meta: object}>}
 */
async function enhance(ctx, { sessionId, text, config, signal }) {
  const startedAt = Date.now()
  const route = await resolveRoute(ctx, sessionId, config)
  const limit = strengthChars(config.strength, config.maxChars)
  const floor = floorOf(limit)
  const budget = maxTokensFor(limit)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS)
  const forwardAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }

  try {
    /**
     * 单次模型调用：只负责把文本收干净，错误统一成 HttpError。
     * 改写不是推理任务：优先关掉思考（reasoningEffort: 'off'），否则大档位会把
     * max_tokens 全花在 reasoning 上，正文一个字符都不剩。适配器不认这个键时退回默认。
     */
    const streamOnce = async (system, userText, maxTokens, reasoningOff) => {
      let call
      try {
        call = await ctx.llm.prepareCall(
          reasoningOff
            ? { provider: route.provider, model: route.model, maxTokens, reasoningEffort: 'off' }
            : { provider: route.provider, model: route.model, maxTokens },
          controller.signal
        )
      } catch (error) {
        if (reasoningOff) return { unsupportedReasoningOff: errorMessage(error) }
        throw new HttpError(
          502,
          'LLM_FAILED',
          `无法准备模型 ${route.provider}/${route.model}：${errorMessage(error)}`
        )
      }

      // options 必须由 call.config 展开：内核会用 callConfigEquals 校验控制项是否与
      // prepareCall 的结果一致，另起一份控制项会被判为不一致而抛错。
      let output = ''
      let finishReason = ''
      try {
        for await (const chunk of call.stream({
          ...call.config,
          messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
          system,
          signal: controller.signal
        })) {
          if (!chunk) continue
          if (chunk.type === 'text-delta') output += typeof chunk.text === 'string' ? chunk.text : ''
          else if (chunk.type === 'finish') {
            finishReason = String(chunk.reason || '')
            if (chunk.reason === 'error') {
              throw new HttpError(502, 'LLM_FAILED', `模型调用失败：${chunk.message || route.model}`)
            }
          }
        }
      } catch (error) {
        if (error instanceof HttpError) throw error
        if (controller.signal.aborted) {
          throw new HttpError(504, 'ABORTED', '增强被取消或超时（90 s）。')
        }
        throw new HttpError(502, 'LLM_FAILED', `模型调用失败：${errorMessage(error)}`)
      }
      return { text: output, finishReason }
    }

    const runCall = async (system, userText, maxTokens) => {
      let attempt = await streamOnce(system, userText, maxTokens, true)
      if (attempt.unsupportedReasoningOff) attempt = await streamOnce(system, userText, maxTokens, false)
      // 预算被思考吃掉时（空正文 + max-tokens），加预算再来一次。
      if (!attempt.text.trim() && attempt.finishReason === 'max-tokens' && maxTokens < 8192) {
        attempt = await streamOnce(system, userText, Math.min(8192, maxTokens * 2), true)
        if (attempt.unsupportedReasoningOff) {
          attempt = await streamOnce(system, userText, Math.min(8192, maxTokens * 2), false)
        }
      }
      if (!attempt.text.trim()) {
        try {
          appendFileSync(
            join(tmpdir(), 'dsh-pe-debug.log'),
            `${new Date().toISOString()} ${route.provider}/${route.model} maxTokens=${maxTokens} finish=${attempt.finishReason || 'none'} empty\n`
          )
        } catch {}
      }
      return attempt.text
    }

    let result = cleanOutput(
      await runCall(composeSystem(config.extraInstruction, limit, config.strength), text, budget)
    )
    if (!result) {
      throw new HttpError(
        502,
        'LLM_FAILED',
        `模型没有输出正文（${route.provider}/${route.model}）。多半是思考占满了输出预算，已自动加预算重试过一次；仍为空时把档位调低或换模型。`
      )
    }
    if (result === text.trim()) {
      throw new HttpError(502, 'LLM_FAILED', '模型没有产生改写，已保留原文。')
    }

    const drafted = result.length
    let passes = 1
    let expanded = false
    let replaced = false

    // 第二道：没写到下限就补写；补完更长且不超限才采用。
    if (result.length < floor) {
      try {
        const grown = cleanOutput(
          await runCall(`${EXPAND_SYSTEM}\n\n目标区间：${floor}–${limit} 字。`, result, budget)
        )
        passes = 2
        if (grown && grown.length > result.length && grown.length <= limit) {
          result = grown
          expanded = true
        }
      } catch (error) {
        if (error instanceof HttpError && error.code === 'ABORTED') throw error
      }
    }

    // 第三道：超上限就让它自己压一遍，压完更短才采用。
    if (result.length > limit) {
      try {
        const packed = cleanOutput(
          await runCall(`${COMPACT_SYSTEM}\n\n目标：不超过 ${limit} 字。`, result, budget)
        )
        passes += 1
        if (packed && packed.length < result.length) {
          result = packed
          replaced = true
        }
      } catch (error) {
        if (error instanceof HttpError && error.code === 'ABORTED') throw error
      }
    }

    // 第四道：仍然超限就本地截到句末，绝不把超长文本交出去。
    let truncated = false
    if (result.length > limit) {
      result = trimToLimit(result, limit)
      truncated = true
    }

    return {
      text: result,
      meta: {
        provider: route.provider,
        model: route.model,
        source: route.source,
        strength: config.strength,
        chars: limit,
        floor,
        length: result.length,
        drafted,
        passes,
        expanded,
        replaced,
        truncated,
        under: result.length < floor,
        ms: Date.now() - startedAt,
        grown:
          drafted > limit || result.length > Math.ceil(text.trim().length * GROWTH_RATIO)
      }
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', forwardAbort)
  }
}

// ── HTTP 语法糖 ─────────────────────────────────────────────────────────────

function isLoopback(req) {
  const address = (req.socket && req.socket.remoteAddress) || ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(payload.length)
  })
  res.end(payload)
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new HttpError(413, 'BAD_REQUEST', '请求体过大。'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(new HttpError(400, 'BAD_REQUEST', '请求体不是合法 JSON。'))
      }
    })
    req.on('error', (error) => reject(error))
  })
}

/** 同源校验：带 Origin 的写请求，其 host 必须与 Host 头一致。 */
function sameOrigin(req) {
  const origin = req.headers?.origin
  if (!origin) return true
  try {
    return new URL(origin).host === (req.headers?.host || '')
  } catch {
    return false
  }
}

// ── 插件 ────────────────────────────────────────────────────────────────────

export function apply(ctx) {
  let live = readConfig()

  ctx.inject(['webServer'], (webCtx) => {
    const route = (path, handler) => {
      webCtx.effect(
        () => webCtx.webServer.register({ kind: 'exact', path, handler }),
        `dsh-prompt-enhance: route ${path}`
      )
    }

    /** 统一入口：回环 + 同源 + 方法分派 + 错误出口。 */
    const endpoint = (path, handle) => {
      route(path, async (req, res) => {
        if (!isLoopback(req)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('forbidden')
          return
        }
        try {
          if (req.method === 'GET' || req.method === 'HEAD') {
            await handle({ method: 'GET', req, res })
            return
          }
          if (req.method !== 'POST') {
            res.writeHead(405, {
              allow: 'GET, HEAD, POST',
              'content-type': 'text/plain; charset=utf-8'
            })
            res.end('method not allowed')
            return
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '跨站请求被拒绝。' } })
            return
          }
          await handle({ method: 'POST', req, res })
        } catch (error) {
          const status = error instanceof HttpError ? error.status : 500
          const code = error instanceof HttpError ? error.code : 'INTERNAL'
          sendJson(res, status, { ok: false, error: { code, message: errorMessage(error) } })
        }
      })
    }

    endpoint(`${ROUTE_BASE}/config`, async ({ method, req, res }) => {
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, proto: API_PROTO, ...live, limits: limitsPayload(live.config) })
        return
      }
      const body = await readBody(req)
      const next = normalizeConfig(body)
      if (next.mode === 'custom' && (!next.provider || !next.model)) {
        throw new HttpError(400, 'BAD_REQUEST', '指定模型时必须同时给出 provider 与 model。')
      }
      writeConfig(next)
      live = { config: next, warning: undefined }
      sendJson(res, 200, { ok: true, proto: API_PROTO, ...live, limits: limitsPayload(live.config) })
    })

    endpoint(`${ROUTE_BASE}/models`, async ({ method, res }) => {
      if (method !== 'GET') throw new HttpError(405, 'BAD_REQUEST', '仅支持 GET。')
      const groups = []
      const providers = (await ctx.llm.listProviders?.()) ?? []
      for (const provider of providers) {
        if (!provider || !provider.id) continue
        let models = []
        try {
          models = (await ctx.llm.listModels(provider.id)) ?? []
        } catch {
          continue
        }
        const rows = models
          .filter((model) => model && (model.id || model.name))
          .map((model) => ({
            id: model.id || model.name,
            name: model.name || model.id,
            description: typeof model.description === 'string' ? model.description : undefined
          }))
        if (rows.length) groups.push({ id: provider.id, name: provider.name || provider.id, models: rows })
      }
      let current
      try {
        const route = await resolveRoute(ctx, undefined, live.config)
        current = { provider: route.provider, model: route.model, source: route.source }
      } catch {
        current = undefined
      }
      sendJson(res, 200, { ok: true, groups, current, ...live })
    })

    endpoint(`${ROUTE_BASE}/enhance`, async ({ method, req, res }) => {
      if (method !== 'POST') throw new HttpError(405, 'BAD_REQUEST', '仅支持 POST。')
      const body = await readBody(req)
      const text = typeof body.text === 'string' ? body.text : ''
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!text.trim()) throw new HttpError(400, 'NO_TEXT', '草稿是空的，先写点东西。')
      if (text.length > MAX_TEXT) {
        throw new HttpError(400, 'TOO_LONG', `草稿超过 ${MAX_TEXT} 字，先缩一缩再增强。`)
      }

      const controller = new AbortController()
      const onClose = () => controller.abort()
      res.on('close', onClose)
      try {
        const result = await enhance(ctx, {
          sessionId,
          text,
          config: live.config,
          signal: controller.signal
        })
        sendJson(res, 200, { ok: true, ...result })
      } finally {
        res.removeListener('close', onClose)
      }
    })
  })

  ctx.logger?.info?.('dsh-prompt-enhance: 已装配（proto %d）', API_PROTO)
}
