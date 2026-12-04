// 宿主半边的离线冒烟测试：假 ctx / 假 req / 假 res，验证 4 条路由与文本装配。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'pe-'))

const routes = new Map()
const calls = []

const fakeSession = {
  log: [
    { type: 'user/message', data: {} },
    {
      type: 'request/header',
      data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 4096 } } }
    }
  ]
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
    prepareCall: async (config) => {
      calls.push(config)
      return {
        config,
        async *stream(options) {
          calls.push(options)
          yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
          yield { type: 'text-delta', index: 0, text: '```markdown\n' }
          yield { type: 'text-delta', index: 0, text: '增强后的提示词：\n把 /tmp/a 打包成 exe，验收：双击可运行。\n```' }
          yield { type: 'finish', reason: 'stop' }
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
expect('三档强度表随 config 下发', config0.json?.limits?.strengths?.length === 3, config0.json?.limits)
expect('默认生效字数为标准档', config0.json?.limits?.effectiveChars === 420, config0.json?.limits)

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
    strength: 'light',
    maxChars: 10,
    extraInstruction: '别加验收'
  }
})
expect('越界自定义字数落回 null', badChars.json?.config?.maxChars === null, badChars.json?.config)
expect('越界后按档位算字数', badChars.json?.limits?.effectiveChars === 160, badChars.json?.limits)

const rejected = await hit('/api/dsh-prompt-enhance/config', {
  method: 'POST',
  body: { mode: 'custom', provider: 'deepseek' }
})
expect('POST config 缺模型被拒', rejected.status === 400, rejected)

const enhanced = await hit('/api/dsh-prompt-enhance/enhance', {
  method: 'POST',
  body: { sessionId: 's1', text: '帮我把 /tmp/a 打包成 exe' }
})
expect('POST enhance 成功', enhanced.status === 200 && enhanced.json?.ok === true, enhanced)
expect('跟手选了自定义模型', enhanced.json?.meta?.model === 'deepseek-reasoner', enhanced.json?.meta)
expect('剥掉了外层围栏与标签', enhanced.json?.text?.startsWith('把 /tmp/a'), enhanced.json?.text)
expect('system 带上额外要求', String(calls.at(-1)?.system).includes('别加验收'), 'system missing extra')
expect('system 带上生效字数', String(calls.at(-1)?.system).includes('160 字以内'), 'system missing limit')
expect('system 带上当前强度档', String(calls.at(-1)?.system).includes('「轻」'), 'system missing strength')
expect(
  'meta 回报强度与字数',
  enhanced.json?.meta?.chars === 160 && enhanced.json?.meta?.strength === 'light',
  enhanced.json?.meta
)
expect('prepareCall 传了 maxTokens', calls[0]?.maxTokens === 2048, calls[0])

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

console.log('\nDSH_HOME =', process.env.DSH_HOME)
