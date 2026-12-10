/**
 * G23（0.2.7，issue #4）成本计算：纯函数部分。宿主读用量、工具输出、看板在下面几组里。
 */
import { describe, it, expect } from 'vitest'
import { addUsage, costOf, emptyUsage, money, perCallEstimate, tokens, validPrice, TYPICAL_CALL, summarizeUsage, usageText } from '../src/cost.ts'

describe('G23 成本 · 纯计算', () => {
  it('累计 usage：字段缺的按 0，负数和非数字不算', () => {
    const u = emptyUsage()
    addUsage(u, { inputTokens: 100, cacheReadTokens: 1000, outputTokens: 10 })
    addUsage(u, { inputTokens: 50, cacheWriteTokens: 7, outputTokens: -3, cacheReadTokens: 'x' })
    addUsage(u, undefined)
    expect(u).toEqual({ calls: 3, inputTokens: 150, cacheReadTokens: 1000, cacheWriteTokens: 7, outputTokens: 10 })
  })

  it('折算：四项 token × 各自单价（每百万）；缓存读 / 写没配就按输入价', () => {
    const u = { calls: 2, inputTokens: 1_000_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0, outputTokens: 500_000 }
    // DeepSeek V4-Pro 空闲价（元 / 百万）：未命中 4.5、命中 0.15、输出 13.5 ⇒ 4.5 + 0.3 + 6.75
    expect(costOf(u, { input: 4.5, cacheRead: 0.15, output: 13.5 })).toBe(11.55)
    // 没配缓存读价 ⇒ 按输入价，宁可算贵：4.5 + 9 + 6.75
    expect(costOf(u, { input: 4.5, output: 13.5 })).toBe(20.25)
    expect(costOf({ ...u, cacheWriteTokens: 1_000_000 }, { input: 1, output: 1, cacheWrite: 2 })).toBe(1 + 2 + 2 + 0.5)
  })

  it('一次典型调用的估算 = 2 万输入 + 13 万缓存读 + 2 千输出', () => {
    expect(TYPICAL_CALL).toMatchObject({ inputTokens: 20_000, cacheReadTokens: 130_000, outputTokens: 2_000 })
    // MiniMax-M3 标准档：输入 2.1、缓存读 0.42、输出 8.4 ⇒ 0.042 + 0.0546 + 0.0168
    expect(perCallEstimate({ input: 2.1, cacheRead: 0.42, output: 8.4 })).toBe(0.1134)
  })

  it('单价校验：input / output 必填、都得是非负有限数；多余字段丢掉', () => {
    expect(validPrice({ input: 1, output: 2, cacheRead: 0.1, junk: 9 })).toEqual({ input: 1, output: 2, cacheRead: 0.1 })
    expect(validPrice({ input: 1 })).toBeUndefined()
    expect(validPrice({ input: -1, output: 2 })).toBeUndefined()
    expect(validPrice({ input: 1, output: 2, cacheRead: Infinity })).toBeUndefined()
    expect(validPrice('1,2')).toBeUndefined()
  })

  it('显示：金额两位、很小的写 <0.01；token 过万写「万」', () => {
    expect(money(53.8412)).toBe('¥53.84')
    expect(money(0.004)).toBe('<¥0.01')
    expect(money(0)).toBe('¥0.00')
    expect(money(1.5, '$')).toBe('$1.50')
    expect(tokens(9_999)).toBe('9,999')
    expect(tokens(127_000)).toBe('12.7 万')
    expect(tokens(5_400_000)).toBe('540 万')
  })
})

// ───────────── 宿主适配层：按增量读会话记录、单价从哪来 ─────────────
import { DshPorts } from '../src/dsh-port.ts'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { toolOutput } from '../src/tool-output.ts'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'
import { PanelService, type PanelPort } from '../src/panel-service.ts'
import { Attribution } from '../src/attrib.ts'
import type { AllowedRoute } from '../src/core.ts'
import type { Price, Usage } from '../src/cost.ts'

/** 假宿主：每个会话一串事件，sessionPersistence.open(id).read(offset, n) 照真宿主的分页读。记下每次从哪读起。 */
function recordCtx() {
  const events = new Map<string, any[]>()
  const reads: Array<[string, number]> = []
  const ctx: any = {
    on() {},
    sessionPersistence: {
      flush: async () => {},
      open: async (id: string) => {
        if (!events.has(id)) throw new Error('session/not-found')
        return { read: async (offset: number, n: number) => { reads.push([id, offset]); return { events: (events.get(id) ?? []).slice(offset, offset + n) } }, close: async () => {} }
      },
    },
  }
  const msg = (provider: string, model: string, usage: Record<string, number>) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], source: { provider, model } }, usage } })
  return { ctx, events, reads, msg }
}

