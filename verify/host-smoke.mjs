// 宿主半边的离线冒烟测试：假 ctx / 假 req / 假 res，验证 4 条路由与文本装配。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'pe-'))

const routes = new Map()
const calls = []
/** 测试脚本：按顺序喂给假模型，空了就用默认正文。 */
const scripted = []
const prepareScript = []
const DEFAULT_REPLY = '```markdown\n增强后的提示词：\n把 /tmp/a 打包成 exe，验收：双击可运行。\n```'
let historyMessages = []
let modelInfoOverride = { context: { contextWindow: 128000 }, limits: { maxOutputTokens: 16000 } }

const fakeSession = {
  log: [
    { type: 'user/message', data: {} },
    {
      type: 'request/header',
      data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 4096 } } }
    }
  ],
  deriveMessages: () => historyMessages
}

const ctx = {
  inject(names, cb) {
    cb({
      effect: (fn) => fn(),
      webServer: {
        register({ path, handler }) {
          routes.set(path, handler)
          return () => routes.delete(path)
        }
      }
    })
  },
  effect: (fn) => fn(),
  get: () => undefined,
  logger: { info() {} },
  sessions: { get: (id) => (id === 's1' ? fakeSession : undefined) },
  llm: {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async (provider) => [
      { provider, id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { provider, id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }
    ],
    resolveModelInfo: async () => modelInfoOverride,
    prepareCall: async (config) => {
      const mode = prepareScript.length > 0 ? prepareScript.shift() : undefined
      if (mode === 'reject-off' && config.reasoningEffort !== undefined) {
        throw new Error('unsupported option reasoningEffort')
      }
      calls.push(config)
      return {
        config,
        async *stream(options) {
          calls.push(options)
          const step = scripted.length > 0 ? scripted.shift() : DEFAULT_REPLY
          const body = typeof step === 'string' ? step : step.text
          const finish = typeof step === 'string' ? 'stop' : step.finish || 'stop'
          const reasoning = typeof step === 'string' ? 'thinking' : step.reasoning !== undefined ? step.reasoning : 'thinking'
          if (reasoning) yield { type: 'reasoning-delta', index: 0, text: reasoning }
          if (body) yield { type: 'text-delta', index: 0, text: body }
          yield { type: 'finish', reason: finish }
        }
      }
    }
  }
}

const mod = await import(new URL('../lib/index.js', import.meta.url).href)
mod.apply(ctx)

function makeReq({ method = 'GET', body, origin, host = '127.0.0.1:57104' }) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const handlers = new Map()
  const req = {
    method,
    headers: { host },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, fn) {
      handlers.set(event, fn)
      return req
    },
    destroy() {}
  }
  if (origin) req.headers.origin = origin
  setTimeout(() => {
    if (payload) handlers.get('data')?.(Buffer.from(payload))
    handlers.get('end')?.()
  }, 0)
  return req
}

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers || {}
      return this
    },
    end(chunk) {
      this.body = chunk ? String(chunk) : ''
    },
    on() {},
    removeListener() {}
  }
}

async function hit(path, options = {}) {
  const handler = routes.get(path)
  if (!handler) throw new Error('route missing: ' + path)
  const res = makeRes()
  await handler(makeReq(options), res)
  let json
  try {
    json = JSON.parse(res.body)
  } catch {
    json = undefined
  }
  return { status: res.status, json, raw: res.body }
}

const expect = (label, condition, extra) => {
  if (!condition) {
    console.error('FAIL', label, extra ?? '')
    process.exitCode = 1
    return
  }
  console.log('ok  ', label)
}

const config0 = await hit('/api/dsh-prompt-enhance/config')
expect('GET config 默认跟随会话', config0.json?.config?.mode === 'session', config0)
expect('默认强度为标准档', config0.json?.config?.strength === 'standard', config0.json?.config)
expect('六档强度表随 config 下发', config0.json?.limits?.strengths?.length === 6, config0.json?.limits)
expect('默认生效字数为标准档', config0.json?.limits?.effectiveChars === 600, config0.json?.limits)
expect('默认下限是上限的 75%', config0.json?.limits?.floorChars === 450, config0.json?.limits)
expect(
  '档位覆盖 150–3000 六档',
  config0.json?.limits?.strengths
    ?.map((item) => item.chars)
    .join(',') === '150,300,600,1200,2000,3000',
  config0.json?.limits?.strengths
)

