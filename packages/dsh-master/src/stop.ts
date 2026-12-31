/**
 * G27：一键停掉全部（总管 + 所有成员 + 它们开的子代理）。和 G8 的「暂停总管」是两回事：
 * 暂停只是不再自动叫醒总管；停下是**一次模型都不调**，直到用户点「继续」。
 *
 * 状态记在项目自己的库（master.db 的 meta stopped，JSON），所以关掉 DSH 再打开、换插件版本都还是停着。
 * 三道闸，先写状态再动手：
 * 1. 步骤开始前（agent/pre-step）拒绝。宿主拒绝时会把这一步取走的消息直接丢掉 ⇒ 先原样放回收件箱。
 *    宿主正常关闭时还会清空每个会话的收件箱 ⇒ 停着的时候同时在库里留一份（held 表），重开后补回去。
 * 2. 模型调用前（llm/stream）短路。起标题、压缩、已经过了第 1 道的那一步都从这里走。
 * 3. 正在跑的那一轮用宿主的 agent.cancel 中断（留着收件箱）。
 */
import type { Store } from './store.ts'
import { pausedInfo } from './pause.ts'
import { messageIdOf } from './delivery.ts'

export interface StopInfo { at: string; interrupted: string[]; failed?: Array<{ id: string; why: string }> }
const KEY = 'stopped'

export function stoppedInfo(store: Pick<Store, 'getMeta'>): StopInfo | undefined {
  const v = store.getMeta(KEY)
  if (!v) return undefined
  // 坏了的标记也算停着：宁可多停，不能因为读不懂就偷偷开始花钱
  try { const o = JSON.parse(v); if (o && typeof o.at === 'string') return { ...o, interrupted: Array.isArray(o.interrupted) ? o.interrupted : [] } } catch { /* 下面兜底 */ }
  return { at: '', interrupted: [] }
}
export function setStopped(store: Pick<Store, 'setMeta'>, info: StopInfo | undefined): void { store.setMeta(KEY, info ? JSON.stringify(info) : '') }

/** 插件要不要自己安静：暂停总管（G8）或全部停下（G27）时，巡检、提醒、定时保底都不发。 */
export const isQuiet = (store: Pick<Store, 'getMeta'>): boolean => !!stoppedInfo(store) || !!pausedInfo(store)

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 装两道闸。stopped(agent)：这个会话（或它所属的成员）的项目是不是停着；drop：不用放回的消息。
 * 挂在最外层（prepend）：停着的时候别的监听（推前情、归属……）都不用跑。
 */
