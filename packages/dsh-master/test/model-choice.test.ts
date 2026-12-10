import { describe, it, expect, beforeEach } from 'vitest'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { toolOutput } from '../src/tool-output.ts'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

/**
 * 总管给成员挑模型（公开库 PR #2 的思路，G20 按审查补齐）：
 * 候选 = 授权清单（插件配置 memberModels.allowed 优先，其次宿主「子智能体 → 模型选择」）；
 * 选之前核宿主支持（0.2.1 没有 agent.model）+ 目录里现在有；都在建会话之前，不留半成品。
 * 宿主那一层（真的只改这个会话、不改全局默认、重启保持）在 e2e/g19-model.e2e.test.ts。
 */
function setup() {
  const store = tmpStore('model'); const dport = new FakeDeliveryPort(); const sport = new FakeSessionPort(); const clock = fakeClock()
  const timers: Array<{ fn: () => void; at: number }> = []
  const core = new Core(store, new Delivery(store, dport, clock), sport, clock, {
    idleGraceMs: 2000, timer: (fn, ms) => { const t = { fn, at: clock() + ms }; timers.push(t); return () => { timers.splice(timers.indexOf(t), 1) } },
  })
  return { store, dport, sport, clock, core }
}
const tool = (core: Core, caller: string, name: string) => {
  const t = core.toolsFor(caller).find(x => x.name === name)
  if (!t) throw new Error(`${caller} 没有工具 ${name}`)
  return (args: unknown) => t.run(args, caller)
}
type Sess = { id: string; model?: string; modelLive?: boolean }
const queued = (s: ReturnType<typeof setup>) => (['pending', 'delivered', 'error'] as const).flatMap(st => s.store.deliveriesByState(st))