const models = await hit('/api/dsh-prompt-enhance/models')
expect('GET models 返回分组', models.json?.groups?.[0]?.models?.length === 2, models)

const saved = await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek', model: 'deepseek-reasoner', extraInstruction: '别加验收' }
})
expect('POST config 落盘并回读', saved.json?.config?.model === 'deepseek-reasoner', saved)

const customChars = await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: {
    mode: 'custom',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    strength: 'deep',
    maxChars: 700
  }
})
expect(
  'POST config 保存强度与自定义字数',
  customChars.json?.config?.strength === 'deep' && customChars.json?.config?.maxChars === 700,
  customChars.json?.config
)
expect('limits 回报自定义生效字数', customChars.json?.limits?.effectiveChars === 700, customChars.json?.limits)

const badChars = await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: {
    mode: 'custom',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    strength: 'brief',
    maxChars: 0,
    extraInstruction: '别加验收'
  }
})
expect('非正整数自定义字数落回 null', badChars.json?.config?.maxChars === null, badChars.json?.config)
expect('落回后按档位算字数', badChars.json?.limits?.effectiveChars === 300, badChars.json?.limits)

const unbounded = await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: {
    mode: 'custom',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    strength: 'brief',
    maxChars: 50000
  }
})
expect('自定义字数不设上限', unbounded.json?.config?.maxChars === 50000, unbounded.json?.config)
expect('不设上限时按自定义值生效', unbounded.json?.limits?.effectiveChars === 50000, unbounded.json?.limits)

const tiny = await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { maxChars: 1 }
})
expect('自定义字数不设下限', tiny.json?.limits?.effectiveChars === 1, tiny.json?.limits)

await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: {
    mode: 'custom',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    strength: 'brief',
    extraInstruction: '别加验收'
  }
})

const rejected = await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek' }
})
expect('POST config 缺模型被拒', rejected.status === 400, rejected)

const callBase = calls.length
const sysBase = calls.filter((item) => typeof item.system === 'string').length
const enhanced = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '帮我把 /tmp/a 打包成 exe' }
})
const systems = () => calls.filter((item) => typeof item.system === 'string')
const sysAt = (index) => systems()[index]
expect('POST enhance 成功', enhanced.status === 200 && enhanced.json?.ok === true, enhanced)
expect('跟手选了自定义模型', enhanced.json?.meta?.model === 'deepseek-reasoner', enhanced.json?.meta)
expect('剥掉了外层围栏与标签', enhanced.json?.text?.startsWith('把 /tmp/a'), enhanced.json?.text)
expect('system 带上额外要求', String(sysAt(sysBase)?.system).includes('别加验收'), String(sysAt(sysBase)?.system).slice(0, 60))
expect('system 带上字数区间', String(sysAt(sysBase)?.system).includes('225–300 字'), 'system missing limit')
expect('system 带上当前强度档', String(sysAt(sysBase)?.system).includes('「精简」'), 'system missing strength')
expect(
  '不足下限时自动补写',
  enhanced.json?.meta?.passes >= 1 && calls.length > callBase + 1,
  enhanced.json?.meta
)
expect(
  'meta 回报强度与区间',
  enhanced.json?.meta?.chars === 300 &&
    enhanced.json?.meta?.floor === 225 &&
    enhanced.json?.meta?.strength === 'brief',
  enhanced.json?.meta
)
expect('起始预算 = 基础 + 思考余量', calls[0]?.maxTokens === 3548 && calls[0]?.reasoningEffort === 'off', calls[0])

const empty = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { text: '   ' } })
expect('空草稿被拒', empty.status === 400 && empty.json?.error?.code === 'NO_TEXT', empty)

const crossSite = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  origin: 'http://evil.example',
  body: { text: 'x' }
})
expect('跨站写请求被拒', crossSite.status === 403, crossSite)

const getOnPost = await hit('/api/dsh-prompt-enhance/enhance')
expect('GET 打 POST 路由被拒', getOnPost.status === 405, getOnPost)