describe('G23 成本 · 宿主适配层', () => {
  it('按模型累计 assistant/message 的 usage；第二次只读新增的那几条', async () => {
    const f = recordCtx()
    f.events.set('exec-a', [{ type: 'user/message', data: {} }, f.msg('mock', 'mock-1', { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 }), f.msg('mock', 'mock-2', { inputTokens: 5, outputTokens: 1 })])
    const p = new DshPorts(f.ctx, { permissionPreset: 'x' })
    const by = await p.usage('exec-a')
    expect(Object.fromEntries(by)).toEqual({ 'mock/mock-1': { calls: 1, inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 10 }, 'mock/mock-2': { calls: 1, inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } })
    f.events.get('exec-a')!.push(f.msg('mock', 'mock-1', { inputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 3, outputTokens: 1 }), { type: 'turn/end', data: {} })
    f.reads.length = 0
    const by2 = await p.usage('exec-a')
    expect(by2.get('mock/mock-1')).toEqual({ calls: 2, inputTokens: 101, cacheReadTokens: 901, cacheWriteTokens: 3, outputTokens: 11 })
    expect(f.reads[0]).toEqual(['exec-a', 3]) // 从第 4 条读起，不从头
    // 会话不存在 ⇒ 空，不抛
    expect((await p.usage('nope')).size).toBe(0)
  })

  it('同一会话并发读只读一遍（不会重复累计）', async () => {
    const f = recordCtx()
    f.events.set('exec-a', [f.msg('mock', 'mock-1', { inputTokens: 10, outputTokens: 1 })])
    const p = new DshPorts(f.ctx, { permissionPreset: 'x' })
    const [a, b] = await Promise.all([p.usage('exec-a'), p.usage('exec-a')])
    expect(a.get('mock/mock-1')?.calls).toBe(1)
    expect(b.get('mock/mock-1')?.calls).toBe(1)
  })

  it('单价：memberModels 里的 price 优先，其次 pricing.models；不合法的当没配；币种默认 ¥', () => {
    const f = recordCtx()
    const p = new DshPorts(f.ctx, { permissionPreset: 'x',
      memberModels: [{ provider: 'mock', model: 'mock-1', price: { input: 9, output: 9 } }, { provider: 'mock', model: 'mock-3', price: { input: 'x' } as any }],
      pricing: { models: { 'mock/mock-1': { input: 1, output: 1 }, 'mock/mock-2': { input: 2, cacheRead: 0.5, output: 8 }, 'mock/mock-3': { input: 3, output: 3 } } } })
    expect(p.priceOf({ provider: 'mock', model: 'mock-1' })).toEqual({ input: 9, output: 9 })
    expect(p.priceOf({ provider: 'mock', model: 'mock-2' })).toEqual({ input: 2, cacheRead: 0.5, output: 8 })
    expect(p.priceOf({ provider: 'mock', model: 'mock-3' })).toEqual({ input: 3, output: 3 }) // 成员里那条坏了 ⇒ 退回 pricing
    expect(p.priceOf({ provider: 'mock', model: 'nope' })).toBeUndefined()
    expect(p.currency()).toBe('¥')
    expect(new DshPorts(f.ctx, { permissionPreset: 'x', pricing: { currency: ' $ ' } }).currency()).toBe('$')
  })
})

// ───────────── 工具与看板 ─────────────
class PricedPort extends FakeSessionPort {
  usageBy = new Map<string, Map<string, Usage>>()
  prices = new Map<string, Price>()
  cur = '¥'
  async usage(id: string) { return this.usageBy.get(id) ?? new Map() }
  priceOf(r: AllowedRoute) { return this.prices.get(`${r.provider}/${r.model}`) }
  currency() { return this.cur }
}
async function setup() {
  const store = tmpStore('cost'); const sport = new PricedPort(); const clock = fakeClock()
  const core = new Core(store, new Delivery(store, new FakeDeliveryPort(), clock), sport, clock, { idleGraceMs: 2000, timer: () => () => {} })
  await core.ensureMaster(tmpdir('mcwd'))
  return { store, sport, core, clock }
}
const tool = (core: Core, name: string) => (args: unknown) => core.toolsFor(MASTER_ID).find(x => x.name === name)!.run(args, MASTER_ID)
const U = (calls: number, inputTokens: number, cacheReadTokens: number, outputTokens: number): Usage => ({ calls, inputTokens, cacheReadTokens, cacheWriteTokens: 0, outputTokens })

