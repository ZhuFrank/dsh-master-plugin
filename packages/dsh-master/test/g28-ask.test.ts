/** G28「等你定」卡片做完整 + 选错 10 秒内能撤回（浏览器和真宿主行为在 e2e/g28-ask.e2e.test.ts）。 */
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { Store } from '../src/store.ts'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { Attribution } from '../src/attrib.ts'
import { PanelService, ANSWER_UNDO_MS } from '../src/panel-service.ts'
import { validateAction } from '../src/panel-api.ts'
import { needYouCount } from '../src/board-groups.ts'
import { askOutcome, isSendKey, stopLines, continueLines } from '../src/client/index.ts'
import { tmpdir, tmpStore, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

const flush = () => new Promise(r => setTimeout(r, 5))
async function setup(dir = tmpdir('g28'), clock = fakeClock()) {
  const store = new Store(path.join(dir, 'master.db')); const dport = new FakeDeliveryPort(); const sport = new FakeSessionPort()
  const core = new Core(store, new Delivery(store, dport, clock), sport, clock, { idleGraceMs: 2000, timer: () => () => {} })
  const prompts: Array<{ ref: string; text: string }> = []; const net = { fail: false }
  const panel = new PanelService(store, core, new Attribution(store, core, clock), { promptUser: async (_s, ref, c: any) => { if (net.fail) throw new Error('断网'); prompts.push({ ref, text: c[0].text }) }, turnText: async () => undefined }, clock)
  await core.ensureMaster(tmpdir('m')); if (!store.getSession('exec-a')) { await core.spawn({ name: 'a', cwd: tmpdir('a'), title: 'A' }, MASTER_ID); await core.dispatch({ task: 'L1224-1', kind: 'light', title: '小活', to: 'a', text: '做' }, MASTER_ID) }
  await flush(); dport.calls.length = 0
  const tool = (name: string, a: any) => core.toolsFor(MASTER_ID).find(t => t.name === name)!.run(a, MASTER_ID) as Promise<any>
  const ask = (x: any = {}) => tool('master_ask_user', { task: 'L1224-1', question: '用甲还是乙？', options: ['甲', '乙'], ...x })
  const answers = () => dport.calls.filter(c => /^dsh-master:answer:/.test(c.messageId)).map(c => c.text.match(/回答：(.*)/)![1])
  const at = async (ms: number) => { clock.advance(ms); await panel.answers.tick(); await flush() }
  return { dir, clock, store, core, panel, dport, sport, prompts, net, tool, ask, answers, at, card: () => panel.state({}).asks, close: () => store.db.close() }
}

describe('G28 总管怎么问', () => {
  it('推荐第几个从 1 数，存进卡片；数错、没有选项就报错', async () => {
    const s = await setup(); expect(await s.ask({ recommend: 2 })).toMatchObject({ recommend: 2 }); expect(s.card()[0]).toMatchObject({ options: ['甲', '乙'], recommended: 1 })
    for (const recommend of [0, 3, 1.5, 'x']) await expect(s.ask({ question: `换一题 ${recommend}`, recommend })).rejects.toThrow(/从 1 数/)
    await expect(s.ask({ question: '没选项', options: [], recommend: 1 })).rejects.toThrow(/0 个选项/); expect((await s.ask({ question: '不推荐' })).recommend).toBeUndefined()
  })
  it('撤回：卡片没了，写明原因；再撤、再替用户结都报错', async () => {
    const s = await setup(); const q = await s.ask(); await s.tool('master_ask_withdraw', { code: q.code, reason: '资料里已经写了' }); expect(s.card()).toEqual([])
    expect(s.panel.askIndex()[q.code]).toMatchObject({ state: 'answered', closedBy: 'withdrawn', answer: '资料里已经写了' })
    await expect(s.tool('master_ask_withdraw', { code: q.code, reason: 'x' })).rejects.toThrow(/已经结案/); await expect(s.tool('master_ask_close', { code: q.code, answer: 'x' })).rejects.toThrow(/已经结案/)
    await expect(s.panel.act({ action: 'answer', ask: q.id, answer: '甲' })).rejects.toThrow(/总管已经撤回/)
  })
  it('重新问：replaces 指定的作废；同一件任务、同一句话不写 replaces 也自动作废；别的任务、别的问题不动', async () => {
    const s = await setup(); const a = await s.ask(); const b = await s.ask({ question: '甲、乙、丙选哪个？', options: ['甲', '乙', '丙'], replaces: a.code }); expect(b.replaced).toBe(a.code)
    expect(s.panel.askIndex()[a.code]).toMatchObject({ closedBy: 'replaced', replacedBy: b.code }); await expect(s.panel.act({ action: 'answer', ask: a.id, answer: '甲' })).rejects.toThrow(new RegExp(b.code))
    const other = await s.ask({ question: '另一件？' }); const c = await s.ask({ question: '甲、 乙、丙选哪个?' }); expect(c.replaced).toBe(b.code); const d = await s.ask({ task: 'L1224-9', question: '另一件？' }); expect(d.replaced).toBeUndefined()
    expect(s.card().map(x => x.code)).toEqual([other.code, c.code, d.code]); await expect(s.ask({ question: '再来', replaces: 'Q0101-9' })).rejects.toThrow(/没有等你定/); await expect(s.ask({ question: '再来', replaces: a.code })).rejects.toThrow(new RegExp(`换成了 ${b.code}`))
  })
  it('总管照对话里说的结 ⇒ 记成总管结的；旧版结的没记 ⇒ 不说是用户选的', async () => {
    const s = await setup(); const q = await s.ask(); await s.tool('master_ask_close', { code: q.code, answer: '甲' }); expect(s.panel.askIndex()[q.code]).toMatchObject({ closedBy: 'master', answer: '甲' })
    s.store.db.prepare('UPDATE asks SET closed_by = NULL WHERE id = ?').run(q.id); expect(s.panel.askIndex()[q.code]!.closedBy).toBeNull(); const it = s.panel.thread('L1224-1').items.find((x: any) => x.kind === 'ask') as any; expect(it.closedBy).toBeNull()
  })
  it('选了还没发出时，总管不能撤回、替换、替用户结；话里不说用户选了什么', async () => {
    const s = await setup(); const q = await s.ask(); await s.panel.act({ action: 'answer', ask: q.id, answer: '乙' })
    for (const go of [() => s.tool('master_ask_withdraw', { code: q.code, reason: 'x' }), () => s.ask({ question: '改问', replaces: q.code }), () => s.ask(), () => s.tool('master_ask_close', { code: q.code, answer: 'x' })]) {
      const e = await go().then(() => '', x => String(x.message)); expect(e).toMatch(/答案马上就到/); expect(e).not.toContain('乙')
    }
    expect(s.card()).toHaveLength(1); await s.at(10_000); expect(s.answers()).toEqual(['乙'])
  })
})

describe('G28 选了先存着，10 秒后才发', () => {
  it('默认 10 秒；到点前不发，到点发一次；发出后不能撤', async () => {
    expect(ANSWER_UNDO_MS).toBe(10_000); const s = await setup(); const q = await s.ask(); expect(await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' })).toMatchObject({ ok: true, pending: '甲', inMs: 10_000 })
    await s.at(9_999); expect(s.answers()).toEqual([]); expect(s.card()[0]!.pending).toEqual({ answer: '甲', inMs: 1 })
    await s.at(1); await s.at(60_000); expect(s.answers()).toEqual(['甲']); expect(s.card()).toEqual([]); expect(s.panel.askIndex()[q.code]).toMatchObject({ answer: '甲', closedBy: 'user' }); await expect(s.panel.act({ action: 'answer-undo', ask: q.id })).rejects.toThrow(/已经发出去/)
  })
  it('撤回后改选：只发后选的，时间重新数；没选时撤回什么都不发生', async () => {
    const s = await setup(); const q = await s.ask(); expect(await s.panel.act({ action: 'answer-undo', ask: q.id })).toEqual({ ok: true, undone: false }); await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); await s.at(8000)
    expect(await s.panel.act({ action: 'answer-undo', ask: q.id })).toEqual({ ok: true, undone: true, answer: '甲' }); expect(s.card()[0]!.pending).toBeNull(); await s.at(5000); expect(s.answers()).toEqual([])
    await s.panel.act({ action: 'answer', ask: q.id, answer: '自己写的一句' }); await s.at(9000); expect(s.answers()).toEqual([]); await s.at(1000); expect(s.answers()).toEqual(['自己写的一句'])
  })
  it('连点、两台设备选同一个：算一次，不重新数；选了别的：报错写明已选什么，以先选的为准', async () => {
    const s = await setup(); const q = await s.ask(); await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); await s.at(4000); expect(await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' })).toMatchObject({ inMs: 6000 })
    await expect(s.panel.act({ action: 'answer', ask: q.id, answer: '乙' })).rejects.toThrow(/已经选了「甲」.*撤回/); await s.at(6000); expect(s.answers()).toEqual(['甲']); await expect(s.panel.act({ action: 'answer', ask: q.id, answer: '乙' })).rejects.toThrow(/回答过/)
  })
  it('10 秒内重启：选的还在，到点发一次', async () => {
    const s = await setup(); const q = await s.ask(); await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); s.clock.advance(3000); s.close()
    const t = await setup(s.dir, s.clock); expect(t.card()[0]!.pending).toEqual({ answer: '甲', inMs: 7000 }); await t.at(7000); await t.at(7000); expect(t.answers()).toEqual(['甲'])
  })
  it('发的时候才看该找谁：10 秒里成员被关了就交给总管；投递报错就留着下次再发，不会结了案却没发', async () => {
    const s = await setup(); const q = await s.ask(); await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); const real = s.core.systemNotify.bind(s.core); let boom = true
    s.core.systemNotify = (x: any) => { if (boom && x.key.startsWith('answer:')) throw new Error('限频'); return real(x) }
    s.clock.advance(10_000); await expect(s.panel.answers.tick()).rejects.toThrow('限频'); expect(s.card()[0]!.pending).toMatchObject({ answer: '甲' }); boom = false; await s.at(0); expect(s.answers()).toEqual(['甲'])
    const q2 = await s.ask({ task: 'L1224-9', question: '没有负责人' }); await s.panel.act({ action: 'answer', ask: q2.id, answer: '乙' }); await s.at(10_000); expect(s.prompts.map(p => p.text.split('\n').at(-1))).toEqual(['回答：乙'])
  })
})