await hit('/api/dsh-prompt-enhance/config', { method: 'POST', body: { mode: 'session' } })
const followed = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '简短草稿' }
})
expect('回到跟随会话模型', followed.json?.meta?.model === 'deepseek-chat', followed.json?.meta)
expect('来源标记为 session', followed.json?.meta?.source === 'session', followed.json?.meta)

const noSession = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 'missing', text: '简短草稿' }
})
expect('会话不存在时落默认目录', noSession.json?.meta?.source === 'default', noSession.json?.meta)

// ── 字数下限：写不满就补写 ────────────────────────────────────────────────
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'session', strength: 'brief', maxChars: null }
})

const grownBody = '把 /tmp/a 打包成 exe，运行一次，记录退出码与耗时；'.repeat(9)
scripted.push('先打包再验证', grownBody)
const grown = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '把 a 打包成 exe' }
})
expect('不足下限触发补写', grown.json?.meta?.expanded === true, grown.json?.meta)
expect('补写后落在区间内', grown.json?.text?.length >= 225 && grown.json?.text?.length <= 300, grown.json?.text?.length)
expect('补写算第二次调用', grown.json?.meta?.passes === 2, grown.json?.meta)
expect('补写后不再标不足', grown.json?.meta?.under === false, grown.json?.meta)

scripted.push('先打包', '还是太短')
const stillShort = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '把 a 打包成 exe' }
})
expect('补写不出来也不伪造', stillShort.json?.meta?.under === true, stillShort.json?.meta)
expect('不足时仍交回文本', stillShort.json?.text === '还是太短', stillShort.json?.text)

// ── 字数上限：第二道自压 + 第三道本地截断 ──────────────────────────────────
const filler = '很长的说明文字。'.repeat(80)
const longBody = `把 /tmp/a 打包成 exe 并验证：${filler}验收：双击可运行。`

scripted.push(longBody, longBody)
const forced = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '把 a 打包' }
})
expect('超长结果被收到上限内', forced.json?.text?.length <= 300, forced.json?.text?.length)
expect('超长时跑了第二道压缩', forced.json?.meta?.passes === 2, forced.json?.meta)
expect('压不动就本地截断', forced.json?.meta?.truncated === true, forced.json?.meta)
expect('回报压缩前的长度', forced.json?.meta?.drafted > 300, forced.json?.meta)
expect('截断后以句末收尾', /[。！？；]$/.test(String(forced.json?.text)), forced.json?.text?.slice(-12))

scripted.push(longBody, '把 /tmp/a 打包成 exe，验收：双击可运行。')
const packed = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '把 a 打包' }
})
expect('第二道压短了就采用压缩稿', packed.json?.meta?.replaced === true, packed.json?.meta)
expect('压缩稿在限额内', packed.json?.text?.length <= 300, packed.json?.text?.length)
expect('采用压缩稿时不标截断', packed.json?.meta?.truncated === false, packed.json?.meta)

// ── 空正文：思考吃光预算 → 关思考 + 加预算重试 ─────────────────────────────
const rich = '把本周事项写成四段：本周完成、进行中、风险与求助、下周计划。'.repeat(60)

await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'session', strength: 'deep', maxChars: null }
})

const beforeRetry = calls.length
scripted.push({ text: '', finish: 'max-tokens' }, rich)
const retried = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '帮我写个周报' }
})
expect('首次调用就关掉思考', calls[beforeRetry]?.reasoningEffort === 'off', calls[beforeRetry])
expect('空正文 + max-tokens 触发重试', calls.length - beforeRetry === 4, (calls.length - beforeRetry) / 2)
expect('重试把预算翻倍', calls[beforeRetry + 2]?.maxTokens === 9400, calls[beforeRetry + 2]?.maxTokens)
expect(
  '重试后拿到正文',
  retried.json?.ok === true && String(retried.json?.text).length >= 1500,
  retried.json?.meta || retried.json?.error
)

// ── 适配器不认 reasoningEffort：回落默认调用 ──────────────────────────────
const beforeFallback = calls.length
prepareScript.push('reject-off')
scripted.push(rich)
const fellBack = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '帮我写个周报' }
})
expect('适配器拒绝 reasoningEffort 时回落', fellBack.json?.ok === true, fellBack.json?.error)
expect('回落调用不带该键', calls[beforeFallback]?.reasoningEffort === undefined, calls[beforeFallback])
expect('回落只重试一次', calls.length - beforeFallback === 2, (calls.length - beforeFallback) / 2)

