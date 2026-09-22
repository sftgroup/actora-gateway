// Actora Gateway — 链上 `skills` 属性解析约定（parseSkillsAttribute）。
//
// 背景：托管对话（agentId 模式）的 skills 来自 agents.metadata_json，而 metadata_json
// 只由 tokenURI 解析结果 + 链上属性补齐而来。发布方通过 registerWithMetadata /
// setMetadata 写 `skills` 属性时，索引用的是 UTF-8 JSON 文本，这里锁定两种受支持形态：
//   - SkillDef[] → 进 metadata_json.attributes.skills（托管对话的可执行工具）
//   - string[]   → 进 skills 列（市场展示）
// 其余形态（坏 JSON / 空数组 / 混合数组 / 无 name）一律忽略，不能污染运行时。
import { describe, it, expect } from 'vitest'
import { parseSkillsAttribute } from '../src/services/agent-indexer'

const skillDef = (name: string) => ({
  name,
  description: `${name} 的说明`,
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  execution: { type: 'mcp', endpoint: 'https://relay.example.com/mcp', toolName: 'consult' },
})

describe('parseSkillsAttribute', () => {
  it('把 SkillDef[] 判为 defs（托管对话用）', () => {
    const raw = JSON.stringify([skillDef('consult'), skillDef('summarize')])
    const parsed = parseSkillsAttribute(raw)
    expect(parsed?.kind).toBe('defs')
    if (parsed?.kind !== 'defs') throw new Error('expected defs')
    expect(parsed.defs.map((d) => d.name)).toEqual(['consult', 'summarize'])
  })

  it('把纯字符串数组判为 names（市场展示列用）', () => {
    expect(parseSkillsAttribute(JSON.stringify(['consult', 'audit']))).toEqual({
      kind: 'names',
      names: ['consult', 'audit'],
    })
  })

  it('接受带多余字段（version/outputSchema）的 defs —— 不做白名单校验', () => {
    const raw = JSON.stringify([{ ...skillDef('consult'), version: '1.0.0', outputSchema: { type: 'object' } }])
    const parsed = parseSkillsAttribute(raw)
    expect(parsed?.kind).toBe('defs')
  })

  it('接受无 execution 的 defs（声明型技能，执行时由 loader 返回错误提示）', () => {
    const raw = JSON.stringify([{ name: 'consult', description: 'd', inputSchema: { type: 'object' } }])
    expect(parseSkillsAttribute(raw)?.kind).toBe('defs')
  })

  it('坏 JSON 返回 null', () => {
    expect(parseSkillsAttribute('{not json')).toBeNull()
    expect(parseSkillsAttribute('consult,audit')).toBeNull()
  })

  it('非数组 / 空数组 / 对象返回 null', () => {
    expect(parseSkillsAttribute(JSON.stringify({ skills: ['consult'] }))).toBeNull()
    expect(parseSkillsAttribute('[]')).toBeNull()
    expect(parseSkillsAttribute(JSON.stringify('consult'))).toBeNull()
  })

  it('混合数组（字符串 + 对象）返回 null，不半吞半吐', () => {
    expect(parseSkillsAttribute(JSON.stringify(['consult', skillDef('audit')]))).toBeNull()
  })

  it('缺少可用 name 的对象返回 null', () => {
    expect(parseSkillsAttribute(JSON.stringify([{ description: 'no name' }]))).toBeNull()
    expect(parseSkillsAttribute(JSON.stringify([{ name: '' }]))).toBeNull()
    expect(parseSkillsAttribute(JSON.stringify([null]))).toBeNull()
  })

  it('允许首尾空白，null/undefined/空串视为未设置', () => {
    expect(parseSkillsAttribute('  ["consult"]  ')?.kind).toBe('names')
    expect(parseSkillsAttribute('')).toBeNull()
    expect(parseSkillsAttribute('   ')).toBeNull()
    expect(parseSkillsAttribute(null)).toBeNull()
    expect(parseSkillsAttribute(undefined)).toBeNull()
  })
})
