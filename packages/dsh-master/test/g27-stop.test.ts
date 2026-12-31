/** G27 一键停掉全部：状态、归属、放回消息、中断、叫醒（接线和真宿主行为在 e2e/g27-stop.e2e.test.ts）。 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort } from './helpers.ts'
import { stoppedInfo, setStopped, rosterOwner, putBack, stoppedStream, cancelAll, wake, isQuiet, installStopGate, inboxRows, restore, settleHeld, wakes, ForegroundCalls } from '../src/stop.ts'
import { setPaused } from '../src/pause.ts'
import { Delivery } from '../src/delivery.ts'
import { HeavyQueue } from '../src/heavy.ts'
import { validateAction } from '../src/panel-api.ts'
import { stopLines, continueLines } from '../src/client/index.ts'

/** 照宿主 0.2.x / 0.3.x 的收件箱规则做的假智能体。 */
function fakeAgent(id: string, header: Record<string, unknown> = {}) {
  const q: Record<string, any[]> = { 'next-turn': [], 'next-step': [] }
  const a: any = { id, status: 'idle', session: { header }, log: [] as string[],
    inbox: { get nextTurn() { return q['next-turn'] }, get nextStep() { return q['next-step'] }, prepend: (t: string, m: any) => q[t]!.unshift(m), splice: (t: string, s: number, n: number, ins: any[]) => q[t]!.splice(s, n, ...ins) },
    followup(m: any) { q['next-turn']!.push(m); a.log.push('followup') }, steer(m: any) { q['next-step']!.push(m); a.log.push('steer') }, inject(m: any) { q['next-step']!.push(m); a.log.push('inject') },
    claim(first: boolean) { const c = q['next-step']!.splice(0); if (first) c.push(...q['next-turn']!.splice(0, 1)); return c } }
  return a
}
const m = (id: string, form?: string) => ({ id, source: { form } })

describe('G27 停下的状态', () => {
  it('写进库、清掉就没有；标记坏了也算停着', () => {
    const s = tmpStore(); expect(stoppedInfo(s)).toBeUndefined()
    setStopped(s, { at: '2026-12-24T01:40:00+08:00', interrupted: ['a'] }); expect(stoppedInfo(s)).toEqual({ at: '2026-12-24T01:40:00+08:00', interrupted: ['a'] })
    s.setMeta('stopped', '{坏的'); expect(stoppedInfo(s)).toEqual({ at: '', interrupted: [] })
    s.setMeta('stopped', '{"at":"x"}'); expect(stoppedInfo(s)!.interrupted).toEqual([])
    setStopped(s, undefined); expect(stoppedInfo(s)).toBeUndefined()
  })
})

describe('G27 会话归谁', () => {
  const live = new Map<string, any>(); const add = (a: any) => { live.set(a.id, a); return a }
  const own = (a: any) => rosterOwner(a, id => id === 'alpha.x', id => live.get(id))
  it('花名册里的、它的子代理、子代理的子代理都算；别的会话、用户自己分叉的不算', () => {
    expect(own(add(fakeAgent('alpha.x')))).toBe('alpha.x')
    expect(own(add(fakeAgent('c1', { parentSession: 'alpha.x', origin: 'subagent', delegationDepth: 1 })))).toBe('alpha.x')
    expect(own(add(fakeAgent('c2', { parentSession: 'c1', delegationDepth: 2 })))).toBe('alpha.x')
    expect(own(fakeAgent('other'))).toBeUndefined()
    expect(own(fakeAgent('fork', { parentSession: 'alpha.x' }))).toBeUndefined()
    expect(own(fakeAgent('c3', { parentSession: 'nobody', origin: 'subagent' }))).toBeUndefined()
    expect(own(undefined)).toBeUndefined()
  })
  it('父子关系绕成圈也不会卡死', () => {
    add(fakeAgent('l1', { parentSession: 'l2', origin: 'subagent' })); add(fakeAgent('l2', { parentSession: 'l1', origin: 'subagent' }))
    expect(own(live.get('l1'))).toBeUndefined()
  })
})

