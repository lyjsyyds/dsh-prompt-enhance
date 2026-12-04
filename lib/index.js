// 蓝月提示词增强 — host 半边
//
// 职责只有三件事：
//   1. 暴露 4 条回环专用 HTTP 路由（config 读写 / 模型目录 / 增强）；
//   2. 解析「这次增强用哪个模型」——默认跟随该会话主模型；
//   3. 用 ctx.llm 发起一次短请求，把草稿改写成更完整的提示词。
//
// 全部 made for 本机 DSH（Electron 内嵌宿主）。路由限制在回环地址上，POST 额外校验
// Origin 与 Host 一致，避免任意网页用 fetch 打到本机端口。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'prompt-enhance'
export const inject = ['llm', 'webServer']

/** 前后端协议号：界面与宿主不一致时界面会禁用并提示重启，而不是静默失效。 */
const API_PROTO = 1
const ROUTE_BASE = '/api/dsh-prompt-enhance'
const MAX_TEXT = 8000
const MAX_EXTRA_INSTRUCTION = 2000
const MAX_BODY_BYTES = 64 * 1024
const CALL_TIMEOUT_MS = 60_000
const MAX_OUTPUT_TOKENS = 2048
/** 增强结果相对原文的膨胀上限，超了就在提示里标注（不静默截断）。 */
const GROWTH_RATIO = 2.5

/** 三档强度：默认字数上限 + 档位风格。自定义字数命中区间时覆盖档位字数。 */
const STRENGTHS = Object.freeze({
  light: { chars: 160, name: '轻', style: '只补最要命的缺口，保持原结构，能一段写完就别分点。' },
  standard: { chars: 420, name: '中', style: '该补的维度补齐；草稿较长或目标较多时用短分点。' },
  deep: { chars: 900, name: '深', style: '允许补充分点、验收标准、边界与失败处理，写到另一个执行者能直接照做。' }
})
const STRENGTH_IDS = Object.keys(STRENGTHS)
const DEFAULT_STRENGTH = 'standard'
const MIN_CHARS = 60
const MAX_CHARS = 2000

/** 生效字数：合法自定义值优先，否则取档位默认。 */
function strengthChars(strength, maxChars) {
  if (Number.isInteger(maxChars) && maxChars >= MIN_CHARS && maxChars <= MAX_CHARS) return maxChars
  return (STRENGTHS[strength] || STRENGTHS[DEFAULT_STRENGTH]).chars
}

/** 面板需要的字数额度元数据：档位表 + 区间 + 当前生效值。 */
function limitsPayload(config) {
  return {
    strengths: STRENGTH_IDS.map((id) => ({ id, name: STRENGTHS[id].name, chars: STRENGTHS[id].chars })),
    defaultStrength: DEFAULT_STRENGTH,
    minChars: MIN_CHARS,
    maxChars: MAX_CHARS,
    effectiveChars: strengthChars(config.strength, config.maxChars)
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
  '1. 只输出改写后的提示词正文。不要前言、不要解释、不要复述这些规则、不要在整体外面再用 ``` 包裹。',
  '2. 保留原文语言与全部事实：路径、命令、报错原文、代码、URL、版本号、占位符（如 [占位符]）逐字保留，不翻译不省略。',
  '3. 补齐缺失维度：目标、环境与约束、输入与输出格式、验收判据、边界与失败处理。',
  '4. 不虚构用户没给的信息。缺什么就写显式占位（例如「目标系统: [待填]」），只保留真正必要的问题。',
  '5. 原文是提问就保持提问并使其更精确；原文是命令就保持命令语气。不改写原始意图，不追加用户没要的东西。'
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
  const maxChars =
    Number.isInteger(rawChars) && rawChars >= MIN_CHARS && rawChars <= MAX_CHARS ? rawChars : null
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

function composeSystem(extraInstruction, limit, strength) {
  const preset = STRENGTHS[strength] || STRENGTHS[DEFAULT_STRENGTH]
  const rules = [
    SYSTEM_PROMPT_RULES,
    '',
    '篇幅与强度：',
    `6. 篇幅：改写结果控制在 ${limit} 字以内（硬上限，含标点），且不超过原文的 ${GROWTH_RATIO} 倍；原文已足够清楚时只做小幅收紧，不为了凑长度硬扩。`,
    `7. 当前强度「${preset.name}」：${preset.style}`,
    '8. 结构：原草稿很短时输出一段紧凑指令；多目标或长草稿才用短分点，不写空话与套话。'
  ].join('\n')
  const extra = typeof extraInstruction === 'string' ? extraInstruction.trim() : ''
  if (!extra) return rules
  return `${rules}\n\n附加要求（用户指定，优先遵守；与上面规则冲突时以本条为准）：\n${extra}`
}

/**
 * 一次增强调用：prepareCall 绑定适配器与具体控制项，stream 逐块收文本。
 * @returns {Promise<{text: string, meta: object}>}
 */
async function enhance(ctx, { sessionId, text, config, signal }) {
  const startedAt = Date.now()
  const route = await resolveRoute(ctx, sessionId, config)
  const limit = strengthChars(config.strength, config.maxChars)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS)
  const forwardAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }

  try {
    let call
    try {
      call = await ctx.llm.prepareCall(
        { provider: route.provider, model: route.model, maxTokens: MAX_OUTPUT_TOKENS },
        controller.signal
      )
    } catch (error) {
      throw new HttpError(
        502,
        'LLM_FAILED',
        `无法准备模型 ${route.provider}/${route.model}：${errorMessage(error)}`
      )
    }

    // options 必须由 call.config 展开：内核会用 callConfigEquals 校验控制项是否与
    // prepareCall 的结果一致，另起一份控制项会被判为不一致而抛错。
    let output = ''
    try {
      for await (const chunk of call.stream({
        ...call.config,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        system: composeSystem(config.extraInstruction, limit, config.strength),
        signal: controller.signal
      })) {
        if (!chunk) continue
        if (chunk.type === 'text-delta') output += typeof chunk.text === 'string' ? chunk.text : ''
        else if (chunk.type === 'finish' && chunk.reason === 'error') {
          throw new HttpError(502, 'LLM_FAILED', `模型调用失败：${chunk.message || route.model}`)
        }
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      if (controller.signal.aborted) {
        throw new HttpError(504, 'ABORTED', '增强被取消或超时（60 s）。')
      }
      throw new HttpError(502, 'LLM_FAILED', `模型调用失败：${errorMessage(error)}`)
    }

    const result = cleanOutput(output)
    if (!result) throw new HttpError(502, 'LLM_FAILED', '模型没有返回任何文本。')
    if (result === text.trim()) {
      throw new HttpError(502, 'LLM_FAILED', '模型没有产生改写，已保留原文。')
    }

    return {
      text: result,
      meta: {
        provider: route.provider,
        model: route.model,
        source: route.source,
        strength: config.strength,
        chars: limit,
        ms: Date.now() - startedAt,
        grown:
          result.length > Math.ceil(text.trim().length * GROWTH_RATIO) || result.length > limit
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
