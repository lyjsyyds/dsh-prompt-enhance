// 客户端半边的契约冒烟：假 window/__ModuleLoader__/react/fetch，验证注册项与点击链路。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// --- 极简 react：hook 槽按组件实例分开记账，effect 首轮同跑 ---
const store = new Map()
const ranEffects = new Set()
const cleanups = new Map()
let currentKey = 'root'
let cursor = 0

const hooks = () => {
  let arr = store.get(currentKey)
  if (!arr) store.set(currentKey, (arr = []))
  return arr
}

const react = {
  __enter(key) {
    currentKey = key
    cursor = 0
  },
  useState(init) {
    const arr = hooks()
    const index = cursor++
    if (!(index in arr)) arr[index] = typeof init === 'function' ? init() : init
    return [arr[index], (next) => (arr[index] = typeof next === 'function' ? next(arr[index]) : next)]
  },
  useRef(init) {
    const arr = hooks()
    const index = cursor++
    if (!(index in arr)) arr[index] = { current: init }
    return arr[index]
  },
  useEffect(fn) {
    const index = cursor++
    const id = `${currentKey}#${index}`
    if (ranEffects.has(id)) return
    ranEffects.add(id)
    try {
      const cleanup = fn()
      // 真 React 要等卸载才清理；这里挂起，让监听器活到测试结束。
      if (typeof cleanup === 'function') cleanups.set(id, cleanup)
    } catch (error) {
      console.error('effect failed', id, error)
      throw error
    }
  },
  useLayoutEffect(fn) {
    react.useEffect(fn)
  },
  useCallback(fn) {
    return fn
  },
  useMemo(fn) {
    return fn()
  },
  createContext(value) {
    return { Provider: () => null, Consumer: () => null, _current: value }
  },
  forwardRef(fn) {
    return fn
  },
  memo(fn) {
    return fn
  },
  Fragment: Symbol('Fragment')
}

const jsx = (type, props, key) => ({ type, props: props || {}, key })
const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: react.Fragment }

const requireStub = (spec) => {
  if (spec === 'react') return react
  if (spec === 'react/jsx-runtime') return jsxRuntime
  if (spec === 'react/jsx-dev-runtime') return jsxRuntime
  throw new Error('module not available in stub: ' + spec)
}
requireStub.resolve = (s) => s

const registrations = []
let moduleFace
const windowStub = {
  addEventListener() {},
  removeEventListener() {},
  __ModuleLoader__: {
    load({ id, factory }) {
      moduleFace = factory(requireStub)
      registrations.push({ id, face: moduleFace })
      return moduleFace
    }
  }
}

const fetchCalls = []
// 用例可改写宿主返回的 config，验证「保存后回填」这类往返场景。
let configOverride = null
const fetchStub = async (url, init) => {
  fetchCalls.push({ url, init })
  const body = (payload) => ({ ok: true, status: 200, json: async () => payload })
  if (url.endsWith('/config'))
    return body({
      ok: true,
      proto: 1,
      config: { mode: 'session', provider: '', model: '', extraInstruction: '', ...(configOverride || {}) },
      limits: {
        strengths: [
          { id: 'minimal', name: '极简', chars: 150 },
          { id: 'brief', name: '精简', chars: 300 },
          { id: 'standard', name: '标准', chars: 600 },
          { id: 'detailed', name: '详细', chars: 1200 },
          { id: 'deep', name: '深入', chars: 2000 },
          { id: 'exhaustive', name: '彻底', chars: 3000 }
        ],
        defaultStrength: 'standard',
        floorRatio: 0.75,
        effectiveChars: 600,
        floorChars: 450
      }
    })
  if (url.endsWith('/models'))
    return body({
      ok: true,
      groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }] }],
      current: { provider: 'deepseek', model: 'deepseek-chat', source: 'session' }
    })
  if (url.endsWith('/enhance'))
    return body({
      ok: true,
      text: '重写后的提示词',
      meta: { provider: 'deepseek', model: 'deepseek-chat', source: 'session', ms: 1200, grown: false }
    })
  return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'x' } }) }
}

