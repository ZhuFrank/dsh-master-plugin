/**
 * G28：用户在看板上答「等你定」。选了先存着，过 undoMs（默认 10 秒）才发；这段时间可以撤回改选。
 * 原则：用户已经选了的不能悄悄丢，也不能悄悄换。
 * - 存在库里（asks.pending / pending_due），关网页、重启 DSH 都还在；到点由插件心跳发。
 * - 已经选了、还没发出时：总管撤回、重新问、替用户结案都不行；另一台设备选了别的也不行（先撤回）。
 * - 项目「全部停下」时不发，继续以后再发；这期间照样能撤回。
 * - 发出 = 结案 + 投递在同一个事务里。发出以后记着（asks.sent），直到消息真的进了对方的会话记录才算完：
 *   宿主关闭时会清掉没处理的消息 ⇒ 重开后没进记录的补发。
 */
import type { Store, AskRow } from './store.ts'
import { bjtIso, type Clock } from './time.ts'

export class AnswerError extends Error { constructor(readonly code: 'not_found' | 'closed' | 'taken' | 'sent', message: string) { super(message) } }

/** 发给成员走投递（消息编号固定）；发给总管以用户身份发话（请求号固定，宿主按它去重，重发不会来两遍）。 */
export interface Sent { to: string; via: 'delivery' | 'prompt'; ref: string; accepted: boolean; text?: string; tries?: number
  /** G29：连着没送到几次、下次什么时候再试、为什么（看板写「还没送到」）。 */
  fails?: number; retryAt?: number; why?: string }
/** 发给总管没成：2、4、8……秒后再试，最多隔 5 分钟。 */
export const retryDelay = (fails: number): number => Math.min(2000 * 2 ** Math.max(0, fails - 1), 300_000)
/** 会话在 DSH 里真的没了（删掉了），不是一时打不开。 */
export const sessionGone = (e: unknown): boolean => (e as any)?.name === 'SessionPersistenceNotFoundError' || /session\/not-found/.test(String((e as any)?.message ?? e))
export interface AnswerDeps {
  /** 这件任务该谁收答案（负责的在岗成员；没有就是总管）。 */
  target: (task: string) => string
  master: () => string
  /** 给成员投一条（事务里调，抛错就整个回滚、下次再发）；返回投递键。 */
  toMember: (ask: AskRow, answer: string, member: string) => string
  /** 以用户身份给总管发一条；同一个请求号重复发只算一次。 */
  toMaster: (requestId: string, text: string) => Promise<void>
  /** 成员的名字（会话没了、改交给总管时写明原来给谁）。 */
  nameOf: (session: string) => string
  /** 发给总管的也在时间线上留一条。 */
  record: (requestId: string, ask: AskRow, answer: string) => void
}
export const label = (a: Pick<AskRow, 'code' | 'id'>): string => a.code ?? `#${a.id}`

export class Answers {
  private readonly pushing = new Set<number>()
  /** 重开后对方会话一时打不开、还没核过的。 */
  readonly unchecked = new Set<number>()
  constructor(private readonly store: Store, private readonly clock: Clock, private readonly d: AnswerDeps, readonly undoMs: number) {}

  /** 用户选了 / 写了。undoMs = 0 ⇒ 马上发。 */
  async choose(id: number, answer: string): Promise<Record<string, unknown>> {
    const ask = this.store.getAsk(id)
    if (!ask) throw new AnswerError('not_found', `没有 #${id}`)
    if (ask.state !== 'open') throw new AnswerError('closed', ask.closed_by === 'withdrawn' ? `${label(ask)} 总管已经撤回了` : ask.closed_by === 'replaced' ? `${label(ask)} 已经换成 ${ask.replaced_by ?? '新的一条'} 了，去那条上选` : `${label(ask)} 已经回答过了`)
    if (ask.pending !== null) {
      if (ask.pending === answer) return this.pendingView(ask) // 连点、两台设备选了同一个：算一次，时间不重来
      throw new AnswerError('taken', `${label(ask)} 已经选了「${ask.pending}」，还没发出；要改先点撤回`)
    }
    this.store.setPending(id, answer, this.clock() + this.undoMs)
    this.store.addEvent({ at: bjtIso(this.clock()), task: ask.task, type: 'ask/chosen', data: { id, answer } })
    if (this.undoMs <= 0) return this.send(this.store.getAsk(id)!)
    return this.pendingView(this.store.getAsk(id)!)
  }
  private pendingView(a: AskRow) { return { ok: true, pending: a.pending, inMs: Math.max(0, (a.pending_due ?? 0) - this.clock()) } }