describe('G27 拒绝之后消息放回去', () => {
  it('第一步：随带的回 next-step、成轮的回 next-turn，顺序和原来一样；反复拒绝也不多不少', () => {
    const a = fakeAgent('x'); a.inbox.nextStep.push(m('n1', 'notice'), m('s2')); a.inbox.nextTurn.push(m('t1'), m('t2'))
    for (let i = 0; i < 3; i++) expect(putBack(a, a.claim(true), 1)).toBe(3)
    expect(a.inbox.nextStep.map((x: any) => x.id)).toEqual(['n1', 's2']); expect(a.inbox.nextTurn.map((x: any) => x.id)).toEqual(['t1', 't2'])
  })
  it('后面的步骤：全回 next-step；说不要的不放回', () => {
    const a = fakeAgent('x'); a.inbox.nextStep.push(m('s1'), m('drop'), m('s3')); a.inbox.nextTurn.push(m('t1'))
    expect(putBack(a, a.claim(false), 4, x => x.id === 'drop')).toBe(2)
    expect(a.inbox.nextStep.map((x: any) => x.id)).toEqual(['s1', 's3']); expect(a.inbox.nextTurn).toHaveLength(1)
  })
  // G37（待办第 41 项）：后台命令在停着时跑完，宿主用一条「通知」单独开一轮。以前被拒后一律放进 next-step，点「继续」不叫醒、预告也不列
  it('单独开一轮的通知（后台命令跑完）被拒 ⇒ 回 next-turn：预告里有，继续会叫醒；随带的通知照旧不叫醒', async () => {
    const a = fakeAgent('x'); const store = tmpStore('g37'); const on: Record<string, any> = {}
    installStopGate({ on: (k: string, f: any) => { on[k] = f }, agents: { get: () => a } }, { stopped: () => true, drop: () => false, warn: () => {}, remember: (g: any) => store.hold(g.id, inboxRows(g)), forget: () => {},
      ownTurn: (g: any, x: any) => store.held(g.id).some(r => r.id === x.id && r.target === 'next-turn') } as any)
    const arrive = (x: any, own: boolean) => { a.inbox[own ? 'nextTurn' : 'nextStep'].push(x); on['agent/inbox/inserted']({ agent: a, message: x }) }
    const reject = async () => expect(await on['agent/pre-step']({ agent: a, step: 1, messages: a.claim(true) }, async () => ({}))).toEqual({ kind: 'reject' })
    arrive(m('ride', 'notice'), false); expect(inboxRows(a).filter(wakes)).toHaveLength(0)
    arrive(m('job1', 'notice'), true); await reject(); arrive(m('job2', 'notice'), true); await reject()
    expect(a.inbox.nextStep.map((x: any) => x.id)).toEqual(['ride']); expect(a.inbox.nextTurn.map((x: any) => x.id)).toEqual(['job1', 'job2'])
    expect(inboxRows(a).filter(wakes).map(r => r.message.id), '预告列出来').toEqual(['job1', 'job2'])
    a.log.length = 0; expect(wake(a)).toBe(3); expect(a.log).toEqual(['followup', 'followup'])
  })
  it('模型调用的短路：只有一个「被中断」的结束', async () => {
    const got: any[] = []; for await (const c of stoppedStream()) got.push(c)
    expect(got).toEqual([{ type: 'finish', reason: { kind: 'aborted', failure: { message: expect.stringContaining('已全部停下'), code: 'ABORTED' } } }])
  })
})