export function installStopGate(ctx: any, d: { stopped: (agent: any) => boolean; drop: (m: any) => boolean; midTurn?: (m: any) => boolean; ownTurn?: (agent: any, m: any) => boolean; warn: (s: string) => void; remember: (agent: any) => void; forget: (agent: any, id: string) => void; forgetMs?: number }): { reclaim: (agent: any) => number } {
  const own = (a: any) => (m: any): boolean => d.ownTurn?.(a, m) ?? false
  const claims = new Map<string, any[]>() // 每个会话：从收件箱取走、那一步还没开始的消息（见下面 claimed）
  ctx.on('agent/pre-step', async (p: any, next: () => Promise<any>) => {
    if (!d.stopped(p?.agent)) return next()
    try { putBack(p.agent, p.messages ?? [], Number(p.step), d.drop, d.midTurn, own(p.agent)) } catch (e) { d.warn(`停着时放回消息失败：${String(e)}`) }
    try { d.remember(p.agent) } catch (e) { d.warn(`停着时留底失败：${String(e)}`) }
    return { kind: 'reject' }
  }, { prepend: true })
  ctx.on('llm/stream', (options: any, next: () => any) => {
    const agent = options?.sessionId ? ctx.agents.get(options.sessionId) : undefined
    return agent && d.stopped(agent) ? stoppedStream() : next()
  }, { prepend: true })
  // 停着时新进来的（包括不叫醒的通知、排在后面没被取到的）也留底
  ctx.on('agent/inbox/inserted', (p: any) => {
    const l = p?.agent && claims.get(String(p.agent.id)); if (l) claims.set(String(p.agent.id), l.filter((m: any) => m.id !== p.message?.id)) // 取走的又有人放回去了
    try { if (d.stopped(p?.agent)) d.remember(p.agent) } catch (e) { d.warn(`停着时留底失败：${String(e)}`) }
  })
  // 用户在界面上撤掉了排着的消息 ⇒ 留底也删。宿主关闭时清空收件箱走的是同一个事件 ⇒ 等一下，会话还在才算用户撤的
  ctx.on('agent/inbox/discarded', (p: any) => {
    const a = p?.agent, id = p?.message?.id
    if (!a || !id) return
    const t = setTimeout(() => { try { if (ctx.agents.get(a.id) === a && d.stopped(a) && !inInbox(a, id)) d.forget(a, String(id)) } catch { /* 插件正在卸载 */ } }, d.forgetMs ?? 1500)
    t.unref?.()
  })
  // 从收件箱取走、那一步还没开始就被中断的消息：0.3.0 宿主自己放回去，0.2.x 不放（消息就没了）⇒ 自己记着，中断完放回
  ctx.on('agent/inbox/claimed', (p: any) => { if (p?.agent && p.message) { const id = String(p.agent.id); claims.set(id, [...(claims.get(id) ?? []), p.message]) } })
  ctx.on('session/event', (session: any, e: any) => {
    if (e?.type !== 'step/start' && e?.type !== 'turn/end') return
    const id = String(session?.id)
    // 步骤开始了 = 消息进了记录；一轮正常结束、被拒绝、或用户自己点的中断 = 不归这里管
    if (e.type === 'turn/end' && e.data?.reason?.kind === 'aborted' && d.stopped(ctx.agents.get(id))) return
    claims.delete(id)
  })
  return { reclaim: (agent: any) => {
    const left = (claims.get(String(agent.id)) ?? []).filter((m: any) => !inInbox(agent, m.id)); claims.delete(String(agent.id))
    const n = putBack(agent, left, 1, d.drop, d.midTurn, own(agent)); if (n) d.remember(agent)
    return n
  } }
}
/** 会话属于谁：自己在花名册里就是它；是子代理就顺着父会话往上找（用户自己分叉出来的会话不算）。 */
export function rosterOwner(agent: any, inRoster: (id: string) => boolean, agentOf: (id: string) => any): string | undefined {
  let a = agent
  for (let i = 0; a && i < 16; i++) {
    if (inRoster(String(a.id))) return String(a.id)
    const h = a.session?.header
    if (!h || !(h.origin === 'subagent' || Number(h.delegationDepth) > 0) || !h.parentSession) return undefined
    if (inRoster(String(h.parentSession))) return String(h.parentSession)
    a = agentOf(String(h.parentSession))
  }
  return undefined
}

/**
 * 把被拒的这一步取走的消息放回收件箱。宿主的取法：全部 next-step，再加最多一条 next-turn（排在最后）。
 * 倒着往前插，顺序不变；drop 说不要的（插件自己的定时保底）不放回。
 * midTurn：插件用插话投的（G32-1），排在最后也仍回 next-step，不然继续时会多开一轮。
 * ownTurn：本来就单独开一轮的通知（后台命令跑完，宿主标成 notice 但排在 next-turn，G37）⇒ 回 next-turn，不然继续时不叫醒、预告也不列。
 */
export function putBack(agent: any, messages: any[], step: number, drop: (m: any) => boolean = () => false, midTurn: (m: any) => boolean = () => false, ownTurn: (m: any) => boolean = () => false): number {
  let n = 0
  messages.forEach((_x, k) => {
    const i = messages.length - 1 - k; const m = messages[i]
    if (drop(m)) return
    agent.inbox.prepend(step === 1 && i === messages.length - 1 && (m?.source?.form !== 'notice' || ownTurn(m)) && !midTurn(m) ? 'next-turn' : 'next-step', m); n++
  })
  return n
}

const inInbox = (agent: any, id: string): boolean => [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])].some((m: any) => m?.id === id)
/** 收件箱现在的样子，留底用。 */
export const inboxRows = (agent: any): Array<{ target: 'next-turn' | 'next-step'; message: any }> => [
  ...(agent.inbox?.nextStep ?? []).map((message: any) => ({ target: 'next-step' as const, message })), ...(agent.inbox?.nextTurn ?? []).map((message: any) => ({ target: 'next-turn' as const, message }))]
/** 继续时这条会不会叫醒模型。单独成轮的一律会（后台命令跑完、子代理被停，宿主也标成通知，但排在 next-turn）；随带的通知不会。 */
export const wakes = (r: { target: string; message: any }): boolean => r.target === 'next-turn' || r.message?.source?.form !== 'notice'
/** 把留底里有、收件箱里没有的补回去（DSH 重开之后）。缺的都是关闭之前的 ⇒ 排在现有的前面，彼此顺序不变。不叫醒。 */
export function restore(agent: any, rows: Array<{ id: string; target: 'next-turn' | 'next-step'; message: any }>): number {
  const missing = rows.filter(r => !inInbox(agent, r.id))
  for (const r of [...missing].reverse()) agent.inbox.prepend(r.target, r.message)
  return missing.length
}

