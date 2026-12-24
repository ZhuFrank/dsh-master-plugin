/** G32-1 发给总管的回报 / 提醒改成「插话」：忙时并进当前这一轮，不再一条一轮（真宿主在 e2e/g32-steer.e2e.test.ts）。 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { tmpStore, tmpdir, fakeClock, FakeSessionPort } from './helpers.ts'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery, type DeliverInput, type DeliveryPort } from '../src/delivery.ts'
import { Attribution } from '../src/attrib.ts'
import { Store } from '../src/store.ts'
import { LAYER, decideTurn } from '../src/mentions.ts'
import { putBack, wake, wakes, inboxRows, installStopGate, restore, settleHeld } from '../src/stop.ts'
import { rolePrompt } from '../src/prompts.ts'

const flush = () => new Promise(r => setTimeout(r, 15))
/** 照宿主规则（0.2.2-rc.5 / 0.3.0-rc.4 一样）：一步取走全部 next-step，每轮第一步再加最多一条 next-turn；这一轮最后一步跑完时 next-step 里还有就接着跑。 */
class Host implements DeliveryPort {
  q = { 'next-turn': [] as any[], 'next-step': [] as any[] }; log: string[] = []; read: string[] = []; turns: string[][] = []; history = new Set<string>(); running = false
  agent: any = { id: MASTER_ID, session: { header: {} } }
  /** 每一步跑完时做什么（步号从 1 数）；这一轮至少跑几步。 */
  onStep: (turn: number, step: number) => Promise<void> | void = () => {}; steps = 1; onRead: (id: string) => void = () => {}
  constructor() {
    const q = this.q; const self = this
    Object.assign(this.agent, { inbox: { get nextTurn() { return q['next-turn'] }, get nextStep() { return q['next-step'] }, prepend: (t: 'next-turn' | 'next-step', m: any) => q[t].unshift(m), splice: (t: 'next-turn' | 'next-step', s: number, n: number, ins: any[]) => q[t].splice(s, n, ...ins) },
      followup(m: any) { q['next-turn'].push(m); self.log.push('followup') }, steer(m: any) { q['next-step'].push(m); self.log.push('steer') }, inject(m: any) { q['next-step'].push(m); self.log.push('inject') } })
  }
  async deliver(i: DeliverInput): Promise<'delivered' | 'already'> {
    if (i.to !== MASTER_ID) { this.log.push(`${i.to}:${i.mode}`); return 'delivered' }
    if (this.history.has(i.messageId) || [...this.q['next-turn'], ...this.q['next-step']].some(m => m.id === i.messageId)) return 'already'
    const m = { id: i.messageId, content: [{ type: 'text', text: i.text }], source: { kind: 'dsh-master', form: i.mode === 'inject' ? 'notice' : 'relay' } }
    if (i.mode === 'inject') this.agent.inject(m); else if (i.mode === 'steer') this.agent.steer(m); else this.agent.followup(m)
    return 'delivered'
  }
  /** 跑到没有会叫醒模型的消息为止。 */
  async drain(): Promise<number> {
    const before = this.turns.length
    while (this.q['next-turn'].length || this.q['next-step'].some(m => m.source.form !== 'notice')) {
      const seen: string[] = []; this.turns.push(seen); this.running = true
      for (let step = 1; ; step++) {
        const c = this.q['next-step'].splice(0); if (step === 1) c.push(...this.q['next-turn'].splice(0, 1))
        if (step > this.steps && !c.length) break
        for (const m of c) { seen.push(m.content[0].text); this.history.add(m.id); this.read.push(m.id); this.onRead(m.id) }
        await this.onStep(this.turns.length, step)
      }
      this.running = false
    }
    return this.turns.length - before
  }
}
async function setup() {
  const store = tmpStore('g32'); const clock = fakeClock(); const host = new Host(); const sessions = new FakeSessionPort()
  const delivery = new Delivery(store, host, clock); const core = new Core(store, delivery, sessions, clock, { idleGraceMs: 1 })
  host.onRead = id => delivery.recorded(MASTER_ID, id)
  await core.ensureMaster(tmpdir('m'))
  for (const n of ['a', 'b', 'c']) { await core.spawn({ name: n, cwd: tmpdir(n), title: n.toUpperCase() }, MASTER_ID); await core.dispatch({ task: `L1103-${'abc'.indexOf(n) + 1}`, kind: 'light', title: `任务${n}`, to: n, text: '做' }, MASTER_ID) }
  await flush(); host.log.length = 0
  const done = async (n: string) => { await core.report({ task: `L1103-${'abc'.indexOf(n) + 1}`, state: '完成', action: `${n} 做完了` }, `exec-${n}`); await flush() }
  const user = (text: string) => host.agent.followup({ id: `u-${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } })
  return { store, clock, host, delivery, core, sessions, done, user }
}

describe('G32-1 谁插话、谁排队', () => {
  it('发给总管的：完成 / 就绪 / 受阻 / 失败、空闲提醒、到点提醒、巡检、自己的重活结束 ⇒ 插话；进展、等待仍不叫醒', async () => {
    const s = await setup(); const mode = (key: RegExp) => s.store.recentMessages(100).filter(m => m.to_id === MASTER_ID && key.test(m.key)).map(m => m.mode)
    for (const state of ['进展', '等待', '受阻', '失败', '就绪', '完成']) { await s.core.report({ task: 'L1103-1', state, action: `状态 ${state}` }, 'exec-a'); s.clock.advance(61_000) }
    expect(['进展', '等待', '受阻', '失败', '就绪', '完成'].map(x => mode(new RegExp(`^report:L1103-1:${x}:`))[0])).toEqual(['inject', 'inject', 'steer', 'steer', 'steer', 'steer'])
    s.core.systemNotify({ key: 'patrol:x', to: MASTER_ID, label: '巡检', text: '发现 1 项' }); s.core.systemNotify({ key: 'heavy:1:done', to: MASTER_ID, label: '重活结束', text: '跑完了' })
    await s.core.remind({ at: '1m', text: '看一眼' }, MASTER_ID); s.clock.advance(61_000); expect(s.core.fireReminders()).toBe(1)
    s.core.onStatus('exec-b', 'running'); s.core.onStatus('exec-b', 'idle'); await new Promise(r => setTimeout(r, 40))
    for (const k of [/^patrol:/, /^heavy:/, /^reminder:/, /^idle:/]) expect(mode(k), String(k)).toEqual(['steer'])
  })
  it('发给成员的照旧排队：派活、总管的话、验收、成员自己的重活结束', async () => {
    const s = await setup(); await s.core.send({ to: 'a', text: '补一句' }, MASTER_ID); await s.core.review({ task: 'L1103-1', verdict: '打回', notes: '1. 改' }, MASTER_ID); s.core.systemNotify({ key: 'heavy:2:done', to: 'exec-a', label: '重活结束', text: '跑完了' })
    expect(s.store.recentMessages(100).filter(m => m.to_id === 'exec-a').map(m => m.mode)).toEqual(['followup', 'followup', 'followup', 'followup'])
  })
})

describe('G32-1 不多开轮、不丢', () => {
  it('总管忙时三条先后到 ⇒ 都并进这一轮，正文都在', async () => {
    const s = await setup(); s.host.steps = 4; s.host.onStep = async (t, step) => { if (t === 1 && step <= 3) await s.done('abc'[step - 1]!) }
    s.user('开工'); expect(await s.host.drain()).toBe(1); const all = s.host.turns[0]!.join('\n'); for (const n of ['a', 'b', 'c']) expect(all).toContain(`${n} 做完了`); expect(s.host.read).toHaveLength(4)
  })
  it('空闲时来一条 ⇒ 叫醒，正好一轮；最后一步刚跑完那一刻到的不丢，也不多开', async () => {
    const s = await setup(); await s.done('a'); expect(await s.host.drain()).toBe(1); expect(s.host.turns[0]!.join()).toContain('a 做完了')
    s.host.steps = 2; s.host.onStep = async (t, step) => { if (t === 2 && step === 2) await s.done('b') }
    s.user('再来'); expect(await s.host.drain()).toBe(1); expect(s.host.turns[1]!.join()).toContain('b 做完了')
  })
  it('用户在总管忙时说的话仍是单独一轮，不会被回报带走', async () => {
    const s = await setup(); s.host.steps = 2; s.host.onStep = async (t, step) => { if (t === 1 && step === 1) { s.user('第二句'); await s.done('a') } }
    s.user('第一句'); expect(await s.host.drain()).toBe(2); expect(s.host.turns[0]!.join()).toContain('a 做完了'); expect(s.host.turns[1]).toEqual(['第二句'])
  })
})

describe('G32-1 全部停下、继续', () => {
  const steer = (m: any) => String(m?.id).startsWith('dsh-master:report')
  const msg = (id: string, form = 'relay') => ({ id, content: [{ type: 'text', text: id }], source: { kind: 'dsh-master', form } })
  it('被拒的那一步里有插话的 ⇒ 仍回 next-step，不变成单独一轮；后面排着的顺序不变', () => {
    const h = new Host(); h.agent.steer(msg('dsh-master:report:1')); h.agent.steer(msg('dsh-master:report:2'))
    const claim = () => { const c = h.q['next-step'].splice(0); c.push(...h.q['next-turn'].splice(0, 1)); return c }
    for (let i = 0; i < 3; i++) expect(putBack(h.agent, claim(), 1, () => false, steer)).toBe(2)
    expect(h.q['next-step'].map(m => m.id)).toEqual(['dsh-master:report:1', 'dsh-master:report:2']); expect(h.q['next-turn']).toEqual([])
    h.agent.followup(msg('派活')); for (let i = 0; i < 2; i++) putBack(h.agent, claim(), 1, () => false, steer)
    expect(h.q['next-step']).toHaveLength(2); expect(h.q['next-turn'].map(m => m.id)).toEqual(['派活'])
  })
  it('停着时被拒 ⇒ 留底记的也是 next-step；预告几条、继续以后就读到几条，正好一轮', async () => {
    const h = new Host(); const store = tmpStore('g32stop'); const on: Record<string, any> = {}
    installStopGate({ on: (k: string, f: any) => { on[k] = f }, agents: { get: () => h.agent } }, { stopped: () => true, drop: () => false, midTurn: steer, warn: () => {}, remember: (a: any) => store.hold(a.id, inboxRows(a)), forget: () => {} } as any)
    for (const i of [1, 2, 3]) h.agent.steer(msg(`dsh-master:report:${i}`)); const c = h.q['next-step'].splice(0)
    expect(await on['agent/pre-step']({ agent: h.agent, step: 1, messages: c }, async () => ({}))).toEqual({ kind: 'reject' })
    expect(store.held(MASTER_ID).map(r => r.target)).toEqual(['next-step', 'next-step', 'next-step']); expect(store.heldCount()).toBe(3); expect(inboxRows(h.agent).filter(wakes)).toHaveLength(3)
    h.q['next-step'].length = 0; expect(restore(h.agent, store.held(MASTER_ID))).toBe(3); expect(wake(h.agent)).toBe(3); expect(await h.drain()).toBe(1); expect(h.read).toEqual([1, 2, 3].map(i => `dsh-master:report:${i}`))
  })
  it('接线：停下的闸认得哪些是插话投的', () => { expect(fs.readFileSync(path.join(import.meta.dirname, '../src/index.ts'), 'utf8')).toMatch(/midTurn: m => .*mode === 'steer'/) })
})

describe('G32-1 插进去了、还没读到 DSH 就关了', () => {
  const restart = (s: Awaited<ReturnType<typeof setup>>, startedAt: number) => { const host = new Host(); host.history = new Set(s.host.history); const d = new Delivery(s.store, host, s.clock); host.onRead = id => d.recorded(MASTER_ID, id); return { host, d, n: d.requeueUnread(startedAt) } }
  it('重开补投，正好一份；读过的不补；再重开也不补', async () => {
    const s = await setup(); await s.done('a'); await s.host.drain(); await s.done('b'); expect(s.host.q['next-step']).toHaveLength(1)
    s.clock.advance(5000); const r = restart(s, s.clock()); expect(r.n).toBe(1); await r.d.pump(); await r.d.pump()
    expect(r.host.q['next-step'].map(m => m.id)).toEqual([expect.stringContaining('report:L1103-2')]); expect(await r.host.drain()).toBe(1)
    s.clock.advance(5000); expect(new Delivery(s.store, r.host, s.clock).requeueUnread(s.clock())).toBe(0)
  })
  it('关了马上重开、和投递落在同一秒 ⇒ 照样补（库里的时间只精确到秒）', async () => { const s = await setup(); await s.done('b'); expect(restart(s, s.clock() + 400).n).toBe(1) })
  it('DSH 没关、只是插件重载 ⇒ 消息还在收件箱里，不补', async () => { const s = await setup(); const started = s.clock() - 60_000; await s.done('a'); expect(restart(s, started).n).toBe(0) })
  it('会话里其实有了（刚读到、没来得及记）⇒ 不送第二份', async () => {
    const s = await setup(); s.host.onRead = () => {}; await s.done('a'); await s.host.drain(); s.clock.advance(5000)
    const r = restart(s, s.clock()); expect(r.n).toBe(1); await r.d.pump(); expect(r.host.log).toEqual([]); expect(s.store.deliveriesByState('pending')).toEqual([])
  })
  it('停着的时候关的：留底里有 ⇒ 只送留底那一份', async () => {
    const s = await setup(); await s.done('a'); s.store.hold(MASTER_ID, inboxRows(s.host.agent)); s.clock.advance(5000); const r = restart(s, s.clock())
    expect(r.n).toBe(1); restore(r.host.agent, s.store.held(MASTER_ID)); expect(settleHeld(s.store, MASTER_ID, 'x')).toBe(1); await r.d.pump(); expect(r.host.q['next-step']).toHaveLength(1)
  })
  it('排队投的（发给成员的、旧版留下的）不归这里管', async () => {
    const s = await setup(); s.clock.advance(5000); expect(restart(s, s.clock()).n).toBe(0)
  })
  it('接线：建单元时就标回待投（在开始投递、补留底之前），只算这次进程启动以前投的；读到时记下', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../src/index.ts'), 'utf8'); expect(src).toMatch(/delivery\.requeueUnread\(processStart\)/); expect(src).toContain('delivery.recorded(String(session.id), String(e.data.id))')
    expect(src.indexOf('delivery.requeueUnread(')).toBeLessThan(src.indexOf('finishContinue(u)'))
  })
})

describe('G32-1 一轮里并进几件任务的回报', () => {
  const relay = (task: string, text = `${task} 做完了`) => ({ id: `r-${task}`, role: 'user', source: { kind: 'dsh-master', form: 'relay' }, content: [{ type: 'text', text: `[dsh-master 消息 · 来自 exec-a · 发给 ${MASTER_ID} · ${task} · 回报 · 2026-11-03 0713]（消息键 k）\n${text}` }] })
  const say = (text: string) => ({ id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const mk = async () => { const s = await setup(); const attrib = new Attribution(s.store, s.core, s.clock); return { ...s, attrib, turn: (n: number) => attrib.turnsOf(MASTER_ID).find(t => t.turn === n), line: (task: string) => attrib.turnsForTask(task).find(x => x.session === MASTER_ID) } }
  it('半路并进来的：每件的时间线上都有这一轮，但不抢主任务，也不改这一轮的摘要', async () => {
    const s = await mk(); s.attrib.processStep(MASTER_ID, 1, [say('@L1103-3 怎么样了')], 1); s.clock.advance(1000); s.attrib.processStep(MASTER_ID, 1, [relay('L1103-1'), relay('L1103-2')], 2)
    expect(s.turn(1)).toMatchObject({ primary: { task: 'L1103-3' }, also: ['L1103-1', 'L1103-2'] })
    for (const t of ['L1103-1', 'L1103-2']) expect(s.line(t)).toMatchObject({ role: 'also', layer: LAYER.MERGED, excerpt: '@L1103-3 怎么样了' })
  })
  it('用户没提任务、或只是正文提到 ⇒ 并进来的不会变成主任务', async () => {
    const s = await mk(); s.attrib.processStep(MASTER_ID, 1, [say('随便聊聊')], 1); s.attrib.processStep(MASTER_ID, 1, [relay('L1103-1')], 2); expect(s.turn(1)).toMatchObject({ primary: null, also: ['L1103-1'] })
    s.attrib.processStep(MASTER_ID, 2, [say('L1103-3 先放放')], 1); s.attrib.processStep(MASTER_ID, 2, [relay('L1103-1')], 3); expect(s.turn(2)).toMatchObject({ primary: null, also: ['L1103-1'], maybe: ['L1103-3'] })
  })
  it('回报和用户的话在同一步 ⇒ 这一轮算用户的，摘要写用户的话', async () => {
    const s = await mk(); s.attrib.processStep(MASTER_ID, 1, [relay('L1103-1'), say('@L1103-3 继续')], 1); expect(s.turn(1)).toMatchObject({ primary: { task: 'L1103-3' }, also: ['L1103-1'] }); expect(s.line('L1103-1')!.excerpt).toBe('@L1103-3 继续')
    s.attrib.processStep(MASTER_ID, 2, [relay('L1103-1'), say('随便聊聊')], 1); expect(s.turn(2), '用户没点名也不归给回报').toMatchObject({ primary: null, also: ['L1103-1'] })
  })
  it('回报自己叫醒的一轮照旧归它；接着验收并进来的那件，也不抢先来的', async () => {
    const s = await mk(); s.attrib.processStep(MASTER_ID, 1, [relay('L1103-2')], 1); expect(s.turn(1)!.primary).toMatchObject({ task: 'L1103-2', layer: LAYER.TOOL })
    s.clock.advance(1000); s.attrib.processStep(MASTER_ID, 1, [relay('L1103-1')], 2); s.clock.advance(1000); s.attrib.onTool(MASTER_ID, 'master_review', { task: 'L1103-1' }); expect(s.turn(1)).toMatchObject({ primary: { task: 'L1103-2' }, also: ['L1103-1'] })
  })
  it('并进来以后真的动手做了 ⇒ 用户那一轮归到动手的那件', async () => {
    const s = await mk(); s.attrib.processStep(MASTER_ID, 1, [say('嗯')], 1); s.attrib.processStep(MASTER_ID, 1, [relay('L1103-1')], 2); s.attrib.onTool(MASTER_ID, 'master_review', { task: 'L1103-1' }); expect(s.turn(1)!.primary).toMatchObject({ task: 'L1103-1', layer: LAYER.TOOL })
  })
  it('接线：把第几步传进来', () => { const src = fs.readFileSync(path.join(import.meta.dirname, '../src/index.ts'), 'utf8'); expect(src).toContain('processStep(agent.id, Number(payload?.turn), msgs, Number(payload?.step) || 1)'); expect(src).toContain('noteStep(agent.id, Number(payload?.step), msgs)') })
  it('同一层里先来的当主任务；没有时间的照旧按编号', () => {
    const r = (task: string, at_ms?: number) => ({ task, layer: 2, reason: '', ...(at_ms ? { at_ms } : {}) }); expect(decideTurn([r('A', 9), r('B', 5)]).primary!.task).toBe('B'); expect(decideTurn([r('B'), r('A')]).primary!.task).toBe('A')
  })
})

describe('G32-1 白叫醒的统计', () => {
  it('巡检半路并进来 ⇒ 不算叫醒；自己叫醒的照旧算', async () => {
    const s = await setup(); const p = { id: 'dsh-master:patrol:abc', source: { kind: 'dsh-master', form: 'relay' } }; const outcomes = () => s.store.events({ type: 'wake/outcome' }).length
    s.core.onStatus(MASTER_ID, 'running'); s.clock.advance(1000); s.core.noteWake('patrol', ['stale:L1103-1']); s.core.noteStep(MASTER_ID, 3, [p]); s.core.onStatus(MASTER_ID, 'idle')
    s.clock.advance(1000); s.core.onStatus(MASTER_ID, 'running'); s.core.onStatus(MASTER_ID, 'idle'); expect(outcomes(), '不能算到后面不相干的一轮头上').toBe(0)
    s.clock.advance(1000); s.core.noteWake('patrol', ['stale:L1103-1']); s.clock.advance(10); s.core.onStatus(MASTER_ID, 'running'); s.core.noteStep(MASTER_ID, 1, [p]); s.core.onStatus(MASTER_ID, 'idle'); expect(outcomes()).toBe(1)
  })
})

describe('G32-1 新旧版本', () => {
  it('库里还排着旧版的（followup）⇒ 升级后照样送到，方式不变', async () => {
    const dir = tmpdir('g32old'); const file = path.join(dir, 'master.db'); const old = new Store(file, { maxVersion: 10 }); const row = { to_id: MASTER_ID, from_id: 'exec-a', text: '旧版排的', summary: '', state: 'pending' as const, attempts: 0, next_at_ms: 1, last_error: null, created_at: 'x', updated_at: 'x' }
    old.insertDelivery({ ...row, key: 'old', mode: 'followup' }); old.close(); const s = new Store(file); const h = new Host(); await new Delivery(s, h, fakeClock()).pump(); expect(h.log).toEqual(['followup']); expect(s.getDelivery('old')!.state).toBe('delivered')
    s.insertDelivery({ ...row, key: 'new', mode: 'steer' }); const again = new Store(file, { maxVersion: 6 }); expect(again.getDelivery('new')).toMatchObject({ mode: 'steer', state: 'pending' }); again.insertDelivery({ ...row, key: '旧版写的', mode: 'followup' })
  })
})

describe('G32-1 总管守则', () => {
  it('写明中途插进来的先做完手上这一步、正在跟用户说话先答用户；成员的守则不写', () => {
    const t = rolePrompt('master', MASTER_ID); expect(t).toContain('先把手上这一步做完再看'); expect(t).toContain('正在跟用户说话，就先答用户'); expect(rolePrompt('exec', 'exec-a')).not.toContain('先把手上这一步做完再看')
  })
})