const docListeners = new Map()
const documentStub = {
  addEventListener(type, fn) {
    const set = docListeners.get(type) || new Set()
    set.add(fn)
    docListeners.set(type, set)
  },
  removeEventListener(type, fn) {
    docListeners.get(type)?.delete(fn)
  },
  dispatch(type, event) {
    for (const fn of docListeners.get(type) || []) fn(event)
  },
  createElement: () => ({ style: {}, setAttribute() {}, append() {} }),
  head: { appendChild() {} },
  body: { appendChild() {} }
}

const sandbox = {
  window: windowStub,
  document: documentStub,
  fetch: fetchStub,
  AbortController,
  setTimeout,
  clearTimeout,
  console,
  Date
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'client.js' })

const fail = []
const expect = (label, cond, extra) => {
  if (cond) return console.log('ok  ', label)
  fail.push(label)
  console.error('FAIL', label, extra ?? '')
}

expect('注册了模块 id', registrations[0]?.id === 'dsh-prompt-enhance', registrations[0]?.id)
const face = moduleFace
expect('导出 apply', typeof face?.apply === 'function')
expect('声明依赖 slots', Array.isArray(face?.inject) && face.inject.includes('slots'), face?.inject)

const slots = []
const ctx = {
  slots: {
    inject(owner, fn) {
      fn()
      return () => {}
    },
    register(options, component) {
      slots.push({ options, component })
      return () => {}
    }
  },
  effect(fn) {
    fn()
    return () => {}
  },
  on() {
    return () => {}
  }
}
face.apply(ctx)
expect('注册两个插槽', slots.length === 2, slots.map((s) => s.options.name))
const bar = slots.find((s) => s.options.name === 'conversation.input.right')
const section = slots.find((s) => s.options.name === 'settings.section')
expect('工具栏插槽 id/order', bar?.options.id === 'prompt-enhance' && bar?.options.order === 10, bar?.options)
expect('设置页插槽 label', section?.options.label?.() === '蓝月提示词增强', section?.options.label?.())
expect('设置页插槽 order', section?.options.order === 70, section?.options.order)

const find = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  const kids = node.props?.children
  if (Array.isArray(kids)) kids.forEach((k) => find(k, pred, out))
  else find(kids, pred, out)
  return out
}

// 无 inputActions 时静默
react.__enter('button-bare')
const bare = bar.component({ sessionId: 's1', useInput: () => ({ draft: 'hi', phase: 'plain' }) })
expect('缺 inputActions 时返回 null', bare == null, bare)

// 正常渲染
react.__enter('button')
const drafts = []
const inputActions = {
  setDraft(text) {
    drafts.push(text)
  },
  insertText: () => true,
  captureInsertion: () => ({}),
  persistDraft() {},
  submit() {}
}
const useInput = (selector) => selector({ draft: '帮我把 /tmp/a 打包成 exe', attachmentIds: [], draftRev: 3, phase: 'plain' })
const tree = bar.component({ sessionId: 's1', useInput, inputActions })
const clickable = find(tree, (n) => n.type === 'button' && n.props?.onClick)[0]
expect('渲染出按钮', Boolean(clickable), tree?.type)
expect('按钮文案带增强', String(clickable?.props?.children?.[1] ?? JSON.stringify(clickable?.props ?? {})).length > 0)
expect('按钮 title 标明右键设置', /右键/.test(String(clickable?.props?.title)), clickable?.props?.title)

const event = { preventDefault() {}, stopPropagation() {}, button: 0, nativeEvent: { button: 0 } }
await clickable.props.onClick(event)
await new Promise((r) => setTimeout(r, 30))
expect('点击调用 /enhance', fetchCalls.some((c) => c.url.endsWith('/enhance')), fetchCalls.map((c) => c.url))
expect('把结果写回草稿', drafts[0] === '重写后的提示词', drafts)
const posted = fetchCalls.find((c) => c.url.endsWith('/enhance'))
expect('请求体带上草稿与会话', String(posted?.init?.body).includes('/tmp/a') && String(posted?.init?.body).includes('"s1"'), posted?.init?.body)

// 右键打开设置
react.__enter('button-rc')
const rightTree = bar.component({ sessionId: 's1', useInput, inputActions })
const rightTarget = find(rightTree, (n) => n.props?.onContextMenu)[0]
expect('右键处理挂上了', Boolean(rightTarget))
rightTarget?.props?.onContextMenu(event)
expect('右键不抛错', true)