describe('G23 成本 · master_models / master_sessions / 看板', () => {
  it('master_models：配了价的带 price、perCall，cheapest 是现在能用的里最便宜的；输出无损', async () => {
    const s = await setup()
    s.sport.models = [{ provider: 'mock', model: 'pro', available: true }, { provider: 'mock', model: 'flash', available: true }, { provider: 'mock', model: 'free', available: false }, { provider: 'mock', model: 'nop', available: true }]
    s.sport.prices.set('mock/pro', { input: 4.5, cacheRead: 0.15, output: 13.5 })
    s.sport.prices.set('mock/flash', { input: 1, cacheRead: 0.02, output: 4 })
    s.sport.prices.set('mock/free', { input: 0, output: 0 })
    const out = await tool(s.core, 'master_models')({}) as any
    const by = Object.fromEntries(out.models.map((m: any) => [m.model, m]))
    expect(by.pro.perCall).toBe(0.1365) // 0.09 + 0.0195 + 0.027
    expect(by.flash.perCall).toBe(0.0306) // 0.02 + 0.0026 + 0.008
    expect('perCall' in by.nop).toBe(false)
    expect(out.cheapest).toBe('mock/flash') // free 更便宜但现在用不了
    expect(out.currency).toBe('¥')
    expect(out.perCallMeans).toMatch(/2 万没命中缓存的输入 \+ 13 万缓存读取 \+ 2 千输出/)
    expect(JSON.stringify(toolOutput(out))).toBe(JSON.stringify(out))
  })

  it('master_models：清单里一个都没配价 ⇒ priceHint 说怎么配，不给 cheapest', async () => {
    const s = await setup()
    s.sport.models = [{ provider: 'mock', model: 'pro' }]
    const out = await tool(s.core, 'master_models')({}) as any
    expect(out.priceHint).toMatch(/pricing\.models.*memberModels\.allowed 每条的 price/)
    expect(out.cheapest).toBeUndefined()
  })

  it('master_sessions：每个会话 usage（配了价才有 cost，没配的列进 unpriced）+ 项目合计 spent', async () => {
    const s = await setup()
    await s.core.spawn({ name: 'a', cwd: tmpdir('a'), title: 'A' }, MASTER_ID)
    await s.core.spawn({ name: 'b', cwd: tmpdir('b'), title: 'B' }, MASTER_ID)
    s.sport.prices.set('mock/pro', { input: 4.5, cacheRead: 0.15, output: 13.5 })
    s.sport.usageBy.set('exec-a', new Map([['mock/pro', U(10, 1_000_000, 2_000_000, 500_000)]]))
    s.sport.usageBy.set('exec-b', new Map([['mock/pro', U(1, 0, 0, 1_000_000)], ['other/glm', U(3, 300, 0, 30)]]))
    const out = await tool(s.core, 'master_sessions')({}) as any
    const a = out.sessions.find((x: any) => x.id === 'exec-a'); const b = out.sessions.find((x: any) => x.id === 'exec-b')
    expect(a.usage).toMatchObject({ calls: 10, cost: 11.55 })
    expect(a.usage.unpriced).toBeUndefined()
    expect(b.usage).toMatchObject({ calls: 4, cost: 13.5, unpriced: ['other/glm'] })
    expect(out.spent).toMatchObject({ calls: 14, cost: 25.05, currency: '¥', unpriced: ['other/glm'] })
    expect(out.spent.note).toMatch(/只计 token/)
    expect(out.sessions.find((x: any) => x.id === MASTER_ID)?.usage).toBeUndefined() // 没用量的不带 usage
    expect(JSON.stringify(toolOutput(out))).toBe(JSON.stringify(out))
  })

  it('一个价都没配 ⇒ 只有 token，没有 cost', async () => {
    const s = await setup()
    await s.core.spawn({ name: 'a', cwd: tmpdir('a'), title: 'A' }, MASTER_ID)
    s.sport.usageBy.set('exec-a', new Map([['mock/pro', U(2, 100, 200, 10)]]))
    const out = await tool(s.core, 'master_sessions')({}) as any
    expect(out.sessions.find((x: any) => x.id === 'exec-a').usage).toMatchObject({ calls: 2, inputTokens: 100, cacheReadTokens: 200, outputTokens: 10, unpriced: ['mock/pro'] })
    expect('cost' in out.sessions.find((x: any) => x.id === 'exec-a').usage).toBe(false)
    expect('cost' in out.spent).toBe(false)
  })

  it('看板 usage 接口：每个有用量的会话 + 合计；端口不支持 ⇒ supported=false', async () => {
    const s = await setup()
    await s.core.spawn({ name: 'a', cwd: tmpdir('a'), title: 'A' }, MASTER_ID)
    s.sport.prices.set('mock/pro', { input: 1, output: 2 })
    s.sport.usageBy.set('exec-a', new Map([['mock/pro', U(1, 1_000_000, 0, 1_000_000)]]))
    const mkPanel = (core: Core) => new PanelService(s.store, core, new Attribution(s.store, core, s.clock), { promptUser: async () => {}, turnText: async () => undefined } as PanelPort, s.clock)
    const panel = mkPanel(s.core)
    const v = await panel.usageView() as any
    expect(v).toMatchObject({ supported: true, currency: '¥', total: { calls: 1, cost: 3 } })
    expect(Object.keys(v.sessions)).toEqual(['exec-a'])
    const plain = new Core(s.store, new Delivery(s.store, new FakeDeliveryPort(), s.clock), new FakeSessionPort(), s.clock, { idleGraceMs: 2000, timer: () => () => {} })
    expect(await mkPanel(plain).usageView()).toEqual({ supported: false })
  })
})