describe('G28 发出去了要真的送到', () => {
  const none = { ids: new Set<string>(), rpc: new Set<string>() }
  it('发给总管断网：不丢，用同一个请求号接着发；成了就不再发', async () => {
    const s = await setup(); const q = await s.ask({ task: 'L1224-9' }); s.net.fail = true; await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); s.clock.advance(10_000); await expect(s.panel.answers.tick()).rejects.toThrow('断网')
    const ref = s.panel.answers.unconfirmed()[0]!.sent.ref; s.net.fail = false; await s.at(2000); await s.at(2000); expect(s.prompts.map(p => p.ref)).toEqual([ref])
  })
  it('一条发不出去不拦着后面的；上一次还没返回时不重复推', async () => {
    const s = await setup(); const a = await s.ask({ task: 'L1224-9' }); const b = await s.ask(); s.net.fail = true; for (const q of [a, b]) await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); s.clock.advance(10_000)
    await expect(s.panel.answers.tick()).rejects.toThrow('断网'); await flush(); expect(s.answers()).toEqual(['甲']); s.clock.advance(2000)
    let go!: () => void; let n = 0; (s.panel as any).port.promptUser = () => { n++; return new Promise<void>(r => { go = r }) }; const first = s.panel.answers.tick(); await flush(); await s.panel.answers.tick(); expect(n).toBe(1); go(); await first; await s.at(0); expect(n).toBe(1)
  })
  it('宿主收下了、还没记账就关了：重开后没见到就换号补发', async () => {
    const s = await setup(); const a = await s.ask({ task: 'L1224-9' }); s.net.fail = true; await s.panel.act({ action: 'answer', ask: a.id, answer: '甲' }); s.clock.advance(10_000); await s.panel.answers.tick().catch(() => {}); s.net.fail = false
    expect((await s.panel.answers.recover(async () => none)).resent).toBe(1); await s.at(0); expect(s.prompts.map(p => p.ref.slice(-3))).toEqual([':r2'])
  })
  it('进了对方会话记录才算完；别的会话、别的消息不算', async () => {
    const s = await setup(); const a = await s.ask(); const b = await s.ask({ task: 'L1224-9' }); for (const q of [a, b]) await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); await s.at(10_000)
    const [m, p] = s.panel.answers.unconfirmed().map(x => x.sent); s.panel.answers.recorded('别的', { id: `dsh-master:${m!.ref}` }); s.panel.answers.recorded('exec-a', { id: 'x' }); s.panel.answers.recorded(MASTER_ID, {}); expect(s.panel.answers.unconfirmed()).toHaveLength(2)
    s.panel.answers.recorded('exec-a', { id: `dsh-master:${m!.ref}` }); s.panel.answers.recorded(MASTER_ID, { rpcId: p!.ref }); expect(s.panel.answers.unconfirmed()).toEqual([])
  })
  it('重开后：记录里、收件箱里都没有的补发一次；已经有的不补', async () => {
    const s = await setup(); const a = await s.ask(); const b = await s.ask({ task: 'L1224-9' }); for (const q of [a, b]) await s.panel.act({ action: 'answer', ask: q.id, answer: '甲' }); await s.at(10_000); const refs = s.panel.answers.unconfirmed().map(x => x.sent.ref)
    expect((await s.panel.answers.recover(async id => id === 'exec-a' ? { ids: new Set([`dsh-master:${refs[0]}`]), rpc: new Set() } : { ids: new Set(), rpc: new Set([refs[1]!]) })).resent).toBe(0); expect(s.panel.answers.unconfirmed()).toEqual([])
    const c = await s.ask({ question: '再一件' }); const d = await s.ask({ task: 'L1224-9', question: '再一件' }); for (const q of [c, d]) await s.panel.act({ action: 'answer', ask: q.id, answer: '丙' }); await s.at(10_000); s.dport.calls.length = 0; s.dport.history.clear(); s.prompts.length = 0
    expect((await s.panel.answers.recover(async () => none)).resent).toBe(2); await s.at(5000); await (s.core as any).delivery.pump(); expect(s.answers()).toEqual(['丙']); expect(s.prompts).toHaveLength(1); expect(s.prompts[0]!.ref, '宿主认得旧号，要换一个').toMatch(/:r2$/); await s.at(5000); expect(s.prompts).toHaveLength(1)
  })
})

