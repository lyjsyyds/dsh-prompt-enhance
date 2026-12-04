// 预设声明冒烟：解析 bundle patch，核对预设行的形状与闸门文本。
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(process.env.DSH_PROFILE_PKG ?? 'C:/Users/99610/.dsh/profiles/desktop/package.json')
const YAML = require('yaml')

const patchPath = new URL('../cordis.patch.yml', import.meta.url)
const jsTag = { tag: 'tag:yaml.org,2002:js', resolve: (str) => ({ js: str }) }
const doc = YAML.parse(readFileSync(patchPath, 'utf8'), { customTags: [jsTag] })

let pass = 0
const fails = []
function expect(name, ok, detail) {
  if (ok) {
    pass += 1
    console.log('ok  ', name)
  } else {
    fails.push(name)
    console.log('FAIL', name, detail ?? '')
  }
}

const inserts = (doc ?? []).flatMap((row) => row.insert ?? [])
const ids = inserts.map((row) => row.id)
expect('patch 里有增强按钮行', ids.includes('prompt-enhance'), ids.join(','))
expect('patch 里有预设行', ids.includes('preset-step-gate'), ids.join(','))

const presetRow = inserts.find((row) => row.id === 'preset-step-gate')
expect('预设行指向 agent-preset', presetRow?.name === '@deepseek-ai/dsh-agent-preset', presetRow?.name)

const preset = presetRow?.config ?? {}
expect('预设 id 是 step-gate', preset.id === 'step-gate', preset.id)
expect('预设带显示名', typeof preset.name === 'string' && preset.name.length > 0, preset.name)
expect('预设带描述', typeof preset.description === 'string' && preset.description.length > 0, preset.description)
expect('预设带排序', Number.isFinite(preset.order), String(preset.order))

const kids = preset.plugins ?? []
expect('预设声明了子插件', kids.length >= 15, String(kids.length))
expect('子插件都有 id', kids.every((k) => typeof k.id === 'string' && k.id.length > 0))
expect('子插件都有 name', kids.every((k) => typeof k.name === 'string' && k.name.length > 0))

const byId = Object.fromEntries(kids.map((k) => [k.id, k]))
expect('挂上了 persona', byId.persona?.name === '@deepseek-ai/dsh-persona', byId.persona?.name)

const prefix = byId.persona?.config?.prefix ?? ''
expect('persona 携带闸门文本', prefix.length > 800, String(prefix.length))
for (const phrase of ['阶段 A · 澄清', '阶段 B · 框架', '阶段 C · 工具方案', '澄清完成前', '禁止编造事实', '[待填]', '【假设代替澄清】', '换路径不换目标']) {
  expect(`闸门文本含「${phrase}」`, prefix.includes(phrase))
}

for (const need of ['tool-fs', 'tool-fs-search', 'tool-ask-user', 'tool-todo', 'tool-web', 'tool-skill', 'agent-instructions', 'time-context']) {
  expect(`预设带 ${need}`, Boolean(byId[need]))
}
expect('bash/pwsh 按平台互斥', byId['tool-bash']?.disabled && byId['tool-pwsh']?.disabled)

// 与官方 standard 预设对比：子插件 id 集合不应凭空少东西（标准件缺失时跳过）
const standardPath = process.env.DSH_STANDARD_PRESET ?? 'D:/Agent/插件-dsh/_docs/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml'
if (existsSync(standardPath)) {
  const stdDoc = YAML.parse(readFileSync(standardPath, 'utf8'), { customTags: [jsTag] })
  const stdPreset = (stdDoc ?? []).flatMap((r) => r.insert ?? []).find((r) => r.config?.id === 'standard')
  const stdIds = new Set((stdPreset?.config?.plugins ?? []).map((k) => k.id))
  const ours = new Set(kids.map((k) => k.id))
  const missing = [...stdIds].filter((id) => !ours.has(id))
  expect('没漏掉 standard 的任何子插件', missing.length === 0, `missing: ${missing.join(',')}`)
  expect('多出来的只有闸门自己', [...ours].filter((id) => !stdIds.has(id)).length === 0, [...ours].filter((id) => !stdIds.has(id)).join(','))
} else {
  console.log('skip  没有 standard.patch.yml 可比对')
}

// 子插件的包名必须真在当前 DSH 里存在（防拼错、防换版本后子件消失）
const asarRoot = process.env.DSH_ASAR_PACKAGES ?? 'D:/APP/Deepseek harness/Body/resources/app.asar/dsh/node_modules/@deepseek-ai'
if (existsSync(asarRoot)) {
  const shipped = new Set(readdirSync(asarRoot))
  const missingPkg = []
  for (const kid of kids) {
    const name = String(kid.name ?? '')
    if (!name.startsWith('@deepseek-ai/')) continue
    const pkg = name.slice('@deepseek-ai/'.length).split('/')[0]
    if (!shipped.has(pkg)) missingPkg.push(name)
  }
  expect('子插件包都在安装里', missingPkg.length === 0, `missing: ${missingPkg.join(',')}`)
} else {
  console.log('skip  读不到 asar 包目录')
}

console.log(fails.length ? `\nPRESET_SMOKE_FAILED (${fails.length})` : '\nPRESET_SMOKE_OK')
process.exit(fails.length ? 1 : 0)