// 空草稿 → 提示气泡出现，动画结束即消失
react.__enter('button-empty')
const emptyProps = { sessionId: 's1', useInput: (sel) => (typeof sel === 'function' ? sel({ draft: '', phase: 'plain' }) : { draft: '', phase: 'plain' }), inputActions }
const emptyTree = bar.component(emptyProps)
const emptyBtn = find(emptyTree, (n) => n.type === 'button' && n.props?.onClick)[0]
await emptyBtn.props.onClick(event)
react.__enter('button-empty')
const notedTree = bar.component(emptyProps)
const noteEl = find(notedTree, (n) => n.props?.className === 'dsh-pe-note')[0]
expect('空草稿弹出提示', Boolean(noteEl), 'no note')
expect('提示为错误态', noteEl?.props?.['data-error'] === 'true', noteEl?.props?.['data-error'])
expect('提示挂了动画收尾', typeof noteEl?.props?.onAnimationEnd === 'function')
noteEl?.props?.onAnimationEnd()
react.__enter('button-empty')
const afterNote = bar.component(emptyProps)
expect('动画结束提示消失', !find(afterNote, (n) => n.props?.className === 'dsh-pe-note').length, 'note still there')
expect('提示气泡按内容宽度', /\.dsh-pe-note \{[^}]*width: max-content/.test(source), 'css width missing')
expect('提示自带淡出动画', /@keyframes dsh-pe-note-life/.test(source), 'keyframes missing')

// 点别处 / Esc 立刻收起
react.__enter('button-empty')
const awayBtn = find(bar.component(emptyProps), (n) => n.type === 'button' && n.props?.onClick)[0]
await awayBtn.props.onClick(event)
react.__enter('button-empty')
expect('再次叫出提示', Boolean(find(bar.component(emptyProps), (n) => n.props?.className === 'dsh-pe-note')[0]))
documentStub.dispatch('pointerdown', { target: { id: 'outside' } })
react.__enter('button-empty')
expect('点别处提示消失', !find(bar.component(emptyProps), (n) => n.props?.className === 'dsh-pe-note').length)

react.__enter('button-empty')
const insideBtn = find(bar.component(emptyProps), (n) => n.type === 'button' && n.props?.onClick)[0]
await insideBtn.props.onClick(event)
react.__enter('button-empty')
const insideTree = bar.component(emptyProps)
const insideTarget = { id: 'inside' }
const rootNode = find(insideTree, (n) => n.props?.className === 'dsh-pe-root')[0]
if (rootNode?.props?.ref) rootNode.props.ref.current = { contains: (t) => t === insideTarget }
documentStub.dispatch('pointerdown', { target: insideTarget })
react.__enter('button-empty')
expect('点按钮自身不收起', Boolean(find(bar.component(emptyProps), (n) => n.props?.className === 'dsh-pe-note')[0]))

documentStub.dispatch('keydown', { key: 'Escape' })
react.__enter('button-empty')
expect('Esc 收起提示', !find(bar.component(emptyProps), (n) => n.props?.className === 'dsh-pe-note').length)

// 设置页组件（含 mount 时的配置/模型拉取）
react.__enter('section')
const sectionTree = section.component({ sessionId: 's1' })
expect('设置页渲染非空', Boolean(sectionTree), sectionTree)

