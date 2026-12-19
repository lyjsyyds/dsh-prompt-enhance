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
  useEffect(fn, deps) {
    const index = cursor++
    const id = `${currentKey}#${index}`
    const prev = cleanups.get(id)
    const changed =
      prev === undefined ||
      deps === undefined ||
      !Array.isArray(deps) ||
      !Array.isArray(prev.deps) ||
      deps.length !== prev.deps.length ||
      deps.some((value, at) => !Object.is(value, prev.deps[at]))
    if (!changed) return
    if (typeof prev?.cleanup === 'function') prev.cleanup()
    try {
      const cleanup = fn()
      // 不用 deps 的 effect 每次渲染都重跑；带 deps 的按浅比较决定，和 React 一样。
      cleanups.set(id, { deps, cleanup })
    } catch (error) {
      console.error('effect failed', id, error)
      throw error
    }
  },
  useLayoutEffect(fn, deps) {
    react.useEffect(fn, deps)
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
// 用例可改写 /enhance 的响应，模拟 UNCHANGED、元信息等。
let enhanceOverride = null
const fetchStub = async (url, init) => {
  fetchCalls.push({ url, init })
  const body = (payload) => ({ ok: true, status: 200, json: async () => payload })
  if (url.endsWith('/config'))
    return body({
      ok: true,
      proto: 2,
      config: { mode: 'session', provider: '', model: '', extraInstruction: '', referenceContext: true, ...(configOverride || {}) },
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
      meta: { provider: 'deepseek', model: 'deepseek-chat', source: 'session', ms: 1200, grown: false },
      ...(enhanceOverride || {})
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
const inserts = []
const inputActions = {
  setDraft(text) {
    drafts.push(text)
  },
  insertText(text, span) {
    inserts.push({ text, span })
    if (text) drafts.push(text)
    return true
  },
  captureInsertion: () => ({ start: 0, end: 0, draftRev: 3 }),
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
const emptyProps = { sessionId: 's-empty', useInput: (sel) => (typeof sel === 'function' ? sel({ draft: '', phase: 'plain' }) : { draft: '', phase: 'plain' }), inputActions }
const emptyTree = bar.component(emptyProps)
const emptyBtn = find(emptyTree, (n) => n.type === 'button' && n.props?.onClick)[0]
await emptyBtn.props.onClick(event)
await new Promise((r) => setTimeout(r, 5))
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
await new Promise((r) => setTimeout(r, 5))
react.__enter('button-empty')
expect('再次叫出提示', Boolean(find(bar.component(emptyProps), (n) => n.props?.className === 'dsh-pe-note')[0]))
documentStub.dispatch('pointerdown', { target: { id: 'outside' } })
react.__enter('button-empty')
expect('点别处提示消失', !find(bar.component(emptyProps), (n) => n.props?.className === 'dsh-pe-note').length)

react.__enter('button-empty')
const insideBtn = find(bar.component(emptyProps), (n) => n.type === 'button' && n.props?.onClick)[0]
await insideBtn.props.onClick(event)
await new Promise((r) => setTimeout(r, 5))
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

// ── v1.4：引用芯片保留、撤销、切会话续跑、UNCHANGED、上下文开关 ─────────────
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

// 1) 引用芯片保留：用 insertText 分纯文本段写，芯片所在区间不碰
enhanceOverride = null
const chipOccurrence = [{ offset: 4, length: 10, clipboardText: '@README.md', label: 'README.md' }]
const chipActions = {
  inserted: [],
  setDraftCalls: [],
  insertText(text, span) {
    this.inserted.push({ text, span })
    return true
  },
  captureInsertion() {
    return { start: 0, end: 0, draftRev: 7 + this.inserted.length }
  },
  setDraft(text) {
    this.setDraftCalls.push(text)
  },
  persistDraft() {},
  submit() {}
}
const chipProps = (draftText) => ({
  sessionId: 's-chip',
  useInput: (selector) =>
    selector({ draft: draftText, draftRev: 7, phase: 'plain', occurrences: chipOccurrence, claim: undefined }),
  inputActions: chipActions
})
const chipBefore = '帮我改 @README.md 这段'
react.__enter('chip-btn')
const chipTree = bar.component(chipProps(chipBefore))
const chipBtn = find(chipTree, (n) => n.type === 'button' && n.props?.onClick)[0]
await chipBtn.props.onClick(event)
await settle()
expect('带芯片草稿用 insertText 写回', chipActions.inserted.length === 2, chipActions.inserted)
expect('没有退回 setDraft（芯片不丢）', chipActions.setDraftCalls.length === 0, chipActions.setDraftCalls)
const chipSpans = chipActions.inserted.map((item) => item.span)
expect(
  '芯片区间 [4,5) 不被覆盖',
  chipSpans.every((span) => span.end <= 4 || span.start >= 5),
  chipSpans
)
expect(
  '纯文本段替换为改写稿（从后往前）',
  chipActions.inserted[0]?.text === '重写后的提示词' &&
    chipActions.inserted[0]?.span?.start === 5 &&
    chipActions.inserted[1]?.span?.start === 0 &&
    chipActions.inserted[1]?.text === '',
  chipActions.inserted
)
const chipBody = String(fetchCalls.filter((c) => c.url.endsWith('/enhance')).at(-1)?.init?.body)
expect('发给模型的是无路径短标记', chipBody.includes('[引用1: README.md]') && !chipBody.includes('@README.md'), chipBody)
expect('放回输入框的稿件不含私有占位符', !/[\uE100-\uE11D\uFFFC]/.test(JSON.stringify(chipActions.inserted)))

// 2) 替换完成后按钮变撤销；撤销把原文字写回纯文本段，芯片继续保留
const chipProduced = '帮我改 @README.md重写后的提示词'
react.__enter('chip-btn')
bar.component(chipProps(chipProduced))
react.__enter('chip-btn')
const afterApply = bar.component(chipProps(chipProduced))
const undoBtn = find(afterApply, (n) => n.type === 'button' && n.props?.['data-undo'] === 'true')[0]
expect('替换落地后按钮变成撤销', Boolean(undoBtn) && undoBtn?.props?.children?.[1]?.props?.children === '撤销', undoBtn?.props)
const beforeUndo = chipActions.inserted.length
undoBtn?.props?.onClick?.(event)
await settle()
const undoInserts = chipActions.inserted.slice(beforeUndo)
expect('撤销写回原纯文本', undoInserts[0]?.text === '帮我改  这段' && undoInserts[0]?.span?.start === 5 && undoInserts[0]?.span?.end === 12, undoInserts)
expect('撤销同样不覆盖芯片', undoInserts.every((item) => item.span.end <= 4 || item.span.start >= 5), undoInserts)
expect('撤销全程不用 setDraft', chipActions.setDraftCalls.length === 0, chipActions.setDraftCalls)

// 3) 切走会话任务继续跑，回来时自动写入
const switchActions = {
  inserted: [],
  insertText(text, span) {
    this.inserted.push({ text, span })
    return true
  },
  captureInsertion: () => ({ start: 0, end: 0, draftRev: 2 }),
  setDraft() {},
  persistDraft() {},
  submit() {}
}
const switchA = (draftText) => ({
  sessionId: 's-switch-A',
  useInput: (selector) => selector({ draft: draftText, draftRev: 2, phase: 'plain', occurrences: [], claim: undefined }),
  inputActions: switchActions
})
const switchB = {
  sessionId: 's-switch-B',
  useInput: (selector) => selector({ draft: '草稿B', draftRev: 5, phase: 'plain', occurrences: [], claim: undefined }),
  inputActions: switchActions
}
react.__enter('btn-switch')
const switchTree = bar.component(switchA('草稿A'))
const switchBtn = find(switchTree, (n) => n.type === 'button' && n.props?.onClick)[0]
switchBtn.props.onClick(event)
// 立刻切到 B：组件复用、sessionId 改变；请求仍在飞
react.__enter('btn-switch')
bar.component(switchB)
await settle()
expect('切走后不把结果写进别的会话', switchActions.inserted.length === 0, switchActions.inserted)
react.__enter('btn-switch')
bar.component(switchA('草稿A'))
expect('切回后停放的结果自动写入', switchActions.inserted.length === 1 && switchActions.inserted[0].text === '重写后的提示词', switchActions.inserted)
react.__enter('btn-switch')
bar.component(switchA('重写后的提示词'))
react.__enter('btn-switch')
const switchBackTree = bar.component(switchA('重写后的提示词'))
expect('切回写入后同样可撤销', Boolean(find(switchBackTree, (n) => n.type === 'button' && n.props?.['data-undo'] === 'true')[0]))

// 4) UNCHANGED：不改稿、不报错，只提示无需改写
const unchangedActions = {
  inserted: 0,
  setDraftCalls: 0,
  insertText() {
    this.inserted += 1
    return true
  },
  captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
  setDraft() {
    this.setDraftCalls += 1
  },
  persistDraft() {},
  submit() {}
}
enhanceOverride = {
  ok: true,
  kind: 'unchanged',
  unchanged: true,
  text: '原稿',
  meta: { provider: 'deepseek', model: 'deepseek-chat', source: 'session', ms: 100, grown: false }
}
const unchangedProps = {
  sessionId: 's-unchanged',
  useInput: (selector) => selector({ draft: '原稿', draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }),
  inputActions: unchangedActions
}
react.__enter('btn-unchanged')
const unchangedTree = bar.component(unchangedProps)
const unchangedBtn = find(unchangedTree, (n) => n.type === 'button' && n.props?.onClick)[0]
await unchangedBtn.props.onClick(event)
await settle()
react.__enter('btn-unchanged')
const unchangedAfter = bar.component(unchangedProps)
const unchangedNote = find(unchangedAfter, (n) => n.props?.className === 'dsh-pe-note')[0]
expect('UNCHANGED 不改写草稿', unchangedActions.inserted === 0 && unchangedActions.setDraftCalls === 0, unchangedActions)
expect('UNCHANGED 提示无需改写', String(unchangedNote?.props?.children).includes('无需改写'), unchangedNote?.props)
enhanceOverride = null

// 5) 设置页上下文开关：默认勾选，取消后保存会带上 referenceContext:false
const ctxPanel = await panelWith('ctx-panel', { referenceContext: true })
const ctxCheckbox = find(ctxPanel.tree, (n) => n.type === 'input' && n.props?.type === 'checkbox')[0]
expect('设置页出现上下文勾选框', Boolean(ctxCheckbox) && ctxCheckbox.props.checked === true, ctxCheckbox?.props)
expect('设置页说明读什么上下文', JSON.stringify(ctxPanel.tree).includes('只读文字'), 'context hint missing')
ctxCheckbox?.props?.onChange?.({ target: { checked: false } })
const ctxDirty = renderPanel('ctx-panel')
const ctxSave = find(ctxDirty, (n) => n.type === 'button' && n.props?.children === '保存')[0]
expect('取消上下文后保存可点', Boolean(ctxSave) && ctxSave.props.disabled !== true, ctxSave?.props)
ctxSave?.props?.onClick?.(event)
await settle()
const ctxPost = fetchCalls.filter((c) => c.url.endsWith('/config') && c.init?.method === 'POST').at(-1)
expect('保存把 referenceContext:false 发给宿主', String(ctxPost?.init?.body).includes('"referenceContext":false'), ctxPost?.init?.body)

console.log(fail.length === 0 ? '\nCLIENT_HARNESS_OK' : `\nCLIENT_HARNESS_FAILED (${fail.length})`)
process.exitCode = fail.length === 0 ? 0 : 1
