import { describe, it, expect } from 'vitest'
import { DshPorts, llmCatalog } from '../src/dsh-port.ts'
import { pausedSection, rolePrompt } from '../src/prompts.ts'

// G24：DSH 0.3.0 去掉了 sessionController.modelCatalog，模型目录改由插件照宿主算法从 ctx.llm 现算
const llm = (o: { fail?: string[]; empty?: string[] } = {}) => ({
  listProviders: () => [{ id: 'mock', name: 'Mock' }, { id: 'broken', name: 'Broken' }, { id: 'nokey', name: 'NoKey' }],
  listModels: async (id: string) => {
    if (o.fail?.includes(id) || id === 'broken') throw new Error('provider down')
    if (o.empty?.includes(id) || id === 'nokey') return []
    return [{ id: 'mock-1', name: 'Mock 1' }, { id: 'mock-2', name: 'Mock 2' }, { name: 'no id' }]
  },
})

describe('G24 llmCatalog（0.3.0 上的模型目录）', () => {
  it('列不出模型的提供方跳过、空的不算可路由，模型只留有 id 的、名字照宿主给的', async () => {
    const c = await llmCatalog({ llm: llm() })
    expect(c.routableProviders).toEqual(['mock'])
    expect(c.groups).toEqual([{ id: 'mock', name: 'Mock', models: [{ id: 'mock-1', name: 'Mock 1' }, { id: 'mock-2', name: 'Mock 2' }] }])
  })
  it('宿主两种接口都没有 ⇒ 报清楚，不返回空目录假装没模型', async () => {
    await expect(llmCatalog({})).rejects.toThrow(/模型目录接口/)
  })
})

describe('G24 catalogModels：有 sessionController.modelCatalog（0.2.x）用它，没有（0.3.0）用 ctx.llm', () => {
  const ctx = (withOld: boolean) => ({
    sessionController: withOld ? { modelCatalog: async () => ({ routableProviders: ['old'], groups: [{ id: 'old', name: 'Old', models: [{ id: 'o-1', name: 'O 1' }] }] }) } : {},
    llm: llm(),
    agents: { get: () => undefined, list: () => [] },
    on() {},
    get: () => undefined,
  })
  it('0.2.x：照旧走 sessionController.modelCatalog', async () => {
    const c = await new DshPorts(ctx(true), { permissionPreset: 'x' }).catalogModels()
    expect(c).toEqual([{ provider: 'old', model: 'o-1', name: 'O 1', providerName: 'Old' }])
  })
  it('0.3.0：sessionController 没有 modelCatalog ⇒ 从 ctx.llm 算（带显示名）', async () => {
    const c = await new DshPorts(ctx(false), { permissionPreset: 'x' }).catalogModels()
    expect(c).toEqual([
      { provider: 'mock', model: 'mock-1', name: 'Mock 1', providerName: 'Mock' },
      { provider: 'mock', model: 'mock-2', name: 'Mock 2', providerName: 'Mock' },
    ])
  })
})

describe('G24 暂停段拆成单独的系统提示段', () => {
  it('pausedSection 单独可用；总管守则正文不传 paused 时不含暂停那节', () => {
    const p = { at: '2026-12-15 0140', by: 'user', reason: '先停一下' }
    expect(pausedSection(p)).toMatch(/^## 这个项目已暂停（2026-12-15 0140，用户在看板上点的：先停一下）/)
    expect(rolePrompt('master', 'm1', '/h.md', 'm1', { root: '/r' })).not.toContain('这个项目已暂停')
  })
})