  undo(id: number): Record<string, unknown> {
    const ask = this.store.getAsk(id)
    if (!ask) throw new AnswerError('not_found', `没有 #${id}`)
    if (ask.state !== 'open') throw new AnswerError('sent', `${label(ask)} 已经发出去了，撤不回来；想改就在对话里跟它说`)
    if (ask.pending === null) return { ok: true, undone: false }
    this.store.setPending(id, null, null)
    this.store.addEvent({ at: bjtIso(this.clock()), task: ask.task, type: 'ask/undone', data: { id, answer: ask.pending } })
    return { ok: true, undone: true, answer: ask.pending }
  }

  /** 心跳：到点的发出去；发给总管、上次没成的接着发。停着的时候调用方不调它。 */
  async tick(): Promise<number> {
    let n = 0; const errors: unknown[] = []
    // 一条发不出去不拦着后面的；都试完再报
    const each = async (go: () => Promise<unknown>) => { try { await go(); n++ } catch (e) { errors.push(e) } }
    for (const a of this.store.openAsks()) if (a.pending !== null && (a.pending_due ?? 0) <= this.clock()) await each(() => this.send(a))
    for (const { ask, sent } of this.unconfirmed()) {
      // 投递连败到头（会话没了、一直打不开）⇒ 改交给总管，不能停在那里没人知道
      const dl = sent.via === 'delivery' ? this.store.getDelivery(sent.ref) : undefined
      const now = dl?.state === 'error' ? this.reroute(ask, sent, dl.last_error ?? '一直没送到') : sent
      if (now.via === 'prompt' && !now.accepted && (now.retryAt ?? 0) <= this.clock()) await each(() => this.pushMaster(ask, now))
    }
    if (errors.length) throw errors[0]
    return n
  }

  private async send(ask: AskRow): Promise<Record<string, unknown>> {
    const answer = ask.pending!; const at = bjtIso(this.clock()); const to = this.d.target(ask.task); const member = to !== this.d.master()
    const sent = this.store.tx((): Sent | undefined => {
      const now = this.store.getAsk(ask.id)
      if (!now || now.state !== 'open' || now.pending !== answer || now.pending_due !== ask.pending_due) return undefined // 刚好撤回了（撤回又改选的重新数 10 秒），或者另一路已经发了
      this.store.closeAsk(ask.id, { answer, by: 'user', at })
      this.store.addEvent({ at, task: ask.task, type: 'ask/answered', data: { id: ask.id, answer, to } })
      const s: Sent = member ? { to, via: 'delivery', ref: this.d.toMember(ask, answer, to), accepted: true }
        : { to, via: 'prompt', ref: `panel-answer:${label(ask)}:${ask.pending_due}`, accepted: false, text: this.masterText(ask, answer) }
      if (!member) this.d.record(s.ref, ask, answer)
      this.store.setSent(ask.id, JSON.stringify(s))
      return s
    })
    if (!sent) return { ok: true, sent: false }
    if (sent.via === 'delivery') return { ok: true, to }
    await this.pushMaster(ask, sent)
    return { ok: true, requestId: sent.ref, to }
  }
  private masterText(ask: AskRow, answer: string): string { return `【来自看板｜回答等你定 ${label(ask)}（@${ask.task}）】\n问题：${ask.question}\n回答：${answer}` }
  /** 成员收不到了 ⇒ 答案改交给总管，写明原来给谁、为什么。 */
  private reroute(ask: AskRow, sent: Sent, why: string): Sent {
    const answer = this.store.getAsk(ask.id)?.answer ?? ''; const who = this.d.nameOf(sent.to)
    const s: Sent = { to: this.d.master(), via: 'prompt', ref: `panel-answer:${label(ask)}:moved`, accepted: false,
      text: `${this.masterText(ask, answer)}\n（这个答案原来直接给了 ${who}，但没送到：${why}。请你转达，或者另派人接着做。）` }
    this.store.tx(() => {
      this.store.setSent(ask.id, JSON.stringify(s))
      this.store.addEvent({ at: bjtIso(this.clock()), task: ask.task, type: 'ask/rerouted', data: { id: ask.id, from: sent.to, to: s.to, why } })
      this.d.record(s.ref, ask, answer)
    })
    return s
  }
  private async pushMaster(ask: AskRow, sent: Sent): Promise<void> {
    if (this.pushing.has(ask.id)) return // 上一次还没返回（心跳每 2 秒一次）
    this.pushing.add(ask.id)
    const save = (x: Partial<Sent>) => { const now = this.sentOf(ask.id); if (now && now.ref === sent.ref) this.store.setSent(ask.id, JSON.stringify({ ...now, ...x })) }
    try { await this.d.toMaster(sent.ref, sent.text ?? '') } catch (e) {
      const fails = (sent.fails ?? 0) + 1
      save({ fails, retryAt: this.clock() + retryDelay(fails), why: String((e as any)?.message ?? e).slice(0, 200) }); throw e
    } finally { this.pushing.delete(ask.id) }
    save({ accepted: true, fails: 0, retryAt: 0, why: '' })
  }