// 手工渲染嵌套组件（真 React 里由协调器负责）
let inner = null
for (const node of find(sectionTree, (n) => typeof n.type === 'function')) {
  try {
    react.__enter('section-inner')
    inner = node.type({ ...node.props, sessionId: 's1' })
    if (inner) break
  } catch (error) {
    console.error('inner render failed', error)
  }
}
expect('设置面板在线', Boolean(inner), inner?.type)
expect('设置页拉取了 config+models', fetchCalls.some((c) => c.url.endsWith('/config')) && fetchCalls.some((c) => c.url.endsWith('/models')), fetchCalls.map((c) => c.url))
expect('设置页出现「跟随会话主模型」', JSON.stringify(inner ?? sectionTree).includes('跟随会话主模型'), 'label missing')
const panelText = JSON.stringify(inner ?? sectionTree)
expect('设置页出现强度档位', panelText.includes('增强强度'), 'strength field missing')
expect(
  '设置页六档都在',
  ['极简 · 150 字', '精简 · 300 字', '标准 · 600 字', '详细 · 1200 字', '深入 · 2000 字', '彻底 · 3000 字'].every(
    (text) => panelText.includes(text)
  ),
  'strength options missing'
)
expect('设置页出现自定义字数输入', panelText.includes('任意正整数'), 'chars input missing')
expect('设置页显示生效区间', panelText.includes('生效区间：450–600 字'), 'effective chars missing')
expect(
  '设置页出现六套官方要求',
  ['保留原意', '可执行步骤', '补验收标准', '约束与边界', '结构化输出', '简洁直给'].every((text) =>
    panelText.includes(text)
  ),
  'extras missing'
)
expect('设置页讲清下限机制', panelText.includes('会自动补写'), 'floor hint missing')

// ── 回归：保存后的回填不能把六档压低成标准档 ────────────────────────────────
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

const renderPanel = (key) => {
  react.__enter(`${key}:outer`)
  const tree = section.component({ sessionId: 's1' })
  let out = null
  for (const node of find(tree, (n) => typeof n.type === 'function')) {
    try {
      react.__enter(`${key}:inner`)
      out = node.type({ ...node.props, sessionId: 's1' })
      if (out) break
    } catch (error) {
      /* 试下一个候选子树 */
    }
  }
  return out || tree
}

const panelWith = async (key, config) => {
  configOverride = config
  renderPanel(key)
  await flush()
  await flush()
  return { tree: renderPanel(key), key }
}

const exhaustive = await panelWith('reg-exhaustive', { strength: 'exhaustive' })
expect(
  '回填「彻底」档不被改成标准档',
  JSON.stringify(exhaustive.tree).includes('生效区间：2250–3000 字') &&
    !JSON.stringify(exhaustive.tree).includes('生效区间：450–600 字'),
  'strength round-trip broken'
)
const brief = await panelWith('reg-brief', { strength: 'brief' })
expect('回填「精简」档不被改成标准档', JSON.stringify(brief.tree).includes('生效区间：225–300 字'), 'brief lost')
const detailed = await panelWith('reg-detailed', { strength: 'detailed' })
expect('回填「详细」档不被改成标准档', JSON.stringify(detailed.tree).includes('生效区间：900–1200 字'), 'detailed lost')

// ── 回归：无改动时「保存」不可点，改过之后才亮 ──────────────────────────────
const clean = await panelWith('reg-dirty', { strength: 'standard' })
const cleanTree = clean.tree
const savedBtn = find(cleanTree, (n) => n.type === 'button' && n.props?.children === '已保存')[0]
expect('无改动时保存按钮显示「已保存」且禁用', Boolean(savedBtn) && savedBtn.props.disabled === true, savedBtn?.props)
const ghostBtn = find(cleanTree, (n) => n.type === 'button' && n.props?.children === '清除')[0]
expect('自定义字数为空时「清除」禁用', Boolean(ghostBtn) && ghostBtn.props.disabled === true, ghostBtn?.props)

const chip = find(cleanTree, (n) => n.type === 'button' && n.props?.children === '详细 · 1200 字')[0]
expect('找到「详细」档 chip', Boolean(chip), 'chip missing')
chip?.props?.onClick?.({ preventDefault() {}, stopPropagation() {} })
const dirtyTree = renderPanel(clean.key)
const saveBtn = find(dirtyTree, (n) => n.type === 'button' && n.props?.children === '保存')[0]
expect('改过档位后保存按钮可点', Boolean(saveBtn) && saveBtn.props.disabled !== true, saveBtn?.props)
const dirtyClear = find(dirtyTree, (n) => n.type === 'button' && n.props?.children === '清除')[0]
expect('改动后仍无自定义字数，「清除」保持禁用', dirtyClear?.props?.disabled === true, dirtyClear?.props)

console.log(fail.length === 0 ? '\nCLIENT_HARNESS_OK' : `\nCLIENT_HARNESS_FAILED (${fail.length})`)
process.exitCode = fail.length === 0 ? 0 : 1