describe('成员模型 · 总管自己挑', () => {
  let s: ReturnType<typeof setup>
  beforeEach(async () => {
    s = setup()
    await s.core.ensureMaster(tmpdir('mcwd'))
    s.sport.models = [
      { provider: 'wb-proxy', model: 'space-bunny', name: 'Space Bunny', available: true },
      { provider: 'wb-proxy', model: 'minimax-m3.1-flash', note: '快，琐碎的活用', available: true },
    ]
    s.sport.catalog = [{ provider: 'wb-proxy', model: 'space-bunny', name: 'Space Bunny' }, { provider: 'wb-proxy', model: 'minimax-m3.1-flash' }, { provider: 'mock', model: 'mock-1' }]
  })

  it('master_models 列授权清单 + 来源；没有的字段不出现（不带 undefined）', async () => {
    const out = await tool(s.core, MASTER_ID, 'master_models')({}) as { source: string; models: Record<string, unknown>[] }
    expect(out.source).toBe('host')
    expect(out.models.map(m => `${m.provider}/${m.model}`)).toEqual(['wb-proxy/space-bunny', 'wb-proxy/minimax-m3.1-flash'])
    expect(out.models[0]?.name).toBe('Space Bunny')
    expect(out.models[1]?.note).toBe('快，琐碎的活用')
    expect('name' in out.models[1]!).toBe(false)
    expect(JSON.stringify(toolOutput(out))).toBe(JSON.stringify(out))
  })

  it('清单是空的 ⇒ master_models 说明去哪里配（宿主设置或插件配置 memberModels）', async () => {
    s.sport.models = []
    const out = await tool(s.core, MASTER_ID, 'master_models')({}) as { source: string; models: unknown[]; hint?: string }
    expect(out).toMatchObject({ source: 'none', models: [] })
    // G23：路径是 DSH 0.2.2 里真实的位置（以前写的「设置 → 子智能体」不存在）
    expect(out.hint).toMatch(/「插件」→「内置插件配置」里的「子智能体」→「模型选择」/)
    expect(out.hint).toMatch(/允许 Agent 为子智能体选择模型/)
    expect(out.hint).not.toMatch(/设置 → 子智能体/)
    expect(out.hint).toMatch(/memberModels/)
  })

  it('master_spawn 带 model ⇒ 那个成员会话用这个模型', async () => {
    const out = await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'wb-proxy/minimax-m3.1-flash' }) as { model?: unknown }
    expect(s.sport.chosen.get('exec-a')).toEqual({ provider: 'wb-proxy', model: 'minimax-m3.1-flash' })
    expect(out.model).toEqual({ provider: 'wb-proxy', model: 'minimax-m3.1-flash' })
  })

  it('不同成员可以挑不同模型', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' })
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'b', cwd: tmpdir('b'), title: 'B', model: 'minimax-m3.1-flash' })
    expect(s.sport.chosen.get('exec-a')).toEqual({ provider: 'wb-proxy', model: 'space-bunny' })
    expect(s.sport.chosen.get('exec-b')).toEqual({ provider: 'wb-proxy', model: 'minimax-m3.1-flash' })
  })

  it('只写模型名也行（同一个模型名在清单里只出现一次）；出现两次要写全', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' })
    expect(s.sport.chosen.get('exec-a')).toEqual({ provider: 'wb-proxy', model: 'space-bunny' })
    s.sport.models.push({ provider: 'other', model: 'space-bunny' })
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'b', cwd: tmpdir('b'), title: 'B', model: 'space-bunny' })).rejects.toThrow(/不止一个.*provider\/model/s)
  })

  it('没写 model ⇒ 不指定（用 DSH 的默认模型）；说明里不再说「跟随总管」', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A' })
    expect(s.sport.chosen.get('exec-a')).toBeUndefined()
    const desc = s.core.toolsFor(MASTER_ID).find(t => t.name === 'master_spawn')!.description
    expect(desc).toMatch(/DSH 的默认模型/)
    expect(desc).not.toMatch(/跟随总管/)
  })

  it('清单外的模型被拒，报错里列出可选的；不建会话', async () => {
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'gpt-9' }))
      .rejects.toThrow(/不在授权清单里.*space-bunny/s)
    expect(s.store.getSession('exec-a')).toBeUndefined()
    expect(s.sport.ensured).not.toContain('exec-a')
  })

  it('没授权任何模型 ⇒ 不能挑；报错指向宿主设置和 memberModels，不提不存在的 modelCatalog 配置', async () => {
    s.sport.models = []
    const err = await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' }).then(() => '', e => String(e.message))
    expect(err).toMatch(/没有授权总管可挑的模型.*「内置插件配置」.*memberModels/s)
    expect(err).not.toMatch(/modelCatalog/)
  })

  it('DSH 0.2.1（宿主不支持只给一个会话选模型）⇒ 建会话之前就拒，提示升级；花名册里没有、宿主里也没建', async () => {
    s.sport.supported = false
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' }))
      .rejects.toThrow(/升级到 DSH 0\.2\.2/)
    expect(s.store.getSession('exec-a')).toBeUndefined()
    expect(s.sport.ensured).not.toContain('exec-a')
    expect(s.store.getMeta('model:exec-a')).toBeFalsy()
  })

  it('清单里有、但宿主目录里现在没有（提供方删了 / key 失效）⇒ 选之前就拒，列出能用的', async () => {
    s.sport.catalog = [{ provider: 'mock', model: 'mock-1' }]
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' }))
      .rejects.toThrow(/现在用不了.*mock\/mock-1/s)
    expect(s.store.getSession('exec-a')).toBeUndefined()
    s.sport.catalogError = 'boom'
    await expect(tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' })).rejects.toThrow(/读不到 DSH 的模型目录/)
  })

  it('master_sessions 显示宿主里的实际模型：用户在会话里手动换过也准；没加载显示最后一次指定的', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'minimax-m3.1-flash' })
    const one = async () => ((await tool(s.core, MASTER_ID, 'master_sessions')({})) as { sessions: Sess[] }).sessions.find(x => x.id === 'exec-a')
    expect(await one()).toMatchObject({ model: 'wb-proxy/minimax-m3.1-flash', modelLive: true })
    s.sport.current.set('exec-a', { provider: 'mock', model: 'mock-1' }) // 用户在会话里自己换了
    expect(await one()).toMatchObject({ model: 'mock/mock-1', modelLive: true })
    s.sport.live.delete('exec-a') // 会话没加载
    expect(await one()).toMatchObject({ model: 'wb-proxy/minimax-m3.1-flash', modelLive: false })
  })

  it('spawn 带 model 记一条 session/model 事件', async () => {
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A', model: 'space-bunny' })
    const ev = s.store.events({ session: 'exec-a', type: 'session/model' })
    expect(ev.map(e => JSON.parse(e.data))).toEqual([{ by: MASTER_ID, via: 'spawn', to: 'wb-proxy/space-bunny' }])
  })
})

