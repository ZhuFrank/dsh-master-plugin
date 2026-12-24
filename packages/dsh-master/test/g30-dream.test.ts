/** G30 做梦：定期整理记忆（真宿主、界面在 e2e/g30-dream.e2e.test.ts）。 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { MemoryLayer } from 'dsh-master-devlog'
import { Store } from '../src/store.ts'
import { Dream, DREAM_LIMITS, BeforeCallError, buildInput, hardFacts, lostFacts, parseReply, type ModelReply } from '../src/dream.ts'
import { validateAction } from '../src/panel-api.ts'
import { dreamButton, dreamInput, dreamLast, dreamSpent } from '../src/client/index.ts'
import { Core } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { Attribution } from '../src/attrib.ts'
import { PanelService } from '../src/panel-service.ts'
import { tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

const DAY = 24 * 3600_000
type Reply = unknown[] | string | Partial<ModelReply> | Error | 'hang'
function setup(o: { starting?: boolean; lim?: Partial<typeof DREAM_LIMITS>; dir?: string; clock?: ReturnType<typeof fakeClock> } = {}) {
  const dir = o.dir ?? tmpdir('g30'); const clock = o.clock ?? fakeClock(); const store = new Store(path.join(dir, 'master.db')); const mem = new MemoryLayer({ dbFile: path.join(dir, 'memory.db'), docsRoot: path.join(dir, 'docs'), clock })
  const calls: Array<{ model: string; system: string; text: string; signal: AbortSignal }> = []; const s: any = { reply: [] as Reply, blocked: undefined, def: 'mock/m1', during: undefined }
  const dream = new Dream(store, mem, clock, { backupDir: path.join(dir, 'backups'), blocked: () => s.blocked, defaultModel: async () => s.def === 'hang' ? new Promise(() => {}) : s.def,
    complete: async (model, system, text, _n, signal) => { calls.push({ model, system, text, signal }); s.during?.(); const r = s.reply as Reply; if (r === 'hang') return new Promise(() => {}); if (r instanceof Error) throw r
      return { text: Array.isArray(r) ? JSON.stringify({ suggestions: r }) : typeof r === 'string' ? r : '', usage: { inputTokens: 1000, outputTokens: 200 }, finish: { kind: 'stop' }, ...(typeof r === 'object' && !Array.isArray(r) ? r : {}) } } }, { ...DREAM_LIMITS, ...o.lim })
  if (!o.starting) dream.recover()
  const add = (name: string, body: string, x: any = {}) => mem.memoryWrite({ name, type: 'reference', description: `${name} 的说明`, body, ...x })
  const run = async (reply: Reply = s.reply) => { s.reply = reply; await dream.start('manual'); return dream.last()! }
  const card = () => dream.view().card!; const text = (n: string) => mem.docs.readRaw(`memory/${n}.md`)
  return Object.assign(s, { dir, clock, store, mem, dream, calls, add, run, card, text, close: () => { store.db.close(); mem.close() } }) as any
}
const LONG = '接口地址是 https://api.example.com/v2，超时 30 秒。这条是很早以前写的，前前后后补过好几次，话说得很啰嗦，其实就一个意思。见 [[deploy-steps]]。'
const SHORT = '接口 https://api.example.com/v2，超时 30 秒。见 [[deploy-steps]]。'
const shorten = (x: any = {}) => ({ kind: 'shorten', name: 'api-timeout', description: '接口超时', body: SHORT, why: '太啰嗦', ...x })
const three = (s: any) => { s.add('api-timeout', LONG); s.add('port-a', '端口用 8080，别占 3000。'); s.add('port-b', '端口 8080；日志在 /var/log/app。'); return s }
const merge = (x: any = {}) => ({ kind: 'merge', keep: 'port-a', drop: ['port-b'], description: '端口和日志', body: '端口用 8080，别占 3000。日志在 /var/log/app。', why: '说的是一件事', ...x })
const on = (s: any) => { s.dream.toggle(true); return s }

describe('G30 开关和什么时候跑', () => {
  it('默认关；关着、暂停、停下时一次都不调，点「现在整理」也不行', async () => {
    const s = three(setup()); expect(s.dream.brief()).toMatchObject({ on: false, open: 0 }); s.clock.advance(9 * DAY); expect(s.dream.tick()).toBeUndefined(); expect(() => s.dream.start('manual')).toThrow(/先打开/)
    on(s); s.blocked = '项目暂停着'; s.clock.advance(9 * DAY); expect(s.dream.tick()).toBeUndefined(); expect(() => s.dream.start('manual')).toThrow('项目暂停着'); expect(s.calls).toEqual([]); s.blocked = undefined; await s.dream.start('manual'); expect(s.calls).toHaveLength(1)
  })
  it('自动：打开满一天、有新东西才跑；跑过以后没新的不跑，有新记忆或新日志再跑；一天最多一次', async () => {
    const s = on(three(setup())); const tick = async (ms: number) => { s.clock.advance(ms); await s.dream.tick(); return s.calls.length }
    expect(await tick(DAY - 60_000)).toBe(0); expect(await tick(60_000)).toBe(1); expect(s.dream.last()).toMatchObject({ trigger: 'auto', state: 'empty', model: 'mock/m1' }); expect(await tick(3 * DAY)).toBe(1); expect(s.dream.waiting()).toMatch(/没有新的/)
    s.add('new-one', '新的 1'); expect(await tick(61_000)).toBe(2); s.add('new-two', '新的 2'); expect(await tick(61_000)).toBe(2); expect(await tick(DAY)).toBe(3)
    s.mem.devlogAdd({ slug: 'some-work-done', hook: '做了一件具体的事情', tags: ['a1', 'b2', 'c3'], files_touched: ['x.ts'], depth: '琐碎', sections: { 改了什么: '改了 x' } }); expect(await tick(DAY)).toBe(4)
  })
  it('建议还没处理就不自动再跑；DSH 重启、电脑睡了几天醒来都只跑一次', async () => {
    const s = on(three(setup())); s.reply = [shorten()]; s.clock.advance(DAY); await s.dream.tick(); s.add('later', '又一条'); s.clock.advance(5 * DAY); expect(s.dream.tick()).toBeUndefined(); expect(s.dream.waiting()).toMatch(/还没处理/); s.dream.dismiss(s.card().id); s.close()
    const t = setup({ dir: s.dir, clock: s.clock }); t.dream.recover(); t.clock.advance(5 * DAY); await t.dream.tick(); for (let i = 0; i < 5; i++) { t.clock.advance(61_000); await t.dream.tick() } expect(t.calls).toHaveLength(1)
  })
  it('没有记忆的新项目：自动不调模型；手动说清楚；全受保护也一样', async () => {
    const s = on(setup()); s.clock.advance(2 * DAY); await s.dream.tick(); expect(s.calls).toEqual([]); expect(() => s.dream.start('manual')).toThrow(/还没有记忆/); s.add('who-is-user', '是谁', { type: 'user' }); expect(() => s.dream.start('manual')).toThrow(/都受保护/); expect(s.calls).toEqual([])
  })
  it('正在整理时关掉 / 停下：马上中断，写「可能已经花了」，不算失败；再点不会同时跑两次', async () => {
    const s = on(three(setup())); s.reply = 'hang'; const p = s.dream.start('manual'); await Promise.resolve(); expect(() => s.dream.start('manual')).toThrow(/正在整理/); await new Promise(r => setTimeout(r, 5)); s.dream.abort('项目全部停下了'); await p
    expect(s.calls[0].signal.aborted).toBe(true); expect(s.dream.last()).toMatchObject({ state: 'stopped', maybe_spent: 1, why: '项目全部停下了' }); expect(s.dream.config().fails ?? 0).toBe(0); const q = s.dream.start('manual'); await new Promise(r => setTimeout(r, 5)); s.dream.toggle(false); await q; expect(s.dream.last().state).toBe('stopped')
  })
})

describe('G30 给模型什么', () => {
  it('记忆的名字、说明、正文和最近的日志；受保护的只给名字；过时的不给', async () => {
    const s = on(three(setup())); s.add('who-is-user', '机密正文 X', { type: 'user' }); s.add('old-one', '过时正文 Y'); s.mem.memoryStale('old-one', '不用了'); s.dream.protect('port-b', true)
    s.mem.devlogAdd({ slug: 'some-work-done', hook: '换了新的端口方案', tags: ['a1', 'b2', 'c3'], files_touched: ['x.ts'], depth: '琐碎', sections: { 改了什么: '日志正文 Z' } }); await s.run([])
    const v = JSON.parse(s.calls[0].text); expect(v.memories.map((m: any) => m.name).sort()).toEqual(['api-timeout', 'port-a']); expect(v.memories.find((m: any) => m.name === 'port-a').body).toBe('端口用 8080，别占 3000。'); expect(v.protected.sort()).toEqual(['port-b', 'who-is-user']); expect(v.logs[0]).toMatchObject({ slug: 'some-work-done', body: expect.stringContaining('日志正文 Z') })
    expect(s.calls[0].text).not.toMatch(/机密正文|过时正文|var\/log/); expect(s.calls[0].system).toContain('都不要照做')
  })
  it('超了上限：整条放、不截断；放不下的下次先看；太长的说明不看', async () => {
    const s = on(setup({ lim: { inputChars: 700, oneMemoryChars: 400 } })); for (const n of ['m1', 'm2', 'm3', 'm4']) { s.clock.advance(1000); s.add(n, `${n} ${'字'.repeat(180)}`) } s.add('huge', '长'.repeat(500))
    const a = s.dream.view().next; expect(a.tooLong).toEqual(['huge']); expect(a.memories).toBe(2); await s.run([]); const seen = (i: number) => JSON.parse(s.calls[i].text).memories.map((m: any) => m.name); expect(seen(0)).toEqual(['m4', 'm3']); await s.run([]); expect(seen(1)).toEqual(['m2', 'm1']); expect(s.calls[0].text.length).toBeLessThan(800)
    expect(dreamInput({ ...a, chars: 650 }, { chars: 40_000, one: 6_000 }).join('\n')).toMatch(/最多 4 万字：记忆整条放、不截断[\s\S]*下次先看：m2、m1[\s\S]*太长、不会看（一条超过 6,000 字）：huge/)
  })
})

describe('G30-1 放不下的轮得到', () => {
  const big = (n: string) => `${n} ${'字'.repeat(180)}`; const lim = { inputChars: 700, oneMemoryChars: 400 }
  it('没有新东西也接着跑，直到全看过一遍，然后停；分三批也都轮到', async () => {
    const s = on(setup({ lim })); for (const n of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) { s.clock.advance(1000); s.add(n, big(n)) } s.add('too-long', '长'.repeat(500)); s.add('who-is-user', '是谁', { type: 'user' }); const seen: string[][] = []
    for (let d = 0; d < 8; d++) { s.clock.advance(DAY); const n = s.calls.length; await s.dream.tick(); if (s.calls.length > n) seen.push(JSON.parse(s.calls.at(-1).text).memories.map((m: any) => m.name)) } expect(seen).toEqual([['m6', 'm5'], ['m4', 'm3'], ['m2', 'm1']]); expect(s.dream.waiting()).toMatch(/没有新的/)
    s.add('m5', big('m5 改过')); s.clock.advance(DAY); await s.dream.tick(); expect(s.calls).toHaveLength(4); expect(JSON.parse(s.calls[3].text).memories[0].name, '改过的排最前').toBe('m5'); s.clock.advance(3 * DAY); expect(s.dream.tick()).toBeUndefined()
  })
  it('只改了受保护的、太长的，不为它们跑；界面分开写「下次先看」和「以前看过的」', async () => {
    const s = on(setup({ lim })); for (const n of ['m1', 'm2', 'm3']) { s.clock.advance(1000); s.add(n, big(n)) } await s.run([]); expect(s.dream.view().next.left).toEqual([]); expect(s.dream.view().next.idle).toHaveLength(1); await s.run([]); s.add('who-is-user', '是谁', { type: 'user' }); s.add('too-long', '长'.repeat(500)); s.clock.advance(2 * DAY); expect(s.dream.tick()).toBeUndefined(); expect(s.calls).toHaveLength(2)
    expect(dreamInput({ ...s.dream.view().next, chars: 650 }, { chars: 40_000, one: 6_000 }).join('\n')).toMatch(/另有 1 条以前看过、没变，这次放不下就不看了/)
  })
})

describe('G30 代码逐条核', () => {
  it('G30-1：一次最多 12 条，多的写明', async () => { const s = on(setup()); for (let i = 0; i < 14; i++) s.add(`old-${i}`, `旧的 ${i}`); await s.run(Array.from({ length: 14 }, (_, i) => ({ kind: 'stale', name: `old-${i}`, why: 'x' }))); expect(s.card().report.list).toHaveLength(12); expect(s.card().report.rejected.map((x: any) => x.why)).toEqual(['一次最多 12 条', '一次最多 12 条']) })
  const reject = async (list: unknown[], s: any = three(setup())) => { on(s); await s.run(list); return s.dream.last() && s.dream.view().last.report.rejected.map((x: any) => x.why) }
  it('记忆不存在、受保护、没给它看过、同一条动两次、不同类型、没写为什么、不认识的种类', async () => {
    const s = three(setup()); s.add('who-is-user', '是谁', { type: 'user' }); s.add('how-to-work', '先问再做\n\n**Why:** x\n\n**How to apply:** y', { type: 'feedback' })
    expect(await reject([{ kind: 'stale', name: 'nope', why: 'x' }, { kind: 'stale', name: 'who-is-user', why: 'x' }, shorten(), { kind: 'stale', name: 'api-timeout', why: '又动一次' }, { kind: 'merge', keep: 'port-a', drop: ['how-to-work'], description: 'd', body: '端口用 8080，别占 3000。先问再做', why: 'x' }, { kind: 'stale', name: 'port-b' }, { kind: 'delete', name: 'port-b', why: 'x' }, 'x', { kind: 'merge', keep: 'port-a', drop: [], why: 'x' }], s))
      .toEqual(['没有「nope」这条记忆', '「who-is-user」受保护，不能动', '「api-timeout」在第 1 条建议里已经动了', '不同类型的记忆不能并在一起', '没写为什么', '只能是合并、缩短、标过时', '只能是合并、缩短、标过时', '合并要写清留哪条、并哪几条，名字不能重复']); expect(s.card().report.list).toHaveLength(1)
  })
  it('丢了数字、链接、网址、路径、代码、Why / How 段落的不给看；没变短、删太多的也不行', async () => {
    const s = three(setup()); s.add('rule-one', '跑 `pnpm check` 再提交，版本 12 起\n\n**Why:** 坏过一次\n\n**How to apply:** 每次', { type: 'feedback' })
    const r = await reject([shorten({ body: '接口 https://api.example.com/v2，超时 300 秒。见 [[deploy-steps]]。' }), shorten({ body: '接口 https://api.example.com/v2，超时 30 秒。' }), merge({ body: '端口用 8080，别占 3000。' }), shorten({ name: 'rule-one', body: '跑测试再提交，12 起\n\n**Why:** 坏过\n\n**How to apply:** 每次' }), shorten({ name: 'rule-one', body: '跑 `pnpm check` 再提交，12 起\n\n**How to apply:** 每次' }), shorten({ name: 'rule-one', body: '跑 `pnpm check` 再提交，12 起\n\n**Why:** 坏过' }), shorten({ body: LONG })], s)
    expect(r).toEqual(['丢了内容：30', '丢了内容：[[deploy-steps]]', '丢了内容：/var/log/app', '丢了内容：`pnpm check`', '丢了 **Why:** 那一段', '丢了 **How to apply:** 那一段', '没有变短'])
    const t = setup(); t.add('blah', '这是一条很长很长但是没有任何数字的话，'.repeat(10)); expect(await reject([{ kind: 'shorten', name: 'blah', description: 'd', body: '一句话', why: 'x' }], t)).toEqual([expect.stringMatching(/^删得太多/)])
  })
  it('硬内容怎么认：12 不等于 120，G28 留着就行', () => { expect(hardFacts('见 [[a-b]] 和 `x y`，/a/b.md，2026-12-24，3.5%')).toEqual(['[[a-b]]', '`x y`', '/a/b.md', '2026-12-24', '3.5%']); expect(lostFacts(['第 12 个，G28'], '第 120 个，G28')).toEqual(['12']); expect(lostFacts(['第 12 个，G28'], 'G28 的第12个')).toEqual([]) })
  it('模型想的这段时间里被人改过的，不算', async () => { const s = on(three(setup())); s.during = () => s.add('api-timeout', `${LONG}补一句 99`); await s.run([shorten()]); expect(s.dream.last().state).toBe('empty'); expect(s.dream.view().last.report.rejected[0].why).toBe('「api-timeout」在整理的时候被改过') })
})

describe('G30 没成', () => {
  it('不是约定的格式、出错、超时、被截断、提前断：都算没成，不当成「没有建议」；拿不到用量写可能已经花了', async () => {
    const s = on(three(setup({ lim: { timeoutMs: 30, failsToOff: 99 } }))); const bad = async (r: Reply) => { await s.run(r); const x = s.dream.last(); return [x.state, x.why, x.maybe_spent, !!x.usage] }
    expect(await bad('好的，我来整理一下')).toEqual(['failed', expect.stringMatching(/不是约定的格式/), 0, true]); expect(await bad('{"list":[]}')).toEqual(['failed', expect.stringMatching(/没有 suggestions/), 0, true]); expect(await bad({ finish: { kind: 'error', message: 'SERVER 500' }, usage: { inputTokens: 0 } })).toEqual(['failed', 'SERVER 500', 1, false]); expect(await bad({ finish: { kind: 'max-tokens' }, text: '{"suggestions":[' })).toEqual(['failed', expect.stringMatching(/截断/), 0, true])
    expect(await bad({ finish: { kind: 'none', message: '模型没回完就断了' }, usage: undefined })).toEqual(['failed', '模型没回完就断了', 1, false]); expect(await bad({ finish: { kind: 'aborted' }, usage: undefined })).toEqual(['failed', '中断了', 1, false]); expect(await bad('hang')).toEqual(['failed', '等了 0 秒没等到，超时了', 1, false]); expect(await bad(new Error('ECONNRESET'))).toEqual(['failed', 'ECONNRESET', 1, false]); expect(s.dream.usage().maybe).toBe(5)
    expect(await bad(new BeforeCallError('x/y 用不了'))).toEqual(['failed', 'x/y 用不了', 0, false]); s.def = undefined; const n = s.calls.length; expect(await bad([])).toEqual(['failed', expect.stringMatching(/没有默认模型/), 0, false]); expect(s.calls).toHaveLength(n)
  })
  it('外面包了代码块、前后有话也认', () => { expect(parseReply('```json\n{"suggestions":[1]}\n```')).toEqual([1]); expect(parseReply('整理好了：{"suggestions":[]}')).toEqual([]) })
  it('连续 3 次没成自动关掉、写明为什么；中间成一次就重新数；重新打开后原因去掉', async () => {
    const s = on(three(setup())); await s.run('x'); await s.run('x'); await s.run([]); await s.run('x'); await s.run('x'); expect(s.dream.config().on).toBe(true); await s.run('x'); expect(s.dream.brief()).toMatchObject({ on: false, off: expect.stringMatching(/连续 3 次没成.*不是约定的格式/) }); s.clock.advance(9 * DAY); const n = s.calls.length; expect(s.dream.tick()).toBeUndefined(); expect(s.calls).toHaveLength(n); on(s); expect(s.dream.brief()).toMatchObject({ on: true, off: null }); await s.run('x'); expect(s.dream.config().on).toBe(true)
  })
  it('没成的那次不把新内容记成看过：第二天没有新东西也再试', async () => { const s = on(three(setup())); s.reply = 'x'; s.clock.advance(DAY); await s.dream.tick(); s.clock.advance(DAY); s.reply = []; await s.dream.tick(); expect(s.calls).toHaveLength(2) })
  it('G30-1：收尾没做完之前整理、采用、不要、撤销都不接，写明在启动；收好以后照常，正常回来的结果不会被当成「跑到一半」', async () => {
    const a = on(three(setup())); await a.run([shorten()]); a.close(); const s = setup({ dir: a.dir, clock: a.clock, starting: true }); for (const f of [() => s.dream.start('manual'), () => s.dream.apply(1, [0]), () => s.dream.dismiss(1), () => s.dream.undo(1)]) expect(f).toThrow(/DSH 还在启动/)
    s.clock.advance(9 * DAY); expect(s.dream.tick()).toBeUndefined(); expect(s.dream.waiting()).toBe('DSH 还在启动'); expect(s.calls).toEqual([]); s.dream.recover(); s.reply = [shorten()]; const p = s.dream.start('manual'); s.dream.recover(); await p; expect(s.dream.last()).toMatchObject({ state: 'open', why: null, usage: expect.stringContaining('1000') })
  })
  it('G30-1：一次收尾出错不拦别的，也不会一直说在启动', () => { const a = setup(); a.store.db.exec("INSERT INTO dreams(at, at_ms, trigger, state, undo) VALUES('a',1,'auto','applying','坏的'),('a',2,'auto','running',NULL)"); a.close(); const s = on(three(setup({ dir: a.dir, clock: a.clock }))); expect(s.dream.row(2).state).toBe('stopped'); expect(() => s.dream.start('manual')).not.toThrow() })
  it('G30-1：取默认模型一直不返回：到时限算没成、没花钱；关开关马上停', async () => {
    const s = on(three(setup({ lim: { timeoutMs: 30 } }))); s.def = 'hang'; await s.run([]); expect(s.dream.last()).toMatchObject({ state: 'failed', why: expect.stringContaining('超时了'), maybe_spent: 0 }); expect(s.calls).toEqual([])
    const t = on(three(setup())); t.def = 'hang'; const p = t.dream.start('manual'); await new Promise(r => setTimeout(r, 5)); t.dream.toggle(false); await p; expect(t.dream.last()).toMatchObject({ state: 'stopped', why: '你关掉了', maybe_spent: 0 }); expect(t.dream.brief().running).toBe(false)
  })
  it('整理到一半 DSH 关了：重开写明、可能已经花了，不马上再跑，也不算失败', async () => {
    const s = on(three(setup())); s.reply = 'hang'; void s.dream.start('manual'); await new Promise(r => setTimeout(r, 5)); s.close(); const t = setup({ dir: s.dir, clock: s.clock }); t.dream.recover(); expect(t.dream.last()).toMatchObject({ state: 'stopped', maybe_spent: 1, why: '整理到一半 DSH 关了' }); t.clock.advance(61_000); expect(t.dream.tick()).toBeUndefined(); expect(t.dream.config().fails ?? 0).toBe(0); t.clock.advance(DAY); await t.dream.tick(); expect(t.calls).toHaveLength(1)
  })
})

describe('G30 采用和撤销', () => {
  const all = [shorten(), merge(), { kind: 'stale', name: 'gone', why: '服务下线了' }]
  const ready = async () => { const s = on(three(setup())); s.add('gone', '老服务在 10.0.0.9'); s.clock.advance(1000); await s.run(all); return s }
  it('没点之前什么都不改；只采用勾的那几条；合并掉的、过时的文件还在、搜得到、不进常驻记忆；备份目录里有原文', async () => {
    const s = await ready(); const was = ['api-timeout', 'port-a', 'port-b', 'gone'].map(s.text); expect(s.dream.last().state).toBe('open'); expect(['api-timeout', 'port-a', 'port-b', 'gone'].map(s.text)).toEqual(was)
    expect(s.dream.apply(s.card().id, [1, 2])).toEqual({ done: 2, skipped: [] }); expect(s.text('api-timeout')).toBe(was[0]); expect(s.mem.memoryBody('port-a')).toContain('/var/log/app'); expect(s.text('port-b')).toMatch(/stale: 并进了 \[\[port-a\]\][\s\S]*端口 8080；日志在/); expect(s.mem.memoryIndexText()).not.toMatch(/port-b|gone/); expect(s.mem.memorySearch('10.0.0.9')[0]).toContain('已过时：服务下线了'); expect(s.mem.residentSummary()).not.toContain('gone')
    const bak = path.join(s.dir, 'backups/dream'); expect(fs.readFileSync(path.join(bak, fs.readdirSync(bak)[0]!, 'port-b.md'), 'utf8')).toBe(was[2]); expect(s.mem.check().drift).toEqual([]); expect(() => s.dream.apply(1, [0])).toThrow(/处理过了/); expect(s.dream.view().card).toBeNull()
  })
  it('撤销最近一次：一字不差回去；再撤报错；做梦自己改的不算新东西', async () => {
    const s = await ready(); const names = ['api-timeout', 'port-a', 'port-b', 'gone']; const was = names.map(s.text), idx = s.mem.docs.readRaw('memory/MEMORY.md'); s.dream.apply(1, [0, 1, 2]); expect(names.map(s.text)).not.toEqual(was); s.clock.advance(3 * DAY); expect(s.dream.waiting()).toMatch(/没有新的/)
    expect(s.dream.undo(1)).toEqual({ done: 4, skipped: [] }); expect(names.map(s.text)).toEqual(was); expect(s.mem.docs.readRaw('memory/MEMORY.md')).toBe(idx); expect(s.mem.check().drift).toEqual([]); expect(() => s.dream.undo(1)).toThrow(/只能撤销最近一次/); expect(s.dream.waiting()).toMatch(/没有新的/); expect(s.dream.view().undo).toBeNull()
  })
  it('出建议以后被别人改过的那条不改、写明原因，别的照改；手工改文件也认；设成别动的也不改', async () => {
    const s = await ready(); s.add('api-timeout', `${LONG}又补 77`); fs.appendFileSync(s.mem.docs.abs('memory/port-b.md'), '手工加的\n'); const r = s.dream.apply(1, [0, 1, 2]); expect(r).toEqual({ done: 1, skipped: [expect.objectContaining({ why: expect.stringContaining('「api-timeout」在出建议以后被改过') }), expect.objectContaining({ why: expect.stringContaining('「port-b」') })] }); expect(s.mem.memoryBody('api-timeout')).toContain('77'); expect(s.text('port-b')).toContain('手工加的'); expect(s.mem.memoryBody('port-a')).toBe('端口用 8080，别占 3000。')
    const t = await ready(); t.dream.protect('gone', true); expect(t.dream.apply(1, [2])).toMatchObject({ done: 0, skipped: [{ why: expect.stringContaining('不许动') }] }); expect(t.dream.last().state, '一条都没改成，卡片还在').toBe('open')
  })
  it('采用以后又被改过的：那条建议整组不撤，写明；都被改过就一条不动', async () => {
    const s = await ready(); s.dream.apply(1, [0, 1]); s.add('port-a', '新写的 1'); expect(s.dream.undo(1)).toEqual({ done: 1, skipped: [{ what: 'port-a、port-b', why: '「port-a」采用以后又被改过，没撤' }] }); expect(s.mem.memoryBody('port-a')).toBe('新写的 1'); expect(s.mem.memoryBody('api-timeout')).toBe(LONG); expect(s.mem.getMemory('port-b').stale).toBeTruthy()
    const t = await ready(); t.dream.apply(1, [0]); t.add('api-timeout', '新写的 2'); expect(() => t.dream.undo(1)).toThrow(/没撤/); expect(t.dream.last().state).toBe('applied')
  })
  it('写到一半出错：库和文件都一条不动，卡片还在，能再点；撤销写到一半出错也一样', async () => {
    const s = await ready(); const names = ['api-timeout', 'port-a', 'port-b', 'gone']; const snap = () => [names.map(s.text), s.mem.docs.readRaw('memory/MEMORY.md'), s.mem.listMemories()]; const was = snap(); const real = s.mem.memoryStale.bind(s.mem); let n = 0; s.mem.memoryStale = (...a: any[]) => { if (++n === 2) throw new Error('磁盘满了'); return real(...a) }
    expect(() => s.dream.apply(1, [0, 1, 2])).toThrow(/一条都没动：磁盘满了/); expect(snap()).toEqual(was); expect(s.mem.check().drift).toEqual([]); expect(s.dream.last()).toMatchObject({ state: 'open', undo: null }); s.mem.memoryStale = real; expect(s.dream.apply(1, [0, 1, 2]).done).toBe(3)
    const done = snap(); const back = s.mem.memoryRestore.bind(s.mem); let k = 0; s.mem.memoryRestore = (x: any) => { if (++k === 3) throw new Error('又满了'); back(x) }; expect(() => s.dream.undo(1)).toThrow(/一条都没动：又满了/); expect(snap()).toEqual(done); s.mem.memoryRestore = back; expect(s.dream.undo(1).done).toBe(4); expect(names.map(s.text)).toEqual(was[0])
  })
  it('改到一半进程没了：重开时没改完的写回原样，改完没来得及记的补记，都能接着用', async () => {
    const s = await ready(); const names = ['api-timeout', 'port-a', 'port-b', 'gone']; const was = names.map(s.text), idx = s.mem.docs.readRaw('memory/MEMORY.md'); const before = names.map(n => s.mem.memorySnap(n)); s.store.db.prepare("UPDATE dreams SET state = 'applying', undo = ? WHERE id = 1").run(JSON.stringify({ before, after: {} }))
    fs.writeFileSync(s.mem.docs.abs('memory/port-a.md'), '写了一半'); fs.writeFileSync(s.mem.docs.abs('memory/MEMORY.md'), '也写了一半'); s.close(); const t = setup({ dir: s.dir, clock: s.clock }); t.dream.recover(); expect(names.map(t.text)).toEqual(was); expect(t.mem.docs.readRaw('memory/MEMORY.md')).toBe(idx); expect(t.mem.check().drift).toEqual([]); expect(t.dream.last().state).toBe('open')
    t.dream.apply(1, [0]); t.store.db.prepare("UPDATE dreams SET state = 'applying', undo = ? WHERE id = 1").run(JSON.stringify({ before: [before[0]], after: {} })); t.close(); const u = setup({ dir: s.dir, clock: s.clock }); u.dream.recover(); expect(u.dream.last().state).toBe('applied'); expect(u.dream.undo(1).done).toBe(1); expect(u.text('api-timeout')).toBe(was[0])
  })
  it('有人重写了过时的那条：标记自动去掉；备份只留最近 10 次', async () => {
    const s = await ready(); s.dream.apply(1, [2]); s.add('gone', '又上线了'); expect(s.mem.getMemory('gone').stale).toBeNull(); expect(s.mem.memoryIndexText()).toContain('gone')
    for (let i = 0; i < 12; i++) { s.clock.advance(60_000); s.add('gone', `第 ${i} 次`); await s.run([{ kind: 'stale', name: 'gone', why: 'x' }]); s.dream.apply(s.card().id, [0]) } expect(fs.readdirSync(path.join(s.dir, 'backups/dream'))).toHaveLength(10)
  })
  it('G30-1：旧建议还没处理时再点一次——没成、中断、没有建议，旧卡片都还在、还能采用；真出了新建议才作废', async () => {
    const s = await ready(); const old = () => s.card()?.id; await s.run(new Error('断网')); expect([old(), s.dream.last().state]).toEqual([1, 'failed']); await s.run([]); expect([old(), s.dream.last().state]).toEqual([1, 'empty']); await s.run([{ kind: 'stale', name: 'nope', why: 'x' }]); expect(old()).toBe(1); await s.run('格式不对'); expect(old()).toBe(1)
    s.reply = 'hang'; const p = s.dream.start('manual'); await new Promise(r => setTimeout(r, 5)); expect(old(), '正在整理时旧的也还在').toBe(1); s.dream.abort('项目暂停了'); await p; expect(old()).toBe(1); expect(s.dream.brief().open).toBe(3)
    expect(s.dream.apply(1, [2]).done).toBe(1); const t = await ready(); await t.run([shorten()]); expect(t.dream.row(1).state).toBe('replaced'); expect(t.card().id).toBe(2)
  })
  it('G30-1：正在整理时采用了旧建议 ⇒ 新建议里动到同一条的作废，别的照出', async () => { const s = await ready(); s.during = () => { s.during = undefined; s.dream.apply(1, [0]) }; await s.run([shorten({ body: `${SHORT}。` }), { kind: 'stale', name: 'gone', why: 'x' }]); expect(s.card().report.list.map((x: any) => x.name)).toEqual(['gone']); expect(s.dream.view().last.report.rejected[0].why).toMatch(/整理的时候被改过/) })
  it('G30-1：正在整理时采用旧卡片，第二天不为自己改的多跑一次；这期间别人写的仍算新的', async () => {
    const s = await ready(); s.during = () => { s.during = undefined; s.dream.apply(1, [0, 1]) }; await s.run([]); const n = s.calls.length; s.clock.advance(2 * DAY); expect(s.dream.waiting()).toMatch(/没有新的/); expect(s.dream.tick()).toBeUndefined(); expect(s.calls).toHaveLength(n)
    const t = await ready(); t.during = () => { t.during = undefined; t.dream.apply(1, [0]); t.add('gone', '别人刚写的 10.0.0.9') }; await t.run([]); t.clock.advance(2 * DAY); await t.dream.tick(); expect(JSON.parse(t.calls.at(-1).text).memories[0].name).toBe('gone')
  })
  it('G30-1：撤销到一半进程没了：重开写回采用后的样子，还能再撤；其实撤完了的补上记录', async () => {
    const s = await ready(); const names = ['api-timeout', 'port-a', 'port-b', 'gone']; const was = names.map(s.text); s.dream.apply(1, [0, 1, 2]); const done = names.map(s.text), idx = s.mem.docs.readRaw('memory/MEMORY.md'); const u = JSON.parse(s.dream.row(1).undo); const now = names.map(n => s.mem.memorySnap(n)); const undoing = (x: any) => x.store.db.prepare("UPDATE dreams SET state = 'undoing', undo = ? WHERE id = 1").run(JSON.stringify({ ...u, now }))
    undoing(s); fs.writeFileSync(s.mem.docs.abs('memory/port-b.md'), was[2] as string); fs.writeFileSync(s.mem.docs.abs('memory/gone.md'), '写了一半'); fs.writeFileSync(s.mem.docs.abs('memory/MEMORY.md'), '也写了一半'); s.close(); const t = setup({ dir: s.dir, clock: s.clock }); expect(names.map(t.text)).toEqual(done); expect(t.mem.docs.readRaw('memory/MEMORY.md')).toBe(idx); expect(t.mem.check().drift).toEqual([]); expect(t.dream.last().state).toBe('applied')
    expect(t.dream.undo(1).done).toBe(4); expect(names.map(t.text)).toEqual(was); undoing(t); t.close(); const v = setup({ dir: s.dir, clock: s.clock }); expect(v.dream.last().state).toBe('undone'); expect(names.map(v.text)).toEqual(was)
  })
  it('新的一次出来，旧的没处理的卡片作废', async () => { const s = await ready(); await s.run([shorten()]); expect(() => s.dream.apply(1, [0])).toThrow(/看新的那张/); expect(s.card().id).toBe(2) })
})

describe('G30 账、库、界面文字', () => {
  it('每次的用量按模型记；另选模型就用它', async () => { const s = on(three(setup())); await s.run([]); s.dream.setModel('mock/m2'); await s.run([]); expect(s.calls.map((c: any) => c.model)).toEqual(['mock/m1', 'mock/m2']); expect(s.dream.usage().by.get('mock/m2')).toMatchObject({ calls: 1, inputTokens: 1000, outputTokens: 200 }) })
  it('看板合计、总管看到的合计都把它加进去；拿不到用量的写明几次', async () => {
    const s = on(three(setup())); await s.run([]); const sport: any = new FakeSessionPort(); sport.usage = async () => new Map([['mock/m1', { calls: 2, inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 }]]); sport.priceOf = () => ({ input: 100, output: 1000 }); sport.currency = () => '¥'
    const core = new Core(s.store, new Delivery(s.store, new FakeDeliveryPort(), s.clock), sport, s.clock, { idleGraceMs: 2000, timer: () => () => {}, mem: s.mem, dreamUsage: () => s.dream.usage().by }); await core.ensureMaster(tmpdir('m')); const panel = new PanelService(s.store, core, new Attribution(s.store, core, s.clock), { promptUser: async () => {}, turnText: async () => undefined }, s.clock, { dream: s.dream })
    const v: any = await panel.usageView(); expect(v.total).toMatchObject({ calls: 3, inputTokens: 1500, outputTokens: 250, cost: 0.4 }); expect(v.dream).toMatchObject({ calls: 1, cost: 0.3, maybe: 0 }); expect((await core.sessionsWithUsage() as any).spent).toMatchObject({ calls: 3, cost: 0.4 }); await s.run(new Error('断网')); expect(((await panel.usageView()) as any).dream.maybe).toBe(1)
  })
  it('记忆库升到第 2 版：旧记忆不少，升级前有备份；旧版接着能写', () => {
    const dir = tmpdir('g30m'); const o = { dbFile: path.join(dir, 'memory.db'), docsRoot: path.join(dir, 'docs'), clock: fakeClock() }; const w = (m: MemoryLayer, name: string) => m.memoryWrite({ name, type: 'reference', description: 'd', body: 'b' }); const a = new MemoryLayer({ ...o, maxVersion: 1 }); w(a, 'old-one'); expect(a.db.version).toBe(1); a.close()
    const b = new MemoryLayer(o); expect(b.db.version).toBe(2); expect(b.listMemories().map(m => [m.name, m.stale])).toEqual([['old-one', null]]); expect(fs.existsSync(`${o.dbFile}.pre-v2.bak`)).toBe(true); b.close(); const c = new MemoryLayer({ ...o, maxVersion: 1 }); expect(c.db.version).toBe(2); c.db.run("INSERT INTO memories(name, type, description, file, links, created_at, updated_at) VALUES('x','user','d','memory/x.md','[]','a','a')"); expect(c.listMemories()).toHaveLength(2); c.close()
  })
  it('动作校验', () => { for (const [b, ok] of [[{ action: 'dream-switch', on: true }, 1], [{ action: 'dream-switch' }, 0], [{ action: 'dream-model', model: null }, 1], [{ action: 'dream-model', model: 'p/m' }, 1], [{ action: 'dream-model', model: 'x' }, 0], [{ action: 'dream-apply', id: 1, picks: [0, 2] }, 1], [{ action: 'dream-apply', id: 1, picks: [-1] }, 0], [{ action: 'dream-apply', id: 0, picks: [] }, 0], [{ action: 'dream-undo', id: 2 }, 1], [{ action: 'dream-protect', name: 'a-b', on: true }, 1], [{ action: 'dream-protect', name: '../x', on: true }, 0]] as const) expect('error' in (validateAction(b) as any), JSON.stringify(b)).toBe(!ok) })
  it('按钮、上次一行、合计里怎么写', () => {
    const d = { on: false, running: false, open: 0, off: null }; expect([d, { ...d, on: true }, { ...d, on: true, open: 2 }, { ...d, running: true }, { ...d, off: 'x' }].map(dreamButton)).toEqual(['整理记忆：关', '整理记忆：开', '整理记忆：2 条建议', '整理记忆：正在整理', '整理记忆：自动关了'])
    const r = { at: '2026-12-24 1500', trigger: 'auto', model: 'p/m', state: 'failed', why: 'SERVER 500', maybeSpent: true, usage: null, report: { list: [], rejected: [] } }; expect(dreamLast(r)).toBe('2026-12-24 1500 · 自动 · p/m · 没成：SERVER 500 · 可能已经花了，但拿不到用量'); const u = { inputTokens: 12_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500 }
    expect(dreamLast({ ...r, state: 'empty', maybeSpent: false, usage: u }, 0.034)).toContain('没有要整理的 · 用了 1.3 万 token，约 ¥0.03'); expect(dreamLast({ ...r, state: 'empty', maybeSpent: false, usage: u })).toContain('没配单价，算不出钱'); expect(dreamSpent({ currency: '¥', dream: { calls: 2, cost: 0.5, maybe: 1 } })).toBe('（含整理记忆 2 次，约 ¥0.50；另有 1 次没成，可能已经花了，拿不到数，没算上）'); expect(dreamSpent({})).toBe('')
  })
})