describe('G27 中断', () => {
  it('停下来的、到点没停的、一调就抛错的分开写；留着收件箱', async () => {
    const seen: any[] = []; const mk = (id: string, cancel: () => void, idle: Promise<void>) => ({ id, status: 'running', cancel: (...x: any[]) => { seen.push(x); cancel() }, whenIdle: () => idle })
    const r = await cancelAll([mk('ok', () => {}, Promise.resolve()), mk('stuck', () => {}, new Promise(() => {})), mk('boom', () => { throw new Error('没有权限') }, Promise.resolve())], 30)
    expect(r[0]).toEqual({ id: 'ok', stopped: true })
    expect(r[1]).toMatchObject({ id: 'stuck', stopped: false, why: expect.stringContaining('还没停下来') })
    expect(r[2]).toMatchObject({ id: 'boom', stopped: false, why: expect.stringContaining('没有权限') })
    expect(seen).toEqual(Array(3).fill([{ kind: 'user' }, { keepInbox: true }]))
  })
})

describe('G27 继续时叫醒', () => {
  it('按原来的顺序重新发；空的、只有通知的不叫醒', () => {
    const a = fakeAgent('x'); a.inbox.nextTurn.push(m('t1'), m('t2')); a.inbox.nextStep.push(m('n', 'notice'))
    expect(wake(a)).toBe(3); expect(a.inbox.nextTurn.map((x: any) => x.id)).toEqual(['t1', 't2']); expect(a.log).toEqual(['followup', 'followup'])
    const b = fakeAgent('b'); expect(wake(b)).toBe(0); b.inbox.nextStep.push(m('n', 'notice')); expect(wake(b)).toBe(0); expect(b.log).toEqual([]); expect(b.inbox.nextStep).toHaveLength(1)
    const c = fakeAgent('c'); c.inbox.nextStep.push(m('n', 'notice'), m('s')); expect(wake(c)).toBe(2); expect(c.log).toEqual(['inject', 'steer']); expect(c.inbox.nextStep.map((x: any) => x.id)).toEqual(['n', 's'])
  })
})

describe('G27 两道闸', () => {
  const setup = (stopped: () => boolean) => {
    const on: Record<string, any> = {}; const opts: any[] = []; const agent = fakeAgent('alpha.x'); const store = tmpStore(); const alive = { v: true }
    installStopGate({ on: (k: string, f: any, o: any) => { on[k] = f; if (o) opts.push(o) }, agents: { get: (id: string) => id === 'alpha.x' && alive.v ? agent : undefined } }, { stopped: a => a === agent && stopped(), drop: m => m.id === '保底', warn: () => {}, remember: a => store.hold(a.id, inboxRows(a)), forget: (a, id) => store.unhold(a.id, id), forgetMs: 5 })
    return { on, opts, agent, store, alive }
  }
  it('停着：这一步拒绝、消息放回、后面的监听不跑；没停：原样交给后面', async () => {
    let stop = true; let ran = 0; const { on, opts, agent, store } = setup(() => stop); const next = async () => { ran++; return { kind: 'enter', messages: [] } }
    expect(await on['agent/pre-step']({ agent, step: 1, messages: [m('n', 'notice'), m('保底'), m('t')] }, next)).toEqual({ kind: 'reject' })
    expect(ran).toBe(0); expect(agent.inbox.nextTurn.map((x: any) => x.id)).toEqual(['t']); expect(agent.inbox.nextStep.map((x: any) => x.id)).toEqual(['n'])
    stop = false; expect(await on['agent/pre-step']({ agent, step: 1, messages: [] }, next)).toEqual({ kind: 'enter', messages: [] }); expect(ran).toBe(1)
    expect(opts).toEqual([{ prepend: true }, { prepend: true }]); expect(store.held('alpha.x').map(r => r.id)).toEqual(['n', 't'])
  })
  it('停着：起标题、压缩、已经过了第一道的调用都不出去；别的会话、不属于任何会话的调用不受影响', async () => {
    const { on } = setup(() => true); let out = 0; const next = () => { out++; return (async function* () { yield { type: 'text-delta', text: '真的调了' } })() }
    const read = async (o: any) => { const r: any[] = []; for await (const c of on['llm/stream'](o, next)) r.push(c.type === 'finish' ? c.reason.kind : c.text); return r }
    expect(await read({ sessionId: 'alpha.x', purpose: 'session-title' })).toEqual(['aborted']); expect(out).toBe(0)
    expect(await read({ sessionId: '别的' })).toEqual(['真的调了']); expect(await read({})).toEqual(['真的调了']); expect(out).toBe(2)
  })
})

