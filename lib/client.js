// 蓝月提示词增强 — client 半边
//
// 挂点：conversation.input.right（composer 工具栏右侧簇的第一项，紧贴用量统计左侧）。
// 左键：取当前未发送草稿 → 宿主增强 → 原地写回；右键：打开设置页。
//
// 只依赖 react / react/jsx-runtime：设计系统原语（Button/Select/Modal…）不在 asar 的包
// 目录里，只存在于 web bundle 的模块表，属未公开依赖，这里自绘并用 --dsw-* 令牌上色。

window.__ModuleLoader__.load({
  id: 'dsh-prompt-enhance',
  factory(require) {
    const { jsx, jsxs } = require('react/jsx-runtime')
    const React = require('react')
    const { useEffect, useMemo, useRef, useState } = React

    // 设置弹层挂在 body 上：composer 内部任何 transform 都会让 position:fixed 失效。
    let createPortal = null
    try {
      createPortal = require('react-dom').createPortal
    } catch {
      createPortal = null
    }

    const API = '/api/dsh-prompt-enhance'
    const EXPECT_PROTO = 1
    const NOTE_TTL = 4000

    // ── 宿主通信 ────────────────────────────────────────────────────────────

    async function api(path, { method = 'GET', body, signal } = {}) {
      const response = await fetch(API + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        credentials: 'same-origin'
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!payload) {
        throw new Error(
          response.status === 404
            ? '宿主还没有加载这个插件，重启 DSH 后再试。'
            : `宿主返回了空响应（HTTP ${response.status}）。`
        )
      }
      if (!response.ok || payload.ok === false) {
        const error = payload.error || {}
        throw new Error(error.message || `请求失败（HTTP ${response.status}）。`)
      }
      return payload
    }

    // ── 样式 ────────────────────────────────────────────────────────────────

    const CSS = `
.dsh-pe-root { position: relative; display: inline-flex; align-items: center; }
.dsh-pe-btn {
  display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px;
  border-radius: 999px; border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.14));
  background: transparent; color: var(--dsw-alias-label-secondary, #5b6572);
  font: inherit; font-size: 12px; line-height: 1; white-space: nowrap; cursor: pointer;
  transition: background .15s ease, border-color .15s ease, color .15s ease;
}
.dsh-pe-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05));
  color: var(--dsw-alias-label-primary, #111);
}
.dsh-pe-btn:disabled { opacity: .55; cursor: default; }
.dsh-pe-btn[data-busy="true"] {
  border-color: var(--dsw-alias-state-business-primary, #247bbf);
  color: var(--dsw-alias-state-business-primary, #247bbf);
}
.dsh-pe-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #247bbf); outline-offset: 1px; }
.dsh-pe-spin { animation: dsh-pe-rotate 1s linear infinite; }
@keyframes dsh-pe-rotate { to { transform: rotate(360deg); } }
.dsh-pe-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}
.dsh-pe-chip {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));
  background: var(--dsw-alias-background-secondary, #fff);
  color: var(--dsw-alias-label-secondary, #555);
  border-radius: 999px;
  padding: 4px 11px;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  transition:
    background 0.15s ease,
    border-color 0.15s ease,
    color 0.15s ease;
}
.dsh-pe-chip:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.04));
}
.dsh-pe-chip[data-active='true'] {
  border-color: var(--dsw-alias-state-business-primary, #2b6dff);
  color: var(--dsw-alias-state-business-primary, #2b6dff);
  background: rgba(43, 109, 255, 0.1);
}

.dsh-pe-note {
  position: absolute; left: 50%; bottom: calc(100% + 6px); transform: translateX(-50%); z-index: 60;
  width: max-content; max-width: min(320px, 62vw);
  padding: 5px 9px; border-radius: 6px; pointer-events: none;
  background: var(--dsw-alias-bg-layer-3, #fff);
  border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1));
  box-shadow: 0 6px 18px rgba(0,0,0,.12);
  color: var(--dsw-alias-label-secondary, #5b6572);
  font-size: 12px; line-height: 1.5; white-space: normal;
  animation: dsh-pe-note-life 3.4s ease forwards;
}
@keyframes dsh-pe-note-life { 0%, 82% { opacity: 1; } 100% { opacity: 0; } }
.dsh-pe-note[data-error="true"] { color: var(--dsw-alias-label-error, #d33); }
.dsh-pe-mask {
  position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center;
  background: rgba(15, 17, 20, .32);
}
.dsh-pe-panel {
  width: min(540px, calc(100vw - 32px)); max-height: calc(100vh - 96px); overflow: auto;
  padding: 18px 20px 14px; border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-2, #fff); color: var(--dsw-alias-label-primary, #111);
  border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1));
  box-shadow: 0 18px 48px rgba(0,0,0,.22); font-size: 13px; line-height: 1.6;
}
.dsh-pe-head { display: flex; align-items: flex-start; gap: 10px; margin: 0 0 4px; padding-bottom: 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1)); }
.dsh-pe-title { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: .2px; }
.dsh-pe-sub { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary, #8a939f); font-size: 12px; line-height: 1.55; }
.dsh-pe-x {
  margin-left: auto; flex: none; width: 26px; height: 26px; border-radius: 8px; border: 0;
  background: transparent; color: var(--dsw-alias-label-tertiary, #8a939f); cursor: pointer;
  font-size: 16px; line-height: 1;
}
.dsh-pe-x:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06)); color: var(--dsw-alias-label-primary,#111); }
.dsh-pe-field {
  margin-top: 10px; padding: 12px 14px 13px; border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.09));
  background: var(--dsw-alias-bg-layer-3, rgba(0,0,0,.032));
}
.dsh-pe-field:first-of-type { margin-top: 14px; }
.dsh-pe-label {
  display: flex; align-items: center; gap: 6px;
  font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary, #111);
  letter-spacing: .2px;
}
.dsh-pe-label::before {
  content: ''; flex: none; width: 3px; height: 12px; border-radius: 2px;
  background: var(--dsw-alias-state-business-primary, #247bbf);
}
.dsh-pe-hint { margin: 6px 0 0; color: var(--dsw-alias-label-tertiary, #8a939f); font-size: 12px; line-height: 1.5; }
.dsh-pe-seg { display: inline-flex; flex-wrap: wrap; gap: 2px; margin-top: 8px; padding: 2px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, #fff);
  border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.dsh-pe-seg-btn {
  padding: 4px 12px; border: 0; border-radius: 6px; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary, #5b6572); font: inherit; font-size: 12px; line-height: 1.5;
}
.dsh-pe-seg-btn:hover:not([data-active="true"]) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05));
  color: var(--dsw-alias-label-primary, #111);
}
.dsh-pe-seg-btn[data-active="true"] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #247bbf) 14%, transparent);
  color: var(--dsw-alias-state-business-primary, #247bbf);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary, #247bbf) 32%, transparent);
}
.dsh-pe-selects { display: flex; gap: 8px; margin-top: 8px; }
.dsh-pe-select {
  flex: 1 1 0; min-width: 0; height: 28px; padding: 0 8px; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.14));
  background: var(--dsw-alias-bg-layer-2, #fff); color: var(--dsw-alias-label-primary, #111);
  font: inherit; font-size: 12px;
}
.dsh-pe-select:disabled { opacity: .5; }
.dsh-pe-inline { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.dsh-pe-input {
  flex: 1 1 0; min-width: 0; height: 28px; padding: 0 8px; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.14));
  background: var(--dsw-alias-bg-layer-2, #fff); color: var(--dsw-alias-label-primary, #111);
  font: inherit; font-size: 12px;
}
.dsh-pe-input:focus { outline: 2px solid var(--dsw-alias-state-business-primary, #247bbf); outline-offset: -1px; }
.dsh-pe-ghost {
  flex: none; height: 28px; padding: 0 10px; border-radius: 7px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.14));
  background: transparent; color: var(--dsw-alias-label-secondary, #5b6572);
  font: inherit; font-size: 12px;
}
.dsh-pe-ghost:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06)); }
.dsh-pe-ghost:disabled { opacity: .45; cursor: default; }
.dsh-pe-current { margin-top: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary, #5b6572); }
.dsh-pe-current code {
  padding: 1px 6px; border-radius: 5px; font-family: inherit;
  color: var(--dsw-alias-label-primary, #111);
  background: var(--dsw-alias-bg-layer-2, #fff);
  border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.09));
}
.dsh-pe-textarea {
  box-sizing: border-box; width: 100%; min-height: 72px; margin-top: 8px; padding: 8px 10px;
  border-radius: 8px; border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.14));
  background: var(--dsw-alias-bg-layer-2, #fff); color: var(--dsw-alias-label-primary, #111);
  font: inherit; font-size: 12px; line-height: 1.6; resize: vertical;
}
.dsh-pe-textarea:focus, .dsh-pe-select:focus { outline: 2px solid var(--dsw-alias-state-business-primary, #247bbf); outline-offset: -1px; }
.dsh-pe-actions { display: flex; align-items: center; gap: 8px; margin-top: 16px; padding-top: 14px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1)); }
.dsh-pe-spacer { margin-left: auto; }
.dsh-pe-action {
  height: 28px; padding: 0 14px; border-radius: 7px; font: inherit; font-size: 12px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.14));
  background: transparent; color: var(--dsw-alias-label-secondary, #5b6572);
}
.dsh-pe-action:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }
.dsh-pe-action[data-primary="true"] {
  border-color: transparent; color: #fff;
  background: var(--dsw-alias-state-business-primary, #247bbf);
}
.dsh-pe-action[data-primary="true"]:hover:not(:disabled) { filter: brightness(1.06); }
.dsh-pe-action:disabled { opacity: .55; cursor: default; }
.dsh-pe-status { margin-top: 10px; font-size: 12px; line-height: 1.5; }
.dsh-pe-status[data-kind="error"] { color: var(--dsw-alias-label-error, #d33); }
.dsh-pe-status[data-kind="ok"] { color: var(--dsw-alias-state-business-primary, #247bbf); }
.dsh-pe-warn { margin-top: 10px; padding: 6px 9px; border-radius: 6px; font-size: 12px; line-height: 1.5;
  color: var(--dsw-alias-state-warn-primary, #a86a00);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #a86a00) 12%, transparent); }
`

    const Style = () => jsx('style', { children: CSS })

    // ── 图标 ────────────────────────────────────────────────────────────────

    function Sparkle({ spinning }) {
      return jsxs('svg', {
        viewBox: '0 0 16 16',
        width: 12,
        height: 12,
        'aria-hidden': 'true',
        className: spinning ? 'dsh-pe-spin' : undefined,
        children: [
          jsx('path', {
            d: 'M8 1.2l1.35 3.9 3.9 1.35-3.9 1.35L8 11.7 6.65 7.8l-3.9-1.35 3.9-1.35z',
            fill: 'currentColor'
          }),
          jsx('path', {
            d: 'M12.6 10.4l.6 1.7 1.7.6-1.7.6-.6 1.7-.6-1.7-1.7-.6 1.7-.6z',
            fill: 'currentColor',
            opacity: '0.75'
          })
        ]
      })
    }

    // ── 设置面板 ────────────────────────────────────────────────────────────

/** 六套官方「额外要求」：点一下填进输入框，再点一次取消。 */
const OFFICIAL_EXTRAS = [
  {
    name: '保留原意',
    hint: '只修表达与结构，不加原文没有的要求',
    text: '只修正表达、结构与遗漏的约束，不添加原文没有的新要求；保持原意与原本的语法。'
  },
  {
    name: '可执行步骤',
    hint: '把模糊描述拆成编号步骤',
    text: '把模糊描述拆成编号步骤，每步写清动作、参数与预期结果，让另一个执行者能照着做完。'
  },
  {
    name: '补验收标准',
    hint: '给出可判定的完成条件',
    text: '补上可判定的验收标准：完成条件、检查方法、失败时的判定；不写「做好一点」这类软指标。'
  },
  {
    name: '约束与边界',
    hint: '平台、禁止项、输入输出',
    text: '明确约束与边界：目标平台与技术栈、禁止改动的部分、输入输出格式、做不成时的退回方式。'
  },
  {
    name: '结构化输出',
    hint: '固定小标题或表格',
    text: '要求固定结构输出：目标 / 输入 / 步骤 / 验收 四个小标题，必要时用表格；不写解释性前言。'
  },
  {
    name: '简洁直给',
    hint: '去掉客套与铺垫',
    text: '去掉客套、背景铺垫与重复，直接给能执行的内容；一句话说得清就不写两段。'
  }
]

    const EMPTY_FORM = {
      mode: 'session',
      provider: '',
      model: '',
      extraInstruction: '',
      strength: 'standard',
      maxChars: ''
    }

    // 与宿主 STRENGTH_IDS 同序；宿主下发表缺失时用它兜底，也用它校验回填值。
    const STRENGTH_IDS = ['minimal', 'brief', 'standard', 'detailed', 'deep', 'exhaustive']

    function toForm(config) {
      return {
        mode: config.mode === 'custom' ? 'custom' : 'session',
        provider: config.provider || '',
        model: config.model || '',
        extraInstruction: config.extraInstruction || '',
        strength: STRENGTH_IDS.includes(config.strength) ? config.strength : 'standard',
        maxChars:
          typeof config.maxChars === 'number' && Number.isFinite(config.maxChars)
            ? String(config.maxChars)
            : ''
      }
    }

    // 判断表单是否偏离已保存值：只比这六个字段，空串与缺省视为同值。
    function sameForm(a, b) {
      return (
        (a.mode || 'session') === (b.mode || 'session') &&
        (a.provider || '') === (b.provider || '') &&
        (a.model || '') === (b.model || '') &&
        (a.extraInstruction || '') === (b.extraInstruction || '') &&
        (a.strength || 'standard') === (b.strength || 'standard') &&
        String(a.maxChars ?? '') === String(b.maxChars ?? '')
      )
    }

    function SettingsPanel({ onClose, embedded = false }) {
      const [form, setForm] = useState(EMPTY_FORM)
      const [savedForm, setSavedForm] = useState(EMPTY_FORM)
      const [catalog, setCatalog] = useState(null)
      const [current, setCurrent] = useState(null)
      const [limits, setLimits] = useState(null)
      const [loading, setLoading] = useState(true)
      const [loadError, setLoadError] = useState('')
      const [warning, setWarning] = useState('')
      const [status, setStatus] = useState(null)
      const [saving, setSaving] = useState(false)

      useEffect(() => {
        let alive = true
        const load = async () => {
          const [configResult, modelsResult] = await Promise.allSettled([api('/config'), api('/models')])
          if (!alive) return
          const problems = []
          if (configResult.status === 'fulfilled') {
            const payload = configResult.value
            if (typeof payload.proto === 'number' && payload.proto !== EXPECT_PROTO) {
              problems.push('界面与宿主版本不一致，请重启 DSH 后重新打开本面板。')
            }
            const next = toForm(payload.config || EMPTY_FORM)
            setForm(next)
            setSavedForm(next)
            if (payload.limits) setLimits(payload.limits)
            if (payload.warning) setWarning(payload.warning)
          } else {
            problems.push(configResult.reason?.message || '读取设置失败。')
          }
          if (modelsResult.status === 'fulfilled') {
            const payload = modelsResult.value
            setCatalog(payload.groups || [])
            setCurrent(payload.current || null)
            if (payload.warning && !warning) setWarning(payload.warning)
          } else {
            problems.push(modelsResult.reason?.message || '读取模型列表失败。')
          }
          setLoadError(problems.join(' '))
          setLoading(false)
        }
        void load()
        return () => {
          alive = false
        }
      }, [])

      const provider = useMemo(() => {
        if (!catalog) return null
        return catalog.find((group) => group.id === form.provider) || catalog[0] || null
      }, [catalog, form.provider])

      const models = provider ? provider.models : []

      const patch = (next) => setForm((previous) => ({ ...previous, ...next }))

      const chooseProvider = (id) => {
        const group = catalog?.find((entry) => entry.id === id)
        patch({ provider: id, model: group?.models?.[0]?.id || '' })
      }

      const save = async () => {
        setSaving(true)
        setStatus(null)
        try {
          const payload = await api('/config', { method: 'POST', body: form })
          const next = toForm(payload.config || form)
          setForm(next)
          setSavedForm(next)
          setStatus({ kind: 'ok', text: '已保存。' })
        } catch (error) {
          setStatus({ kind: 'error', text: error.message })
        } finally {
          setSaving(false)
        }
      }

      const reset = () => {
        setForm({ ...EMPTY_FORM })
        setStatus(null)
      }

      const needProvider = form.mode === 'custom' && (!form.provider || !form.model)
      // 与已保存值一致时「保存」不可点：界面得能看出有没有未落盘的改动。
      const dirty = !sameForm(form, savedForm)
      const currentLabel = current
        ? `${current.provider} / ${current.model}`
        : '尚未解析到会话模型'

      // 强度档位：优先用宿主下发的表，宿主不可用时回落到内置同一套数值。
      const strengthList =
        limits && Array.isArray(limits.strengths) && limits.strengths.length > 0
          ? limits.strengths
          : [
              { id: 'minimal', name: '极简', chars: 150 },
              { id: 'brief', name: '精简', chars: 300 },
              { id: 'standard', name: '标准', chars: 600 },
              { id: 'detailed', name: '详细', chars: 1200 },
              { id: 'deep', name: '深入', chars: 2000 },
              { id: 'exhaustive', name: '彻底', chars: 3000 }
            ]
      const floorRatio =
        limits && typeof limits.floorRatio === 'number' && limits.floorRatio > 0
          ? limits.floorRatio
          : 0.75
      const typedChars = Number(form.maxChars)
      // 自定义字数不设上下限：只要是不小于 1 的整数就生效。
      const customValid = form.maxChars !== '' && Number.isInteger(typedChars) && typedChars > 0
      const presetChars = strengthList.find((item) => item.id === form.strength)?.chars ?? 600
      const effectiveChars = customValid ? typedChars : presetChars
      const floorChars = Math.max(1, Math.ceil(effectiveChars * floorRatio))

      const body = jsxs('div', {
        className: 'dsh-pe-panel',
        onClick: (event) => event.stopPropagation(),
        role: embedded ? undefined : 'dialog',
        'aria-label': '蓝月提示词增强设置',
        children: [
          jsx(Style, {}),
          jsxs('div', {
            className: 'dsh-pe-head',
            children: [
              jsxs('div', {
                children: [
                  jsx('h2', { className: 'dsh-pe-title', children: '蓝月提示词增强' }),
                  jsx('p', {
                    className: 'dsh-pe-sub',
                    children:
                      '左键点输入框旁的「增强」，把未发送的草稿改写成更完整、可直接执行的提示词；右键打开这里。'
                  })
                ]
              }),
              embedded
                ? null
                : jsx('button', {
                    type: 'button',
                    className: 'dsh-pe-x',
                    'aria-label': '关闭',
                    onClick: onClose,
                    children: '×'
                  })
            ]
          }),

          jsxs('div', {
            className: 'dsh-pe-field',
            children: [
              jsx('span', { className: 'dsh-pe-label', children: '增强模型' }),
              jsxs('div', {
                className: 'dsh-pe-seg',
                role: 'radiogroup',
                'aria-label': '增强模型来源',
                children: [
                  jsx('button', {
                    type: 'button',
                    role: 'radio',
                    'aria-checked': form.mode === 'session',
                    className: 'dsh-pe-seg-btn',
                    'data-active': String(form.mode === 'session'),
                    onClick: () => patch({ mode: 'session' }),
                    children: '跟随会话主模型'
                  }),
                  jsx('button', {
                    type: 'button',
                    role: 'radio',
                    'aria-checked': form.mode === 'custom',
                    className: 'dsh-pe-seg-btn',
                    'data-active': String(form.mode === 'custom'),
                    onClick: () => {
                      const first = catalog?.[0]
                      patch({
                        mode: 'custom',
                        provider: form.provider || first?.id || '',
                        model: form.model || first?.models?.[0]?.id || ''
                      })
                    },
                    children: '指定模型'
                  })
                ]
              }),
              form.mode === 'session'
                ? jsxs('p', {
                    className: 'dsh-pe-current',
                    children: ['当前会话模型：', jsx('code', { children: currentLabel })]
                  })
                : jsxs('div', {
                    className: 'dsh-pe-selects',
                    children: [
                      jsx('select', {
                        className: 'dsh-pe-select',
                        'aria-label': '服务商',
                        value: form.provider,
                        disabled: loading || !catalog || catalog.length === 0,
                        onChange: (event) => chooseProvider(event.target.value),
                        children: (catalog || []).map((group) =>
                          jsx('option', { value: group.id, children: group.name }, group.id)
                        )
                      }),
                      jsx('select', {
                        className: 'dsh-pe-select',
                        'aria-label': '模型',
                        value: form.model,
                        disabled: loading || models.length === 0,
                        onChange: (event) => patch({ model: event.target.value }),
                        children: models.map((model) =>
                          jsx('option', { value: model.id, children: model.name }, model.id)
                        )
                      })
                    ]
                  }),
              jsx('p', {
                className: 'dsh-pe-hint',
                children:
                  form.mode === 'session'
                    ? '宿主会从本会话的请求头里读出当前模型，随会话切换自动跟随。'
                    : '增强固定用这个模型，不影响会话本身的模型。'
              })
            ]
          }),

          jsxs('div', {
            className: 'dsh-pe-field',
            children: [
              jsx('span', { className: 'dsh-pe-label', children: '增强强度' }),
              jsx('div', {
                className: 'dsh-pe-seg',
                role: 'radiogroup',
                'aria-label': '增强强度',
                children: strengthList.map((item) =>
                  jsx(
                    'button',
                    {
                      type: 'button',
                      role: 'radio',
                      'aria-checked': form.strength === item.id,
                      className: 'dsh-pe-seg-btn',
                      'data-active': String(form.strength === item.id),
                      onClick: () => patch({ strength: item.id }),
                      children: `${item.name} · ${item.chars} 字`
                    },
                    item.id
                  )
                )
              }),
              jsxs('div', {
                className: 'dsh-pe-inline',
                children: [
                  jsx('input', {
                    type: 'text',
                    className: 'dsh-pe-input',
                    inputMode: 'numeric',
                    placeholder: '自定义字数，任意正整数（留空跟随强度档）',
                    value: form.maxChars,
                    onChange: (event) => patch({ maxChars: event.target.value }),
                    children: undefined
                  }),
                  jsx('button', {
                    type: 'button',
                    className: 'dsh-pe-ghost',
                    onClick: () => patch({ maxChars: '' }),
                    disabled: form.maxChars === '',
                    title: form.maxChars === '' ? '自定义字数已是空的' : '清空自定义字数，回到档位',
                    children: '清除'
                  })
                ]
              }),
              jsx('p', {
                className: 'dsh-pe-hint',
                children: customValid
                  ? `生效区间：${floorChars}–${effectiveChars} 字（自定义 ${effectiveChars} 字）`
                  : form.maxChars === ''
                    ? `生效区间：${floorChars}–${effectiveChars} 字（跟随「${strengthList.find((item) => item.id === form.strength)?.name || '标准'}」档）`
                    : '自定义字数要写成大于 0 的整数；当前按所选档位执行'
              }),
              jsx('p', {
                className: 'dsh-pe-hint',
                children: `低于 ${floorChars} 字会自动补写，高于 ${effectiveChars} 字会自动压短，不会把不合格的稿子直接塞回输入框。`
              })
            ]
          }),

          jsxs('div', {
            className: 'dsh-pe-field',
            children: [
              jsx('span', { className: 'dsh-pe-label', children: '额外增强要求' }),
              jsx('div', {
                className: 'dsh-pe-presets',
                role: 'group',
                'aria-label': '官方预设要求',
                children: OFFICIAL_EXTRAS.map((item) =>
                  jsx(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-pe-chip',
                      title: item.hint,
                      'data-active': String(form.extraInstruction === item.text),
                      onClick: () =>
                        patch({ extraInstruction: form.extraInstruction === item.text ? '' : item.text }),
                      children: item.name
                    },
                    item.name
                  )
                )
              }),
              jsx('textarea', {
                className: 'dsh-pe-textarea',
                maxLength: 2000,
                rows: 3,
                placeholder: '可选。点上面的标签一键填入，也能自己写：保留原有口气 / 多给验收标准 / 按测试同学的口吻写。',
                value: form.extraInstruction,
                onChange: (event) => patch({ extraInstruction: event.target.value })
              }),
              jsx('p', {
                className: 'dsh-pe-hint',
                children: '再点一次取消选中；这条追加在内置策略之后，冲突时以它为准。'
              })
            ]
          }),

          warning ? jsx('div', { className: 'dsh-pe-warn', children: warning }) : null,
          loadError ? jsx('div', { className: 'dsh-pe-status', 'data-kind': 'error', children: loadError }) : null,

          jsxs('div', {
            className: 'dsh-pe-actions',
            children: [
              jsx('button', {
                type: 'button',
                className: 'dsh-pe-action',
                onClick: reset,
                disabled: saving,
                children: '恢复默认'
              }),
              jsx('span', { className: 'dsh-pe-spacer' }),
              jsx('button', {
                type: 'button',
                className: 'dsh-pe-action',
                'data-primary': 'true',
                onClick: save,
                disabled: saving || loading || needProvider || !dirty,
                title: needProvider
                  ? '先选一个服务商和模型'
                  : dirty
                    ? undefined
                    : '当前设置已保存，没有改动',
                children: saving ? '保存中…' : dirty ? '保存' : '已保存'
              })
            ]
          }),

          status
            ? jsx('div', {
                className: 'dsh-pe-status',
                'data-kind': status.kind,
                role: 'status',
                children: status.text
              })
            : null
        ]
      })

      if (embedded) return body
      return jsx('div', {
        className: 'dsh-pe-mask',
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) onClose()
        },
        children: body
      })
    }

    // ── 工具栏按钮 ──────────────────────────────────────────────────────────

    const NO_INPUT = { draft: '', draftRev: 0, phase: 'plain' }
    const readEmpty = (selector) => selector(NO_INPUT)

    function EnhanceButton(props) {
      const { sessionId, inputActions } = props
      const read = typeof props.useInput === 'function' ? props.useInput : readEmpty

      const draft = read((state) => state.draft) || ''
      const phase = read((state) => state.phase) || 'plain'

      const [busy, setBusy] = useState(false)
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [note, setNote] = useState(null)

      const draftRef = useRef(draft)
      const abortRef = useRef(null)
      const noteTimer = useRef(null)
      const rootRef = useRef(null)

      useEffect(() => {
        draftRef.current = draft
      }, [draft])

      useEffect(
        () => () => {
          if (noteTimer.current) clearTimeout(noteTimer.current)
          abortRef.current?.abort()
        },
        []
      )

      const flash = (text, isError) => {
        if (noteTimer.current) clearTimeout(noteTimer.current)
        setNote(text ? { text, isError: !!isError, at: Date.now() } : null)
        if (text) {
          noteTimer.current = setTimeout(() => setNote(null), NOTE_TTL)
        }
      }

      // 一开始打字就把提示收回去，别挡视线。
      useEffect(() => {
        if (!note) return
        setNote(null)
        if (noteTimer.current) clearTimeout(noteTimer.current)
      }, [draft])

      // 点别处、按 Esc 立刻收起提示；点按钮自己不算，否则刚弹出就被自己关掉。
      useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const dismiss = () => {
          if (noteTimer.current) clearTimeout(noteTimer.current)
          setNote(null)
        }
        const onPointerDown = (event) => {
          const root = rootRef.current
          const target = event && event.target
          if (root && target && typeof root.contains === 'function' && root.contains(target)) return
          dismiss()
        }
        const onKeyDown = (event) => {
          if (event && event.key === 'Escape') dismiss()
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [])

      // 右键（含 Shift+F10 的等价物）打开设置页，别让应用的其他右键菜单抢走。
      const openSettings = (event) => {
        event.preventDefault()
        event.stopPropagation()
        setSettingsOpen(true)
      }

      useEffect(() => {
        if (!settingsOpen) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') setSettingsOpen(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [settingsOpen])

      const run = async () => {
        if (busy) {
          abortRef.current?.abort()
          return
        }
        if (!inputActions) {
          flash('这个会话不支持改写', true)
          return
        }
        const sent = typeof draftRef.current === 'string' ? draftRef.current : typeof draft === 'string' ? draft : ''
        if (!sent.trim()) {
          flash('先写点东西再点增强', true)
          return
        }
        if (phase !== 'plain') {
          flash('这轮正在发送，稍后再试', true)
          return
        }

        const controller = new AbortController()
        abortRef.current = controller
        setBusy(true)
        flash(null)
        const startedAt = Date.now()

        try {
          const payload = await api('/enhance', {
            method: 'POST',
            body: { sessionId, text: sent },
            signal: controller.signal
          })
          const next = typeof payload.text === 'string' ? payload.text : ''
          if (!next.trim()) throw new Error('模型没有返回文本。')
          if ((draftRef.current || '') !== sent) {
            flash('草稿改过了，没覆盖', true)
            return
          }
          inputActions.setDraft(next)
          const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
          const model = payload.meta?.model ? ` · ${payload.meta.model}` : ''
          const shape = payload.meta?.expanded
            ? ` · 补到 ${payload.meta.length} 字`
            : payload.meta?.under
              ? ` · 不足 ${payload.meta.floor} 字`
              : payload.meta?.truncated
                ? ' · 已压到上限'
                : ''
          flash(`已增强${model} · ${payload.meta?.length ?? '?'} 字 · ${seconds}s${shape}`, false)
        } catch (error) {
          if (error && (error.name === 'AbortError' || /aborted/i.test(error.message || ''))) {
            flash('已取消', false)
          } else {
            flash(error.message || '增强失败。', true)
          }
        } finally {
          abortRef.current = null
          setBusy(false)
        }
      }

      if (!inputActions) return null

      const disabled = phase !== 'plain' && !busy

      const panel = settingsOpen ? jsx(SettingsPanel, { onClose: () => setSettingsOpen(false) }) : null
      const mountedPanel = panel && createPortal ? createPortal(panel, document.body) : panel

      return jsxs('span', {
        className: 'dsh-pe-root',
        ref: rootRef,
        children: [
          jsx(Style, {}),
          jsx('button', {
            type: 'button',
            className: 'dsh-pe-btn',
            'data-busy': String(busy),
            disabled,
            'aria-busy': busy ? 'true' : undefined,
            title: '蓝月提示词增强（右键设置）',
            onMouseDown: (event) => event.preventDefault(),
            onClick: run,
            onContextMenu: openSettings,
            children: [
              jsx(Sparkle, { spinning: busy }),
              jsx('span', { children: busy ? '增强中' : '增强' }),
              jsx('span', { style: { display: 'none' }, children: '蓝月提示词增强' })
            ]
          }),
          note
            ? jsx('span', {
                key: String(note.at),
                className: 'dsh-pe-note',
                'data-error': String(note.isError),
                role: 'status',
                onAnimationEnd: () => setNote(null),
                children: note.text
              })
            : null,
          mountedPanel
        ]
      })
    }

    function SettingsSection() {
      return jsx(SettingsPanel, { embedded: true })
    }

    // ── 注册 ────────────────────────────────────────────────────────────────

    return {
      inject: ['slots'],
      apply(ctx) {
        const disposers = []

        // 插槽名在宿主版本间可能增删：按优先级逐个试，第一个挂上就停。
        const mountAt = (names, options, component) => {
          for (const name of names) {
            let attempted = false
            let thrown = null
            try {
              ctx.slots.inject(name, () => {
                attempted = true
                const dispose = ctx.slots.register({ ...options, name }, component)
                if (typeof dispose === 'function') disposers.push(dispose)
              })
            } catch (error) {
              thrown = error
            }
            if (thrown) {
              console.warn(`[prompt-enhance] 插槽 ${name} 不可用，换下一个`, thrown)
              continue
            }
            if (attempted) return name
            return name // 回调是异步的，交给它自己完成
          }
          return null
        }

        mountAt(['conversation.input.right', 'conversation.input.left', 'conversation.composer.dock'], {
          id: 'prompt-enhance',
          order: 10,
          inject: () => ({})
        }, EnhanceButton)

        mountAt(['settings.section'], {
          id: 'prompt-enhance-settings',
          order: 70,
          label: () => '蓝月提示词增强',
          inject: () => ({})
        }, SettingsSection)

        ctx.effect(
          () => () => {
            for (const dispose of disposers.splice(0)) {
              try {
                dispose()
              } catch {
                /* 卸载期异常吞掉即可 */
              }
            }
          },
          'dsh-prompt-enhance: dispose slot registrations'
        )
      }
    }
  }
})