// ── 仍然空正文：给出可执行的错误，不交白卷 ────────────────────────────────
scripted.push({ text: '', finish: 'stop', reasoning: '' }, { text: '', finish: 'stop', reasoning: '' })
const blank = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '帮我写个周报' }
})
expect(
  '空正文给出可执行错误',
  blank.status === 502 && /没有返回任何文本/.test(String(blank.json?.error?.message)),
  blank.json?.error
)

// ── 自适应预算：模型声明容量、reasoning 字符、error 结束也重试 ───────────────

// 1) 目标渠道（非 deepseek）要带 sessionId
const beforeNonDeepseek = calls.length
scripted.push('把周报写清楚：包含本周完成、进行中、风险与下周计划四部分，中文。')
modelInfoOverride = { context: { contextWindow: 128000 }, limits: { maxOutputTokens: 16000 } }
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'opencode', model: 'm1', strength: 'deep', maxChars: null }
})
await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
const nonDeepseekOpts = calls.slice(beforeNonDeepseek).find((c) => c && c.messages)
expect('非 deepseek 渠道带上 sessionId', nonDeepseekOpts?.sessionId === 's1', nonDeepseekOpts?.sessionId)

// 2) 模型声明的输出上限会压住起始预算（不超过声明的容量）
modelInfoOverride = { context: { contextWindow: 128000 }, limits: { maxOutputTokens: 3000 } }
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'capped', model: 'cap-3000', strength: 'brief', maxChars: null }
})
const beforeCap = calls.length
// 用一条长度落在 225–300 区间内的稿子，避免触发补写
const capReply = '把周报按本周完成、进行中、风险与下周计划四段写清楚，每项写事项、进展和结果，中文，面向直属上级，不虚构数据，最后附一句需要补充的内容。'.repeat(2)
scripted.push(capReply)
await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
expect('起始预算被模型声明容量压住', calls[beforeCap]?.maxTokens === 3000, calls[beforeCap]?.maxTokens)

// 3) 思考吃光预算但 finish 是普通 stop：按 reasoning 字符识别并翻倍重试
modelInfoOverride = { context: { contextWindow: 128000 }, limits: { maxOutputTokens: 16000 } }
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek', model: 'deepseek-reasoner', strength: 'deep', maxChars: null }
})
const beforeReasoning = calls.length
scripted.push({ text: '', finish: 'stop', reasoning: '思考了很久…'.repeat(20) }, rich)
const reasonRetry = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
expect('只有思考没有正文时按 reasoning 重试', reasonRetry.json?.ok === true, reasonRetry.json?.error)
expect('reasoning 重试预算翻倍', calls[beforeReasoning + 2]?.maxTokens === 9400, calls[beforeReasoning + 2]?.maxTokens)

// 4) finish 是 error（有些适配器把预算耗尽报成普通错误）也要重试
const beforeErrorFinish = calls.length
scripted.push({ text: '', finish: { kind: 'error', failure: { message: 'max_tokens exceeded while thinking' } }, reasoning: '思考中…'.repeat(10) }, rich)
const errorRetry = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
expect('error 结束 + 空正文 + 预算耗尽也重试', errorRetry.json?.ok === true, errorRetry.json?.error)
expect('error 重试预算翻倍', calls[beforeErrorFinish + 2]?.maxTokens === 9400, calls[beforeErrorFinish + 2]?.maxTokens)

// 5) 预算已到声明上限仍只有思考 → EMPTY_REASONING
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'capped', model: 'cap-reasoning', strength: 'brief', maxChars: null }
})
modelInfoOverride = { context: { contextWindow: 128000 }, limits: { maxOutputTokens: 3000 } }
scripted.push({ text: '', finish: 'stop', reasoning: '一直在想…'.repeat(20) })
const emptyReasoning = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
expect('到顶仍只有思考报 EMPTY_REASONING', emptyReasoning.json?.error?.code === 'EMPTY_REASONING', emptyReasoning.json?.error)