describe('G28 库升到 v9', () => {
  it('旧提问一条不少；谁结的照事件补上；旧版（只懂 v8）还能读写', () => {
    const file = path.join(tmpdir('g28m'), 'master.db'); const old = new Store(file, { maxVersion: 8 }); const at = '2026-12-24T09:00:00+08:00'
    for (let i = 0; i < 3; i++) old.db.prepare('INSERT INTO asks(task, question, options, created_at, code) VALUES(?,?,?,?,?)').run('T001', `问 ${i}`, '["A"]', at, `Q1224-${i + 1}`)
    for (const [id, via] of [[1, undefined], [2, 'conversation']] as const) { old.db.prepare("UPDATE asks SET state = 'answered', answer = 'A', answered_at = ? WHERE id = ?").run(at, id); old.addEvent({ at, task: 'T001', type: 'ask/answered', data: { id, answer: 'A', ...(via ? { via } : {}) } }) }
    old.db.close(); const s = new Store(file); expect(s.asksFor('T001').map(a => [a.code, a.state, a.closed_by, a.pending, a.recommended, a.sent])).toEqual([['Q1224-1', 'answered', 'user', null, null, null], ['Q1224-2', 'answered', 'master', null, null, null], ['Q1224-3', 'open', null, null, null, null]])
    s.closeAsk(3, { answer: '不用问了', by: 'withdrawn', at }); s.db.close(); const back = new Store(file, { maxVersion: 8 }); expect(back.db.prepare("SELECT count(*) AS c FROM asks WHERE state = 'open'").get()).toEqual({ c: 0 }); back.db.close()
  })
  it('G27 补：留底按会话分开，取一个不会带出别人的', () => {
    const s = tmpStore(); const m = (id: string) => ({ target: 'next-turn' as const, message: { id } }); s.hold('x', [m('x1'), m('same')]); s.hold('y', [m('y1'), m('same')])
    expect(s.held('x').map(r => r.id)).toEqual(['x1', 'same']); expect(s.held('y').map(r => r.id)).toEqual(['y1', 'same']); expect(s.held('z')).toEqual([]); s.unhold('x'); expect(s.held('y')).toHaveLength(2); s.unhold('y', 'same'); expect(s.held('y').map(r => r.id)).toEqual(['y1'])
  })
})