describe('G23 成本 · 总管守则', async () => {
  const { rolePrompt } = await import('../src/prompts.ts')
  it('总管守则有「成本」一节：先比 perCall、派大活先算账超了先问、一件活一个模型、读到行段、照 master_sessions 的数说', () => {
    const p = rolePrompt('master', 'm1', undefined, 'm1', { root: '/tmp/x' })
    expect(p).toMatch(/- 成本（/)
    expect(p).toMatch(/master_models 的 perCall/)
    expect(p).toMatch(/先用 master_ask_user 问一句再派/)
    expect(p).toMatch(/换模型会让它的缓存全部作废/)
    expect(p).toMatch(/写到文件和行段/)
    expect(p).toMatch(/master_sessions 的 usage \/ spent/)
    // 成员守则里没有（成员不挑模型）
    expect(rolePrompt('exec', 'exec-a', undefined, 'm1', { root: '/tmp/x' })).not.toMatch(/- 成本（/)
  })
})

describe('G23 成本 · 用量文字（同一会话混用配价和没配价的模型）', () => {
  const U2 = (calls: number, i: number, o: number) => ({ calls, inputTokens: i, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: o })
  const price = (k: string) => (k === 'mock/pro' ? { input: 1, output: 2 } : undefined)
  it('混用：金额只算配了价的那部分，并写明另有几次调用没配单价（不让部分金额看着像总花费）', () => {
    const s = summarizeUsage(new Map([['mock/pro', U2(3, 1_000_000, 1_000_000)], ['other/glm', U2(5, 100, 10)], ['other/kimi', U2(2, 50, 5)]]), price)
    expect(s.cost).toBe(3)
    expect(s.unpriced).toEqual(['other/glm', 'other/kimi'])
    expect(usageText(s)).toBe('10 次调用 · 输入 100 万 · 缓存读 0 · 输出 100 万 · 已配价部分约 ¥3.00，另有 7 次调用没配单价（other/glm、other/kimi），只计 token')
  })
  it('全配了价：只写「约 ¥X」；全没配：不出金额', () => {
    expect(usageText(summarizeUsage(new Map([['mock/pro', U2(1, 1_000_000, 0)]]), price), '$')).toBe('1 次调用 · 输入 100 万 · 缓存读 0 · 输出 0 · 约 $1.00')
    const none = usageText(summarizeUsage(new Map([['other/glm', U2(2, 300, 30)]]), price))
    expect(none).toBe('2 次调用 · 输入 300 · 缓存读 0 · 输出 30 · 没配单价，只计 token（other/glm）')
    expect(none).not.toMatch(/¥/)
  })
})
