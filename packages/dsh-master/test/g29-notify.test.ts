/** G29 看板没开着也能通知 + 补 G28 四样（真浏览器、桌面端在 e2e/g29-notify.e2e.test.ts）。 */
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { Store } from '../src/store.ts'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { Attribution } from '../src/attrib.ts'
import { Patrol } from '../src/patrol.ts'
import { PanelService } from '../src/panel-service.ts'
import { retryDelay, sessionGone } from '../src/answers.ts'
import { notifyLabel, NOTIFY_BLOCKED, Notifier, notifyStep, attentionCount, NOTIFY_PREF, NOTIFY_SEEN, type Attention, type AttentionItem, type NotifyEnv, type NotifyMsg } from '../src/client/notify.ts'
import { askOutcome, lateText } from '../src/client/index.ts'
import { tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

const flush = () => new Promise(r => setTimeout(r, 5))
async function setup() {
  const dir = tmpdir('g29'); const clock = fakeClock(); const store = new Store(path.join(dir, 'master.db')); const dport = new FakeDeliveryPort(); const sport = new FakeSessionPort()
  const core = new Core(store, new Delivery(store, dport, clock), sport, clock, { idleGraceMs: 2000, timer: () => () => {} })
  const prompts: Array<{ ref: string; text: string }> = []; const net: { fail: boolean; wait?: Promise<void> | undefined } = { fail: false }
  const panel = new PanelService(store, core, new Attribution(store, core, clock), { promptUser: async (_s, ref, c: any) => { prompts.push({ ref, text: c[0].text }); if (net.wait) await net.wait; if (net.fail) throw new Error('断网') }, turnText: async () => undefined }, clock)
  await core.ensureMaster(tmpdir('m'))
  for (const [n, t] of [['a', 'L1224-1'], ['b', 'L1224-2']] as const) { await core.spawn({ name: n, cwd: tmpdir(n), title: `成员${n}` }, MASTER_ID); await core.dispatch({ task: t, kind: 'light', title: `活${n}`, to: n, text: '做' }, MASTER_ID) }
  await flush(); dport.calls.length = 0; let q = 0
  const ask = async (task = 'L1224-9', x: any = {}) => (await core.askUser({ task, question: `第 ${++q} 件？`, options: ['甲', '乙'], ...x })) as any
  const pick = (a: any, answer = '甲') => panel.act({ action: 'answer', ask: a.id, answer })
  const answers = () => dport.calls.filter(c => /^dsh-master:answer:/.test(c.messageId)).map(c => `${c.to}:${c.text.match(/回答：(.*)/)![1]}`)
  const tick = async (ms = 0) => { clock.advance(ms); const e = await panel.answers.tick().then(() => undefined, x => String(x.message)); await flush(); return e }
  return { clock, store, core, panel, dport, prompts, net, ask, pick, answers, tick }
}
const none = { ids: new Set<string>(), rpc: new Set<string>() }
const gone = (id: string) => Object.assign(new Error(`session "${id}" not found`), { name: 'SessionPersistenceNotFoundError' })

describe('补 G28 ①：开机补发一条出错不拦后面的', () => {
  it('第一个成员的会话没了 ⇒ 答案改交给总管、写明原来给谁；第二个照补', async () => {
    const s = await setup(); const a = await s.ask('L1224-1'), b = await s.ask('L1224-2'); await s.pick(a); await s.pick(b, '乙'); await s.tick(10_000); s.dport.calls.length = 0; s.dport.history.clear()
    const r = await s.panel.answers.recover(async id => { if (id === 'exec-a') throw gone(id); return none }); expect(r).toMatchObject({ resent: 2, errors: [] }); await (s.core as any).delivery.pump(); await s.tick()
    expect(s.answers()).toEqual(['exec-b:乙']); expect(s.prompts).toHaveLength(1); expect(s.prompts[0]!.text).toMatch(/回答：甲[\s\S]*原来直接给了 exec-a「成员a」，但没送到：它的会话已经不在了/); await s.tick(60_000); expect(s.prompts).toHaveLength(1)
    expect(s.store.events({ type: 'ask/rerouted' }).map(e => JSON.parse(e.data))).toEqual([expect.objectContaining({ id: a.id, from: 'exec-a', to: MASTER_ID })])
  })
  it('只是一时打不开 ⇒ 不转交；写「还没送到」，过会儿只核这几条，核到了就补', async () => {
    const s = await setup(); const a = await s.ask('L1224-1'), b = await s.ask('L1224-2'); await s.pick(a); await s.pick(b, '乙'); await s.tick(10_000); s.dport.calls.length = 0; s.dport.history.clear()
    const r = await s.panel.answers.recover(async id => { if (id === 'exec-a') throw new Error('EBUSY'); return none }); expect(r.resent).toBe(1); expect(r.errors).toHaveLength(1); expect(s.prompts).toEqual([])
    expect(s.panel.answers.undelivered()).toEqual([expect.objectContaining({ code: a.code, to: 'exec-a', why: 'EBUSY' })]); const asked: string[] = []
    await s.panel.answers.recover(async id => { asked.push(id); return none }, new Set(s.panel.answers.unchecked)); expect(asked).toEqual(['exec-a']); await (s.core as any).delivery.pump(); expect(s.answers().sort()).toEqual(['exec-a:甲', 'exec-b:乙']); expect(s.panel.answers.undelivered()).toEqual([])
  })
  it('认「会话没了」：两种报错都认，别的不认', () => { expect(sessionGone(gone('x'))).toBe(true); expect(sessionGone(new Error('resolveAgent(x): session/not-found'))).toBe(true); for (const e of [new Error('EBUSY'), new Error('file not found'), undefined]) expect(sessionGone(e)).toBe(false) })
  it('正在用着时成员的会话没了：投递连败到头 ⇒ 也改交给总管，不停在那里', async () => {
    const s = await setup(); const a = await s.ask('L1224-1'); await s.pick(a); s.dport.deliver = async () => { throw new Error('resolveAgent(exec-a): session/not-found') }; await s.tick(10_000)
    for (let i = 0; i < 4; i++) { s.clock.advance(20_000); await (s.core as any).delivery.pump() } await s.tick(); await s.tick(60_000); expect(s.prompts).toHaveLength(1); expect(s.prompts[0]!.text).toMatch(/session\/not-found/)
  })
})

describe('补 G28 ②：发出前再查一遍', () => {
  const stuck = async () => { const s = await setup(); let go!: () => void; s.net.wait = new Promise<void>(r => { go = r }); const a = await s.ask('L1224-8'), b = await s.ask('L1224-9'); await s.pick(a); await s.pick(b, '乙'); s.clock.advance(10_000); const first = s.panel.answers.tick(); await flush(); expect(s.prompts).toHaveLength(1); return { ...s, a, b, first, go: () => { s.net.wait = undefined; go() } } }
  it('前一条卡在网络上时，后一条被撤回 ⇒ 不发', async () => { const s = await stuck(); await s.panel.act({ action: 'answer-undo', ask: s.b.id }); s.go(); await s.first; await s.tick(); expect(s.prompts).toHaveLength(1); expect(s.store.getAsk(s.b.id)).toMatchObject({ state: 'open', pending: null }) })
  it('卡着时撤回又选了同一个 ⇒ 重新数 10 秒，不提前发', async () => { const s = await stuck(); await s.panel.act({ action: 'answer-undo', ask: s.b.id }); await s.pick(s.b, '乙'); s.go(); await s.first; expect(s.prompts).toHaveLength(1); await s.tick(9999); expect(s.prompts).toHaveLength(1); await s.tick(1); expect(s.prompts).toHaveLength(2) })
  it('两次心跳叠在一起 ⇒ 每条只发一次', async () => { const s = await stuck(); const second = s.panel.answers.tick(); await flush(); s.go(); await Promise.all([s.first, second]); await s.tick(); expect(s.prompts.map(p => p.ref).sort()).toEqual([...new Set(s.prompts.map(p => p.ref))].sort()); expect(s.prompts).toHaveLength(2); expect(s.store.events({ type: 'ask/answered' })).toHaveLength(2) })
})

describe('补 G28 ③：已选、还没发出的', () => {
  it('巡检不报；撤回以后照报', async () => {
    const s = await setup(); const p = new Patrol(s.store, s.core, undefined as any, s.clock, { stallMs: 1e12, longRunMs: 1e12 }); const keys = () => p.findings().filter(f => f.key.startsWith('ask:')).map(f => f.key); const a = await s.ask(), b = await s.ask()
    expect(keys()).toEqual([`ask:${a.id}`, `ask:${b.id}`]); await s.pick(a); expect(keys()).toEqual([`ask:${b.id}`]); await s.panel.act({ action: 'answer-undo', ask: a.id }); expect(keys()).toHaveLength(2)
  })
  it('超时标红不算它', async () => { const s = await setup(); const a = await s.ask(); await s.ask(); s.clock.advance(3 * 3600_000); const n = () => s.panel.statusBar({ waitingCount: 0 }).counts.asksOverdue; expect(n()).toBe(2); await s.pick(a); expect(n()).toBe(1) })
})

describe('补 G28 ④：发给总管一直失败', () => {
  it('2、4、8……秒再试，最多隔 5 分钟；看板写「还没送到」，送到了就不写', async () => {
    expect([1, 2, 3, 8, 9, 50].map(retryDelay)).toEqual([2000, 4000, 8000, 256_000, 300_000, 300_000])
    const s = await setup(); const a = await s.ask('L1224-1'); s.store.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = 'exec-a'").run(); s.net.fail = true; await s.pick(a); expect(await s.tick(10_000)).toBe('断网'); const n = () => s.prompts.length; expect(n()).toBe(1)
    expect(await s.tick(1999)).toBeUndefined(); expect(n()).toBe(1); await s.tick(1); expect(n()).toBe(2); for (let i = 0; i < 30; i++) await s.tick(2000); expect(n(), '一分钟里只再试 4 次').toBe(6)
    expect(s.panel.state({}).undelivered).toEqual([expect.objectContaining({ code: a.code, answer: '甲', to: MASTER_ID, why: '断网' })]); const it = () => s.panel.thread('L1224-1').items.find((x: any) => x.kind === 'ask') as any; expect(it().undelivered).toBe(true); expect(askOutcome(it())).toBe('甲（你选的），还没送到')
    s.net.fail = false; await s.tick(300_000); expect(s.panel.state({}).undelivered).toEqual([]); expect(it().undelivered).toBe(false); expect(new Set(s.prompts.map(p => p.ref)).size, '同一个请求号').toBe(1)
  })
  it('对方忙着、还没读的不算没送到', async () => { const s = await setup(); await s.pick(await s.ask('L1224-1')); await s.tick(10_000); expect(s.panel.answers.unconfirmed()).toHaveLength(1); expect(s.panel.answers.undelivered()).toEqual([]) })
  it('提示写明哪件、为什么、什么时候再试', () => { const x = { code: 'Q1', answer: '甲', to: 'm', why: '断网', inMs: 8000 }; expect(lateText(x)).toBe('Q1 你选的「甲」还没送到 m：断网。8 秒后再试，不用重选。'); expect(lateText({ ...x, inMs: 300_000 })).toContain('约 5 分钟后再试'); expect(lateText(x, true)).toContain('点「继续」以后再试') })
})

const item = (key: string, x: Partial<AttentionItem> = {}): AttentionItem => ({ key: `alpha|${key}`, project: 'alpha', master: 'm', kind: 'ask', text: key, ...x })
const at = (...items: AttentionItem[]): Attention => ({ ready: true, items, failed: [] })

describe('G29 服务端：等用户处理的', () => {
  it('没选的提问、要处理的任务；已选的标 quiet；收起的任务不算', async () => {
    const s = await setup(); const a = await s.ask('L1224-1'), b = await s.ask(); s.store.db.prepare("UPDATE tasks SET state = '受阻' WHERE id = 'L1224-2'").run(); await s.pick(b)
    expect(s.panel.attention()).toEqual([{ key: `ask:${a.id}`, kind: 'ask', text: `等你定 ${a.code}（L1224-1）：第 1 件？`, task: 'L1224-1', ask: a.id, code: a.code }, expect.objectContaining({ key: `ask:${b.id}`, quiet: true }), { key: 'task:L1224-2:受阻', kind: 'task', text: 'L1224-2 受阻：活b', task: 'L1224-2' }])
    s.clock.advance(1000); await s.panel.act({ action: 'hide', task: 'L1224-2' } as any); expect(s.panel.attention().map(x => x.kind)).toEqual(['ask', 'ask'])
  })
})

describe('G29 该不该弹', () => {
  it('刚打开：现有的不弹；之后新的弹一次；了结了再来的算新的', () => {
    let r = notifyStep(null, at(item('a')), 0); expect(r.msg).toBeUndefined(); r = notifyStep(r.seen, at(item('a'), item('b')), 100_000); expect(r.msg).toMatchObject({ title: '总管看板 · alpha', body: 'b', tag: 'dsh-master:alpha|b' })
    r = notifyStep(r.seen, at(item('a'), item('b')), 200_000); expect(r.msg).toBeUndefined(); r = notifyStep(r.seen, at(item('a')), 300_000); expect(r.seen.keys).toEqual(['alpha|a']); r = notifyStep(r.seen, at(item('a'), item('b')), 400_000); expect(r.msg?.body).toBe('b')
  })
  it('60 秒内的合并成一条，写清是哪个项目；没弹之前就了结的不弹；超过 5 件写还有几件', () => {
    const seen = { keys: [], sentAt: 100_000 }; let r = notifyStep(seen, at(item('a')), 130_000); expect(r).toEqual({ seen }); r = notifyStep(r.seen, at(item('b'), { ...item('c'), key: 'beta|c', project: 'beta' }), 160_000); expect(r.msg).toMatchObject({ title: '总管看板：2 件事', body: '[alpha] b\n[beta] c' })
    expect(notifyStep({ keys: [], sentAt: 0 }, at(...'abcdefg'.split('').map(k => item(k))), 100_000).msg!.body).toMatch(/还有 2 件$/); expect(notifyStep({ keys: [], sentAt: 9e9 }, at(item('a')), 100).msg, '电脑时间往回调过也不会一直不弹').toBeDefined()
  })
  it('已选、等着发出的不弹，撤回以后也不弹；不算件数', () => { const q = item('a', { quiet: true }); const r = notifyStep({ keys: [], sentAt: 0 }, at(q), 100_000); expect(r.msg).toBeUndefined(); expect(notifyStep(r.seen, at(item('a')), 200_000).msg).toBeUndefined(); expect(attentionCount(at(q, item('b')))).toBe(1); expect(attentionCount(undefined)).toBe(0) })
  it('有项目这次没读出来：它的记录先留着，读出来以后不重弹；名字只差一截的项目不混', () => { const r = notifyStep({ keys: ['alpha|a', 'alpha2|x'], sentAt: 0 }, { ready: true, items: [], failed: ['alpha'] }, 100_000); expect(r.seen.keys).toEqual(['alpha|a']); expect(notifyStep(r.seen, at(item('a')), 200_000).msg).toBeUndefined() })
})

/** 一个浏览器：几个网页共用 localStorage、权限和 Web Locks。 */
function browser() {
  const ls = new Map<string, string>(); const shown: Array<{ page: string } & NotifyMsg> = []; const pages: any[] = []; let clock = 1_000_000; const b: any = { a: at(), perm: 'granted', fail: false }
  let held: { reject: (e: Error) => void } | undefined; const queue: Array<() => void> = []; const next = () => { if (!held) queue.shift()?.() }
  const locks = { request: (_n: string, o: any, fn: () => Promise<void>) => new Promise<void>((ok, bad) => {
    const run = () => { const me = { reject: bad }; held = me; void fn().then(() => { if (held === me) { held = undefined; next() } ok() }) }
    if (o.steal) { held?.reject(new Error('AbortError')); run(); return } o.signal?.addEventListener('abort', () => { const i = queue.indexOf(run); if (i >= 0) { queue.splice(i, 1); bad(new Error('AbortError')) } }); queue.push(run); next() }) }
  const page = (name: string, visible = true, withLocks = true) => {
    const p: any = { name, visible, fetches: 0, vis: () => {}, store: () => {}, showFails: false }
    const env: NotifyEnv = { fetch: async () => { p.fetches++; if (b.hang) return new Promise<never>(() => {}); if (b.fail) throw new Error('503'); return b.a }, now: () => clock, read: k => ls.get(k) ?? null, supported: true, permission: () => b.perm, ask: async () => b.perm,
      write: (k, v) => { if (v === null) ls.delete(k); else ls.set(k, v); for (const x of pages) if (x !== p) x.store() }, show: m => { if (p.showFails) throw new Error('弹不了'); shown.push({ page: name, ...m }) }, visible: () => p.visible,
      onVisible: f => { p.vis = f; return () => {} }, onStorage: f => { p.store = f; return () => { p.store = () => {} } }, every: () => () => {}, locks: withLocks ? locks : undefined }
    p.n = new Notifier(env, 5000, 20); p.stop = p.n.start(); pages.push(p); p.close = async () => { p.stop(); pages.splice(pages.indexOf(p), 1); await flush() }; return p }
  const round = async (ms = 61_000) => { clock += ms; for (const p of pages) await p.n.poll(); await flush() }
  return Object.assign(b, { ls, shown, page, round, pages, show: async (p: any) => { for (const x of pages) x.visible = x === p; p.vis(); await flush() } })
}

describe('G29 常驻部分', () => {
  it('默认关：不弹、但件数照样有；打开时现有的算看过，之后新的才弹；关掉就不弹、别的网页也跟着关', async () => {
    const b = browser(); b.a = at(item('a')); const p = b.page('p'), q = b.page('q'); await b.round(); expect(p.n.view).toEqual({ on: false, supported: true, count: 1, blocked: false }); expect(b.ls.get(NOTIFY_PREF)).toBeUndefined()
    await p.n.toggle(); await flush(); expect(q.n.view.on, '一处开，处处开').toBe(true); await b.round(); expect(b.shown).toEqual([]); b.a = at(item('a'), item('b')); await b.round(); await b.round(); expect(b.shown.map((x: any) => x.body)).toEqual(['b'])
    await q.n.toggle(); await flush(); expect(p.n.view.on).toBe(false); expect(p.n.isLeader).toBe(false); b.a = at(item('c')); await b.round(); expect(b.shown).toHaveLength(1)
  })
  it('开着三个网页只由一个发；那个关了下一个接上，不漏不重', async () => {
    const b = browser(); const ps = [b.page('1'), b.page('2'), b.page('3')]; await ps[0].n.toggle(); await flush(); b.a = at(item('a')); await b.round(); expect(b.shown.map((x: any) => x.page)).toEqual(['1']); expect(ps.filter(p => p.n.isLeader)).toHaveLength(1)
    await ps[0].close(); b.a = at(item('a'), item('b')); await b.round(); expect(b.shown.map((x: any) => x.body)).toEqual(['a', 'b']); expect(b.shown[1].page).not.toBe('1'); await ps.find(p => p.name === b.shown[1].page).close(); await b.round(); expect(b.shown).toHaveLength(2); b.a = at(item('c')); await b.round(); expect(b.shown).toHaveLength(3)
  })
  it('两个窗口并排都看得见：不归它发的先查到了也不发，也不改记录', async () => {
    const b = browser(); const p = b.page('1'), q = b.page('2'); await p.n.toggle(); await flush(); q.vis(); await flush(); expect(q.n.isLeader).toBe(true); b.a = at(item('a')); await p.n.poll(); expect(b.shown, '还没轮到归它发的那个').toEqual([]); await b.round(); expect(p.fetches).toBeGreaterThan(0); expect(b.shown.map((x: any) => x.page)).toEqual(['2'])
  })
  it('切到前台的那个接手（后台标签页会被降速）；后台又不归它发的不用查', async () => {
    const b = browser(); const p = b.page('1'), q = b.page('2'); await p.n.toggle(); await flush(); await b.show(q); expect([p.n.isLeader, q.n.isLeader]).toEqual([false, true]); const n = p.fetches; b.a = at(item('a')); await b.round(); expect(p.fetches).toBe(n); expect(b.shown.map((x: any) => x.page)).toEqual(['2'])
    await b.show(p); await b.show(q); await b.show(p); expect([p.n.isLeader, q.n.isLeader]).toEqual([true, false]); await p.close(); expect(q.n.isLeader).toBe(true); q.visible = false; b.a = at(item('a'), item('b')); await b.round(); expect(b.shown.map((x: any) => x.page), '在后台也照弹').toEqual(['2', '2'])
  })
  it('刷新网页、网页全关了一阵再打开：漏的补上，弹过的不重弹', async () => {
    const b = browser(); let p = b.page('1'); await p.n.toggle(); await flush(); b.a = at(item('a')); await b.round(); await p.close(); p = b.page('1'); await b.round(); expect(b.shown).toHaveLength(1); await p.close(); b.a = at(item('a'), item('b')); p = b.page('1'); await b.round(); expect(b.shown.map((x: any) => x.body)).toEqual(['a', 'b'])
  })
  it('DSH 重启：没读全、连不上时不动记录，好了以后不重弹', async () => {
    const b = browser(); const p = b.page('1'); await p.n.toggle(); await flush(); b.a = at(item('a')); await b.round(); const seen = b.ls.get(NOTIFY_SEEN); b.a = { ready: false, items: [], failed: [] }; await b.round(); b.fail = true; for (let i = 0; i < 5; i++) await b.round(); expect(b.ls.get(NOTIFY_SEEN)).toBe(seen); b.fail = false; b.a = at(item('a')); for (let i = 0; i < 13; i++) await b.round(); expect(b.shown).toHaveLength(1); expect(p.n.view.count).toBe(1)
  })
  it('G30：接口卡住一次不返回 ⇒ 到时限算失败，过一轮照常查、照常弹；打开开关时卡住也不会点不动', async () => {
    const b = browser(); const p = b.page('1'); await p.n.toggle(); await flush(); b.hang = true; await b.round(); b.hang = false; b.a = at(item('a')); for (let i = 0; i < 3; i++) await b.round(); expect(b.shown).toHaveLength(1)
    await p.n.toggle(); b.hang = true; await p.n.toggle(); expect(p.n.view.on).toBe(true)
  })
  it('G30：一直连不上就放慢（隔 1、3、7、11 轮），连上了马上回到每轮都查', async () => {
    const b = browser(); const p = b.page('1'); await flush(); b.fail = true; const hit: number[] = []; for (let i = 0; i < 40; i++) { const n = p.fetches; await b.round(); if (p.fetches > n) hit.push(i) }
    expect(hit).toEqual([0, 2, 6, 14, 26, 38]); b.fail = false; for (let i = 0; i < 12; i++) await b.round(); const n = p.fetches; for (let i = 0; i < 3; i++) await b.round(); expect(p.fetches - n).toBe(3)
  })
  it('弹不出来就不记，下次再试；权限被收回 ⇒ 开关显示关', async () => {
    const b = browser(); const p = b.page('1'); await p.n.toggle(); await flush(); b.a = at(item('a')); p.showFails = true; await b.round(); p.showFails = false; await b.round(); await b.round(); expect(b.shown.map((x: any) => x.body)).toEqual(['a']); b.perm = 'denied'; await b.round(); expect(p.n.view.on).toBe(false)
  })
  it('升级前就开着的：没有记录 ⇒ 现有的算看过；没有 Web Locks 的老浏览器也能弹', async () => {
    const b = browser(); b.ls.set(NOTIFY_PREF, '1'); b.a = at(item('a')); b.page('1', true, false); await flush(); await b.round(); expect(b.shown).toEqual([]); b.a = at(item('a'), item('b')); await b.round(); expect(b.shown.map((x: any) => x.body)).toEqual(['b'])
  })
})

describe('G33 通知被浏览器拦了', () => {
  const label = (b: any, p: any) => { void b; return notifyLabel(p.n.view) }
  it('三种状态写得清：没问过 = 关；允许并打开 = 开；拒绝了 = 被浏览器拦了，不再是一声不吭的「关」', async () => {
    const b = browser(); b.perm = 'default'; const p = b.page('1'); await flush(); expect(p.n.view.blocked).toBe(false); expect(label(b, p)).toBe('通知：关')
    b.perm = 'denied'; await p.n.toggle(); await flush(); expect(p.n.view).toMatchObject({ on: false, blocked: true }); expect(label(b, p)).toBe('通知：被浏览器拦了')
    b.perm = 'granted'; await b.show(p); expect(label(b, p)).toBe('通知：关'); await p.n.toggle(); await flush(); expect(label(b, p)).toBe('通知：开')
  })
  it('问的时候没选、直接关掉 ⇒ 不算拦，下次点还会问', async () => { const b = browser(); b.perm = 'default'; const p = b.page('1'); await p.n.toggle(); await flush(); expect(p.n.view).toMatchObject({ on: false, blocked: false }) })
  it('打开以后在网站设置里拦掉 ⇒ 马上写明、不弹；改回允许 ⇒ 自己恢复成开，不用刷新、不用重装，中间的不补一堆', async () => {
    const b = browser(); const p = b.page('1'); await p.n.toggle(); await flush(); expect(label(b, p)).toBe('通知：开')
    b.perm = 'denied'; await b.round(); expect(label(b, p)).toBe('通知：被浏览器拦了'); b.a = at(item('a')); await b.round(); expect(b.shown).toEqual([])
    b.perm = 'granted'; await b.round(); expect(label(b, p)).toBe('通知：开'); await b.round(); expect(b.shown.map((x: any) => x.body)).toEqual(['a'])
  })
  it('界面跟着变：状态变了就通知订阅的，没变不重画', async () => { const b = browser(); const p = b.page('1'); await flush(); let n = 0; p.n.subscribe(() => { n++ }); b.perm = 'denied'; await b.round(); expect(n).toBe(1); await b.round(); expect(n).toBe(1) })
  it('说明写清去哪里开、开完再做什么', () => { for (const w of ['地址栏', '网站设置', '允许', '再点一次']) expect(NOTIFY_BLOCKED).toContain(w) })
})