  private sentOf(id: number): Sent | undefined { const v = this.store.getAsk(id)?.sent; try { return v ? JSON.parse(v) as Sent : undefined } catch { return undefined } }
  unconfirmed(): Array<{ ask: AskRow; sent: Sent }> { return this.store.sentAsks().map(ask => ({ ask, sent: this.sentOf(ask.id)! })).filter(x => x.sent) }
  /** 看板写「还没送到」的：试过、没成的。发出去了、对方忙着还没读的不算。 */
  undelivered(): Array<{ id: number; code: string; task: string; answer: string; to: string; why: string; inMs: number }> {
    return this.unconfirmed().flatMap(({ ask, sent }) => {
      const dl = sent.via === 'delivery' ? this.store.getDelivery(sent.ref) : undefined
      const why = this.unchecked.has(ask.id) ? sent.why || '对方会话一时打不开' : sent.fails ? sent.why || '发不出去' : dl && dl.state !== 'delivered' && dl.attempts > 0 ? dl.last_error || '发不出去' : ''
      return why ? [{ id: ask.id, code: label(ask), task: ask.task, answer: ask.answer ?? '', to: sent.to, why, inMs: Math.max(0, (sent.retryAt ?? dl?.next_at_ms ?? 0) - this.clock()) }] : []
    })
  }
  /** 消息进了对方的会话记录：这条答案才算送到。 */
  recorded(session: string, m: { id?: unknown; rpcId?: unknown }): void {
    for (const { ask, sent } of this.unconfirmed()) if (sent.to === session && (sent.via === 'delivery' ? `dsh-master:${sent.ref}` === m.id : sent.ref === m.rpcId)) this.store.setSent(ask.id, null)
  }
  /**
   * DSH 重开：发出去了、但没进对方会话记录、也不在它收件箱里的 ⇒ 关闭时被清掉了，补发。
   * 发给总管的要换一个请求号：宿主认得旧的那个「已经收过」，用旧号会被当成重复、什么都不发生。
   */
  async recover(seen: (session: string) => Promise<{ ids: Set<string>; rpc: Set<string> }>, only?: ReadonlySet<number>): Promise<{ resent: number; errors: unknown[] }> {
    let resent = 0; const errors: unknown[] = []
    for (const { ask, sent } of this.unconfirmed()) {
      if (only && !only.has(ask.id)) continue
      // 一条出错不拦后面的：会话没了 ⇒ 改交给总管；一时打不开 ⇒ 记下，过会儿再核
      let s: { ids: Set<string>; rpc: Set<string> }
      try { s = await seen(sent.to) } catch (e) {
        if (sent.via === 'delivery' && sessionGone(e)) { this.unchecked.delete(ask.id); this.reroute(ask, sent, '它的会话已经不在了'); resent++; continue }
        this.unchecked.add(ask.id); this.store.setSent(ask.id, JSON.stringify({ ...sent, why: String((e as any)?.message ?? e).slice(0, 200) })); errors.push(e); continue
      }
      this.unchecked.delete(ask.id)
      if (sent.via === 'delivery' ? s.ids.has(`dsh-master:${sent.ref}`) : s.rpc.has(sent.ref)) { this.store.setSent(ask.id, null); continue }
      if (sent.via === 'delivery') { const dl = this.store.getDelivery(sent.ref); if (dl && dl.state === 'delivered') { this.store.markDelivery(sent.ref, { state: 'pending', attempts: 0, next_at_ms: this.clock(), last_error: null }, bjtIso(this.clock())); resent++ } }
      // 没记成「已收下」的也换号：可能宿主收下了、我们还没记账就关了
      else { const tries = (sent.tries ?? 1) + 1; this.store.setSent(ask.id, JSON.stringify({ to: sent.to, via: sent.via, text: sent.text, ref: `${sent.ref.replace(/:r\d+$/, '')}:r${tries}`, tries, accepted: false })); resent++ }
    }
    return { resent, errors }
  }
}