describe('成员模型 · 换模型（master_set_model / 看板）', () => {
  let s: ReturnType<typeof setup>
  beforeEach(async () => {
    s = setup()
    await s.core.ensureMaster(tmpdir('mcwd'))
    s.sport.models = [{ provider: 'mock', model: 'mock-2' }]
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A' })
    s.sport.current.set('exec-a', { provider: 'mock', model: 'mock-1' })
  })

  it('master_set_model：换成清单里的，记 from / to；成员空闲时不带提示', async () => {
    const out = await tool(s.core, MASTER_ID, 'master_set_model')({ name: 'a', model: 'mock/mock-2' }) as Record<string, unknown>
    expect(out).toMatchObject({ id: 'exec-a', model: { provider: 'mock', model: 'mock-2' }, from: { provider: 'mock', model: 'mock-1' } })
    expect(out.note).toBeUndefined()
    expect(s.sport.current.get('exec-a')).toEqual({ provider: 'mock', model: 'mock-2' })
    expect(s.store.events({ session: 'exec-a', type: 'session/model' }).map(e => JSON.parse(e.data))).toEqual([{ by: MASTER_ID, via: 'set', to: 'mock/mock-2', from: 'mock/mock-1' }])
  })

  it('master_set_model：成员正在跑 ⇒ 照换，结果里提示下一步生效、缓存会掉', async () => {
    s.sport.live.set('exec-a', 'running')
    const out = await tool(s.core, MASTER_ID, 'master_set_model')({ name: 'exec-a', model: 'mock-2' }) as { note?: string }
    expect(out.note).toMatch(/下一步.*缓存/s)
  })

  it('master_set_model：清单外的拒；花名册里没有的拒；0.2.1 拒', async () => {
    await expect(tool(s.core, MASTER_ID, 'master_set_model')({ name: 'a', model: 'mock/mock-1' })).rejects.toThrow(/不在授权清单里/)
    await expect(tool(s.core, MASTER_ID, 'master_set_model')({ name: 'zz', model: 'mock/mock-2' })).rejects.toThrow(/花名册里没有/)
    s.sport.supported = false
    await expect(tool(s.core, MASTER_ID, 'master_set_model')({ name: 'a', model: 'mock/mock-2' })).rejects.toThrow(/升级/)
    expect(s.sport.current.get('exec-a')).toEqual({ provider: 'mock', model: 'mock-1' })
  })

  it('看板（用户）：目录里能用的都能选，不受授权清单限制；通知总管以用户为准（不叫醒）', async () => {
    const out = await s.core.setModelByUser('exec-a', 'other/mock-2')
    expect(out).toMatchObject({ model: { provider: 'other', model: 'mock-2' }, from: { provider: 'mock', model: 'mock-1' } })
    expect(s.store.events({ session: 'exec-a', type: 'session/model' }).map(e => JSON.parse(e.data)).at(-1)).toEqual({ by: 'user', via: 'panel', to: 'other/mock-2', from: 'mock/mock-1' })
    const note = queued(s).find(d => d.to_id === MASTER_ID && d.text.includes('用户在看板把 exec-a 的模型换成了 other/mock-2'))
    expect(note?.mode).toBe('inject')
    expect(note?.text).toMatch(/别自己用 master_set_model 改回去/)
    // Windows 真机（G20）：原来写「别用 master_set_model 改回去」太绝对，用户之后亲口让总管换，总管也拒绝了
    expect(note?.text).toMatch(/除非用户之后亲口让你换/)
  })

  it('看板（用户）：目录里没有的拒；格式不对拒；0.2.1 拒', async () => {
    await expect(s.core.setModelByUser('exec-a', 'mock/gpt-9')).rejects.toThrow(/现在用不了/)
    await expect(s.core.setModelByUser('exec-a', 'mock-2')).rejects.toThrow(/provider\/model/)
    s.sport.supported = false
    await expect(s.core.setModelByUser('exec-a', 'mock/mock-2')).rejects.toThrow(/升级/)
  })
})

describe('工具输出：宿主要无损 JSON', () => {
  it('toolOutput 去掉 undefined 字段（PR #2 的 master_models 在三个宿主版本上都栽在这）', () => {
    // toStrictEqual：toEqual 会忽略值为 undefined 的属性，钉不住（G20 变异 g20-undefined 第一次就是这样仍绿）
    expect(toolOutput({ models: [{ provider: 'p', model: 'm', name: undefined }] })).toStrictEqual({ models: [{ provider: 'p', model: 'm' }] })
    const o = toolOutput({ a: undefined, b: [undefined, 1] })
    expect(Object.keys(o)).toEqual(['b'])
    expect(o.b).toStrictEqual([null, 1])
  })
})