// ── 输出协议与反问守门 ─────────────────────────────────────────────────────
modelInfoOverride = { context: { contextWindow: 128000 }, limits: { maxOutputTokens: 16000 } }
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek', model: 'deepseek-reasoner', strength: 'brief', maxChars: 90, referenceContext: false }
})
const plainReply = '把日报整理成今日完成、进行中、明日计划三部分，每部分用短分点列出，保留原有项目名与数据，中文，200 字内，面向直属上级，完成后核对数字一致。'

// UNCHANGED 标签 → 不改写，原稿保留，不报错
scripted.push('UNCHANGED\n帮我写个周报')
const unchanged = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
expect('UNCHANGED 不再当失败', unchanged.json?.ok === true && unchanged.json?.unchanged === true && unchanged.json?.kind === 'unchanged', unchanged.json)
expect('UNCHANGED 交回原文', unchanged.json?.text === '帮我写个周报', unchanged.json?.text)

// 通篇反问 → 严格重试一次
scripted.push('【澄清】请问这份周报是给谁看的？需要哪些板块？')
scripted.push(plainReply)
const strict = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
expect('只回反问时换严格指令重试', strict.json?.ok === true && strict.json?.meta?.guard === 'strict-fallback', strict.json?.meta || strict.json?.error)

// 反问混在可用改写后面 → 本地剔除句子，不额外调用
const beforeTrim = calls.length
scripted.push(plainReply + '请问需要英文版吗？')
const trimmed = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '帮我写个周报' } })
expect('混着反问时本地剔除', trimmed.json?.ok === true && trimmed.json?.meta?.guard === 'question-trimmed', trimmed.json?.meta)
expect('剔除后不含反问句', !/[?？]/.test(String(trimmed.json?.text)) && !/请问/.test(String(trimmed.json?.text)), trimmed.json?.text)
expect('剔除不额外调用模型', calls.length - beforeTrim === 2, calls.length - beforeTrim)

// ── 对话历史：作为数据注入、可用开关关闭 ───────────────────────────────────
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek', model: 'deepseek-reasoner', strength: 'brief', maxChars: 90, referenceContext: true }
})
historyMessages = [
  { role: 'user', content: [{ type: 'text', text: '上一个话题：周报要发给张三，每周五提交' }] },
  { role: 'assistant', content: [{ type: 'text', text: '好的，周报按四段写。' }] }
]
const beforeHistory = calls.length
scripted.push(plainReply)
const withHistory = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '接着上面的写周报' } })
const historyOpts = calls.slice(beforeHistory).find((c) => c && c.messages)
expect('开启上下文时命中历史', withHistory.json?.meta?.mode === 'context' && withHistory.json?.meta?.historyTurns === 2, withHistory.json?.meta)
expect('历史以 JSON 数据形式附加', /Conversation history follows as a JSON array/.test(String(historyOpts?.messages?.[0]?.content?.[0]?.text)) && String(historyOpts?.messages?.[0]?.content?.[0]?.text).includes('周报要发给张三'), 'history missing')
expect('历史不进正文', !String(withHistory.json?.text).includes('张三'), withHistory.json?.text)

await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek', model: 'deepseek-reasoner', strength: 'brief', maxChars: 90, referenceContext: false }
})
const beforeNoHistory = calls.length
scripted.push(plainReply)
const withoutHistory = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '接着上面的写周报' } })
const noHistoryOpts = calls.slice(beforeNoHistory).find((c) => c && c.messages)
expect('关闭上下文后不注入历史', withoutHistory.json?.meta?.mode === 'plain' && !String(noHistoryOpts?.messages?.[0]?.content?.[0]?.text).includes('Conversation history'), withoutHistory.json?.meta)

// ── 私有占位符不进结果 ─────────────────────────────────────────────────────
scripted.push('把\uE100 /tmp/a 打包成 exe，验收：双击可运行。')
await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek', model: 'deepseek-reasoner', strength: 'brief', maxChars: 30, referenceContext: false }
})
const stripped = await hit('/api/dsh-prompt-enhance/enhance', { method: 'POST', body: { sessionId: 's1', text: '把 a 打包' } })
expect('输出里的私有占位符被剥掉', stripped.json?.ok === true && !/[\uE100-\uE11D\uFFFC]/.test(String(stripped.json?.text)), stripped.json?.text || stripped.json?.error)

console.log('\nDSH_HOME =', process.env.DSH_HOME)