/** 留底里属于插件投递、投递表却还记着「没投」的（刚投给宿主就关了）⇒ 记成送到，别再投一遍。返回记了几条。 */
export function settleHeld(store: Pick<Store, 'held' | 'deliveriesByState' | 'markDelivery' | 'addEvent'>, session: string, at: string): number {
  const ids = new Set(store.held(session).map(r => r.id)); let n = 0
  for (const d of store.deliveriesByState('pending')) {
    if (d.to_id !== session || !ids.has(messageIdOf(d.key))) continue
    store.markDelivery(d.key, { state: 'delivered', attempts: d.attempts, next_at_ms: d.next_at_ms, last_error: null }, at)
    store.addEvent({ at, session, type: 'message/delivered', data: { key: d.key, attempts: d.attempts, already: true } }); n++
  }
  return n
}

/** 不调模型，直接给宿主一个「被中断」的结束。 */
export async function* stoppedStream(): AsyncGenerator<any> {
  yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'dsh-master：这个项目已全部停下，点「继续」之前不调模型', code: 'ABORTED' } } }
}

/** 中断一批正在跑的会话，等它们静下来；到点还没停的、调用就抛错的，都写清楚。 */
export async function cancelAll(agents: any[], waitMs = 8000): Promise<Array<{ id: string; stopped: boolean; why?: string }>> {
  return Promise.all(agents.map(async a => {
    const id = String(a.id)
    try { a.cancel({ kind: 'user' }, { keepInbox: true }) } catch (e) { return { id, stopped: false, why: `宿主没能中断：${String((e as Error)?.message ?? e).slice(0, 200)}` } }
    let timer: any
    const idle = await Promise.race([Promise.resolve(a.whenIdle()).then(() => true, () => a.status !== 'running'), new Promise<boolean>(r => { timer = setTimeout(() => r(false), waitMs) })])
    clearTimeout(timer)
    return idle ? { id, stopped: true } : { id, stopped: false, why: `${Math.round(waitMs / 1000)} 秒还没停下来（多半是手上的命令没结束）` }
  }))
}

/** 继续时叫醒一个会话：收件箱里有东西才动，按原来的顺序重新发一遍（宿主没有「只叫醒、不带消息」的接口）。 */
export function wake(agent: any): number {
  const turns = [...(agent.inbox?.nextTurn ?? [])], steps = [...(agent.inbox?.nextStep ?? [])]
  if (turns.length) { agent.inbox.splice('next-turn', 0, turns.length, []); for (const m of turns) agent.followup(m); return turns.length + steps.length }
  // 只有随带消息：通知类本来就不该单独叫醒模型，留着等下一轮
  const loud = steps.filter(m => m?.source?.form !== 'notice')
  if (!loud.length) return 0
  agent.inbox.splice('next-step', 0, steps.length, []); for (const m of steps) { if (m?.source?.form === 'notice') agent.inject(m); else agent.steer(m) }
  return steps.length
}

/**
 * 还在前台跑的命令行工具调用。宿主把前台命令也登记成「后台任务」、列表里分不出来，而前台的会随中断一起停
 * ⇒ 数「停不掉的后台命令」时要减掉它们。看会话记录：tool/call 之后还没有 tool/result 的就是前台（转到后台时会先回一个结果）。
 */
export class ForegroundCalls {
  private readonly open = new Map<string, Set<string>>()
  onEvent(session: string, e: any): void {
    const d = e?.data ?? {}
    if (e?.type === 'tool/call' && /^(bash|pwsh)$/.test(String(d.name)) && d.callId) { const s = this.open.get(session) ?? new Set<string>(); s.add(String(d.callId)); this.open.set(session, s) }
    else if (e?.type === 'tool/result') this.open.get(session)?.delete(String(d.message?.toolCallId ?? d.callId))
    else if (e?.type === 'turn/end') this.open.delete(session)
  }
  /** running：宿主列出来的在跑任务数；waiting：还在等用户批准的调用（没真的开始，没有对应的任务）。 */
  background(session: string, running: number, waiting: ReadonlySet<string> = new Set()): number {
    return Math.max(0, running - [...(this.open.get(session) ?? [])].filter(id => !waiting.has(id)).length)
  }
}