describe('G27 停着时留底，重开后补回', () => {
  it('被拒的、排在后面的、只是通知的都留一份；重复留不多出来；没停时不留', async () => {
    let stop = true; const on: any = {}; const agent = fakeAgent('alpha.x'); const store = tmpStore()
    installStopGate({ on: (k: string, f: any) => { on[k] = f }, agents: { get: () => agent } }, { stopped: () => stop, drop: () => false, warn: () => {}, remember: a => store.hold(a.id, inboxRows(a)), forget: () => {} })
    agent.inbox.nextTurn.push(m('t1'), m('t2')); agent.inbox.nextStep.push(m('n', 'notice'))
    for (let i = 0; i < 2; i++) await on['agent/pre-step']({ agent, step: 1, messages: agent.claim(true) }, async () => ({}))
    expect(store.held('alpha.x').map(r => [r.id, r.target])).toEqual([['n', 'next-step'], ['t1', 'next-turn'], ['t2', 'next-turn']]); expect(store.heldCount()).toBe(2); expect(store.heldCount('alpha.x')).toBe(2); expect(store.heldSessions()).toEqual(['alpha.x'])
    agent.inbox.nextTurn.push(m('t3')); on['agent/inbox/inserted']({ agent, message: m('t3') }); expect(store.heldCount()).toBe(3)
    stop = false; agent.inbox.nextTurn.push(m('t4')); on['agent/inbox/inserted']({ agent, message: m('t4') }); expect(store.heldCount()).toBe(3)
  })
  it('宿主关闭清空了收件箱、重开后又来了新的：缺的补在前面，顺序不变；补两遍不重复', () => {
    const s = tmpStore(); const a = fakeAgent('x'); a.inbox.nextTurn.push(m('t1'), m('t2')); a.inbox.nextStep.push(m('n', 'notice')); s.hold('x', inboxRows(a))
    const b = fakeAgent('x'); b.inbox.nextTurn.push(m('t3')); s.hold('x', inboxRows(b))
    expect(restore(b, s.held('x'))).toBe(3); expect(b.inbox.nextTurn.map((x: any) => x.id)).toEqual(['t1', 't2', 't3']); expect(b.inbox.nextStep.map((x: any) => x.id)).toEqual(['n']); expect(b.log).toEqual([])
    expect(restore(b, s.held('x'))).toBe(0); s.unhold('x', 't1'); expect(s.held('x').map(r => r.id)).toEqual(['n', 't2', 't3']); s.unhold('x'); expect(s.held('x')).toEqual([])
  })
  it('留底里已经有的，投递表记成送到、不再投；别的会话的、留底里没有的照旧投', async () => {
    const s = tmpStore(); const port = new FakeDeliveryPort(); const d = new Delivery(s, port, fakeClock())
    d.enqueue({ key: 'k1', from: 'm', to: 'x', mode: 'followup', text: '刚投出去就关了' }); d.enqueue({ key: 'k2', from: 'm', to: 'x', mode: 'followup', text: '还没投' }); d.enqueue({ key: 'k3', from: 'm', to: 'y', mode: 'followup', text: '别的会话' })
    s.hold('x', [{ target: 'next-turn', message: { id: 'dsh-master:k1' } }, { target: 'next-turn', message: { id: 'dsh-master:k3' } }, { target: 'next-turn', message: { id: '用户的话' } }])
    expect(settleHeld(s, 'x', '2026-12-24T08:30:00+08:00')).toBe(1); await d.pump()
    expect(port.calls.map(c => c.messageId)).toEqual(['dsh-master:k2', 'dsh-master:k3']); expect(s.getDelivery('k1')!.state).toBe('delivered'); expect(settleHeld(s, 'x', 'x')).toBe(0)
  })
  it('单独成轮的通知（后台命令跑完了）会叫醒模型 ⇒ 要算进条数；随带的通知不算。算的和真叫醒的对得上', () => {
    const s = tmpStore(); const a = fakeAgent('x'); a.inbox.nextTurn.push(m('后台跑完了', 'notice')); a.inbox.nextStep.push(m('随带', 'notice')); s.hold('x', inboxRows(a))
    expect(inboxRows(a).filter(wakes).map(r => r.message.id)).toEqual(['后台跑完了']); expect(s.heldCount('x')).toBe(1); expect(wake(a)).toBeGreaterThan(0)
    const b = fakeAgent('b'); b.inbox.nextStep.push(m('随带', 'notice')); s.hold('b', inboxRows(b)); expect(inboxRows(b).filter(wakes)).toEqual([]); expect(s.heldCount('b')).toBe(0); expect(wake(b)).toBe(0)
  })
  it('接线：送出留底的函数里，补回 → 叫醒 → 记送到 → 删留底，一步不少、顺序不乱', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../src/index.ts'), 'utf8'); const body = src.slice(src.indexOf('async function releaseHeld('), src.indexOf('async function finishContinue('))
    const at = ['restore(a, ', 'wake(a)', 'settleHeld(u.store, id,', 'u.store.unhold(id)'].map(x => body.indexOf(x)); expect(at.every(x => x > 0), JSON.stringify(at)).toBe(true); expect(at).toEqual([...at].sort((a, b) => a - b))
  })
  it('用户在界面上撤掉的不再补回；宿主关闭时的清空不算用户撤的', async () => {
    const { on, agent, store, alive } = (() => { const on: any = {}; const agent = fakeAgent('alpha.x'); const store = tmpStore(); const alive = { v: true }
      installStopGate({ on: (k: string, f: any) => { on[k] = f }, agents: { get: () => alive.v ? agent : undefined } }, { stopped: () => true, drop: () => false, warn: () => {}, remember: a => store.hold(a.id, inboxRows(a)), forget: (a, id) => store.unhold(a.id, id), forgetMs: 5 }); return { on, agent, store, alive } })()
    store.hold('alpha.x', [{ target: 'next-turn', message: m('t1') }, { target: 'next-turn', message: m('t2') }])
    on['agent/inbox/discarded']({ agent, message: m('t1') }); await new Promise(r => setTimeout(r, 30)); expect(store.held('alpha.x').map(r => r.id)).toEqual(['t2'])
    alive.v = false; on['agent/inbox/discarded']({ agent, message: m('t2') }); await new Promise(r => setTimeout(r, 30)); expect(store.held('alpha.x').map(r => r.id)).toEqual(['t2'])
  })
})

describe('G27 取走了、还没开始处理就被中断的消息', () => {
  const setup = () => {
    const on: Record<string, any[]> = {}; const agent = fakeAgent('alpha.x'); const store = tmpStore(); const f = { stop: true }
    const gate = installStopGate({ on: (k: string, fn: any) => { (on[k] ??= []).push(fn) }, agents: { get: (id: string) => id === agent.id ? agent : undefined } }, { stopped: a => !!a && f.stop, drop: x => x.id === '保底', warn: () => {}, remember: a => store.hold(a.id, inboxRows(a)), forget: () => {} })
    const emit = (k: string, ...a: any[]) => { for (const fn of on[k] ?? []) fn(...a) }
    return { gate, agent, store, f, claim: (...l: any[]) => l.forEach(message => emit('agent/inbox/claimed', { agent, message, turn: 1 })), end: (kind: string) => emit('session/event', { id: agent.id }, { type: 'turn/end', data: { reason: { kind } } }),
      start: () => emit('session/event', { id: agent.id }, { type: 'step/start', data: {} }), back: (message: any) => { agent.inbox.prepend('next-turn', message); emit('agent/inbox/inserted', { agent, message }) } }
  }
  it('0.2.x 不放回 ⇒ 自己放回、留底，顺序和去处不变；自己的定时保底不放', () => {
    const t = setup(); t.agent.inbox.nextTurn.push(m('t2')); t.claim(m('n', 'notice'), m('保底'), m('t1')); t.end('aborted')
    expect(t.gate.reclaim(t.agent)).toBe(2); expect(t.agent.inbox.nextTurn.map((x: any) => x.id)).toEqual(['t1', 't2']); expect(t.agent.inbox.nextStep.map((x: any) => x.id)).toEqual(['n'])
    expect(t.store.held('alpha.x').map(r => r.id)).toEqual(['n', 't1', 't2']); expect(t.gate.reclaim(t.agent), '只放一次').toBe(0)
  })
  it('0.3.0 宿主自己放回了 ⇒ 不再放一遍', () => { const t = setup(); t.claim(m('t1')); t.back(m('t1')); t.end('aborted'); expect(t.gate.reclaim(t.agent)).toBe(0); expect(t.agent.inbox.nextTurn).toHaveLength(1) })
  it('宿主放回以后用户又撤掉了 ⇒ 不再塞回去', () => { const t = setup(); t.claim(m('t1')); t.back(m('t1')); t.agent.inbox.nextTurn.length = 0; t.end('aborted'); expect(t.gate.reclaim(t.agent)).toBe(0); expect(t.agent.inbox.nextTurn).toHaveLength(0) })
  it('已经开始处理的、正常结束的、被拒的、用户自己中断的：都不放', () => {
    for (const go of [(t: any) => { t.start(); t.end('aborted') }, (t: any) => t.end('completed'), (t: any) => t.end('blocked'), (t: any) => { t.f.stop = false; t.end('aborted'); t.f.stop = true }]) {
      const t = setup(); t.claim(m('t1')); go(t); expect(t.gate.reclaim(t.agent)).toBe(0); expect(t.agent.inbox.nextTurn).toHaveLength(0)
    }
  })
})

describe('G27 插件自己也安静', () => {
  it('停着或暂停都算安静', () => {
    const s = tmpStore(); expect(isQuiet(s)).toBe(false)
    setPaused(s, { at: 'x', by: 'user' }); expect(isQuiet(s)).toBe(true); setPaused(s, undefined)
    setStopped(s, { at: 'x', interrupted: [] }); expect(isQuiet(s)).toBe(true); setStopped(s, undefined); expect(isQuiet(s)).toBe(false)
  })
  it('消息只排不投；投到一半停下，后面的也留着；放开后按顺序投完', async () => {
    const s = tmpStore(); const clock = fakeClock(); let hold = true
    const port = new FakeDeliveryPort(); const deliver = port.deliver.bind(port); port.deliver = async i => { const r = await deliver(i); hold = true; return r }
    const d = new Delivery(s, port, clock, { hold: () => hold }); for (const k of ['a', 'b', 'c']) d.enqueue({ key: k, from: 'm', to: 'x', mode: 'followup', text: k })
    await d.pump(); expect(port.calls).toHaveLength(0)
    hold = false; await d.pump(); expect(port.calls.map(c => c.messageId)).toEqual(['dsh-master:a']); expect(s.deliveriesByState('pending')).toHaveLength(2)
    port.deliver = deliver; hold = false; await d.pump(); expect(port.calls.map(c => c.messageId)).toEqual(['dsh-master:a', 'dsh-master:b', 'dsh-master:c'])
  })
  // Windows 上命令外面会包一层 PowerShell（设编码、带出退出码）⇒ 看里面单独成行的那句
  it.each(['darwin', 'win32'] as const)('停着的项目排着的重活不开跑，别的项目照跑（%s）', async platform => {
    const s = tmpStore(); const spawned: string[] = []; let hold = true
    const q = new HeavyQueue(s, fakeClock(), { logDir: tmpdir('g27h'), freeGb: () => 32, guard: () => undefined, onDone: () => {}, hold: x => hold && x === 'alpha.x', platform,
      spawn: ((_c: string, a: string[]) => { spawned.push(a.at(-1)!.split('\n').find(l => l === 'A' || l === 'B') ?? a.at(-1)!); return { on: (k: string, f: any) => { if (k === 'exit') setImmediate(() => f(0)) } } }) as any })
    await q.submit({ session: 'alpha.x', label: '停着的', command: 'A', cwd: '/', minFreeGb: 1 }); await q.submit({ session: 'beta.y', label: '别的', command: 'B', cwd: '/', minFreeGb: 1 })
    await new Promise(r => setTimeout(r, 30)); expect(spawned).toEqual(['B']); expect(q.jobs().find(j => j.label === '停着的')!.state).toBe('queued')
    hold = false; q.tick(); await new Promise(r => setTimeout(r, 30)); expect(spawned).toEqual(['B', 'A'])
  })
})

describe('G27 看板', () => {
  it('动作在白名单里', () => { expect(validateAction({ action: 'stop-all' })).toEqual({ action: 'stop-all' }); expect(validateAction({ action: 'continue-all' })).toEqual({ action: 'continue-all' }) })
  it('停下前写明会停几个、是谁、和暂停的区别；后台命令如实写停不掉', () => {
    const t = stopLines({ running: [{ title: '总管' }, { title: '子代理' }, { title: '子代理' }], background: 2, queued: 0 }).join('\n')
    expect(t).toContain('3 个会话'); expect(t).toContain('总管、子代理（2 个）'); expect(t).toContain('一次模型都不调'); expect(t).toContain('2 条后台命令会自己跑完，停不掉'); expect(t).toContain('「暂停总管」')
    const none = stopLines({ running: [], background: 0 }).join('\n'); expect(none).toContain('现在没有会话在干活'); expect(none).not.toContain('后台命令')
  })
  it('继续前列出会接着做什么；没有就说没有', () => {
    const t = continueLines({ interrupted: [{ title: '成员 X' }], waiting: [{ title: '总管', n: 2, first: '状态=完成' }], reminders: 1, heavy: 3, paused: true })
    expect(t).toEqual(['接着做被中断的那一轮：成员 X。', '总管：处理排着的 2 条消息，第一条「状态=完成」。', '补发 1 个到点提醒，会叫醒总管。', '开跑排着的 3 件重活。', expect.stringContaining('「暂停总管」还开着')])
    expect(continueLines({ interrupted: [], waiting: [] })).toEqual([expect.stringContaining('没有排着的事')])
  })
})

describe('G27 停不掉的后台命令只数真的在后台的', () => {
  const call = (callId: string, name = 'bash') => ({ type: 'tool/call', data: { name, callId } }); const result = (callId: string) => ({ type: 'tool/result', data: { message: { toolCallId: callId } } })
  it('前台的要减掉；转到后台（先回了结果）、一轮结束以后就算后台；等批准的没有对应任务，不减', () => {
    const f = new ForegroundCalls(); f.onEvent('x', call('a')); f.onEvent('x', call('r', 'read'))
    expect(f.background('x', 1), '唯一一条在前台').toBe(0); expect(f.background('x', 2)).toBe(1); expect(f.background('y', 1), '别的会话不受影响').toBe(1)
    f.onEvent('x', result('a')); expect(f.background('x', 1), '转到后台了').toBe(1)
    f.onEvent('x', call('b', 'pwsh')); expect(f.background('x', 1)).toBe(0); f.onEvent('x', { type: 'turn/end', data: {} }); expect(f.background('x', 1)).toBe(1)
    f.onEvent('x', call('c')); expect(f.background('x', 1, new Set(['c']))).toBe(1); expect(f.background('x', 0)).toBe(0)
  })
})