describe('G28 界面', () => {
  it('动作白名单', () => { expect(validateAction({ action: 'answer-undo', ask: 3 })).toEqual({ action: 'answer-undo', ask: 3 }); for (const ask of ['3', 0, 1.5, undefined]) expect(validateAction({ action: 'answer-undo', ask })).toMatchObject({ error: expect.stringMatching(/正整数/) }) })
  it('结了的写明是谁结的', () => {
    const a = (closedBy: string | null, answer: string | null = '甲', replacedBy: string | null = null) => askOutcome({ state: 'answered', answer, closedBy, replacedBy })
    expect(a('user')).toBe('甲（你选的）'); expect(a('master')).toBe('甲（总管照你在对话里说的结的）'); expect(a('withdrawn', '不用问了')).toBe('总管撤回了：不用问了'); expect(a('replaced', null, 'Q1224-3')).toBe('总管重新问了，看 Q1224-3'); expect(askOutcome({ state: 'open', answer: null })).toBe('还没答'); expect(a(null), '没记是谁结的，不乱写').toBe('甲')
  })
  it('输入法选词时的回车不发送（Chrome 看 isComposing，Safari 看 229）；Shift+回车不发送', () => {
    expect(isSendKey({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(true); expect(isSendKey({ key: 'Enter', nativeEvent: { isComposing: true, keyCode: 229 } })).toBe(false); expect(isSendKey({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(false)
    expect(isSendKey({ key: 'Enter', nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(false); expect(isSendKey({ key: 'Enter', shiftKey: true, nativeEvent: { keyCode: 13 } })).toBe(false); expect(isSendKey({ key: 'a', nativeEvent: { keyCode: 65 } })).toBe(false)
  })
  it('「只看等我」数的和点进去看到的一样：还没建任务的提问也算', () => {
    const t = (id: string, x: any = {}) => ({ id, state: '进行中', closed: false, openAsks: 0, ...x }); expect(needYouCount([], [{ task: 'L1' }])).toBe(1); expect(needYouCount([t('L1', { openAsks: 2 }), t('L2'), t('L3', { state: '受阻' })], [{ task: 'L1' }, { task: 'L1' }, { task: 'L9' }])).toBe(3)
  })
  it('全部停下：开了几个项目时写明只停这一个；选好没发的答案先留着，继续前列出来', () => {
    const base = { running: [], background: 0, queued: 0 }; expect(stopLines({ ...base, project: 'alpha', others: ['beta', 'gamma'], answers: 1 }).join('\n')).toContain('只停「alpha」这一个项目；「beta」、「gamma」照常跑。'); expect(stopLines({ ...base, others: [], answers: 1 }).join('\n')).toMatch(/还没发出的 1 个答案先留着/)
    expect(stopLines({ ...base, project: 'alpha', others: [] }).join('\n')).not.toMatch(/只停|答案/); expect(continueLines({ interrupted: [], waiting: [], answers: [{ code: 'Q1224-1', answer: '甲' }] })).toEqual(['发出你选好的答案：Q1224-1「甲」。'])
  })
})
