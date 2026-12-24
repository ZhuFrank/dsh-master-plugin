/**
 * DSH 一侧的实现：投递（照官方原型 delivery.ts）与会话操作。
 * 只用 ctx 上的服务，不 import 任何 @deepseek-ai 包（link 安装解析不到，spike G1 坑 1）。
 */
import { BeforeCallError, type ModelReply } from './dream.ts'
import fs from 'node:fs'
import type { DeliveryPort, DeliverInput } from './delivery.ts'
import { SOURCE_KIND } from './delivery.ts'
import type { SessionPort, LiveStatus, AllowedRoute, ModelChoice, AllowedModels, CatalogModel } from './core.ts'
import { routeKey } from './core.ts'
import type { PanelPort, ContentPart, TurnText } from './panel-service.ts'
import type { Role } from './store.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Ctx = any
type Agent = any

export const PRESET_IDS = { master: 'dsh-master-master', exec: 'dsh-master-exec' } as const

export interface PortOptions {
  sessionModel?: { provider: string; model: string } | undefined
  permissionPreset: string
  /** G20：插件配置里给总管挑的模型（优先于宿主「子智能体 → 模型选择」）。 */
  memberModels?: Array<{ provider: string; model: string; note?: string; price?: Price }> | undefined
  /** G23（issue #4）：模型单价（每百万 token）。memberModels 里的 price 优先。 */
  pricing?: PricingConfig | undefined
}

/** 宿主没有「只给这个会话选模型、不改默认」的接口（DSH 0.2.1 没有 agent.model）。 */
export class ModelUnsupportedError extends Error {}
const pickRoute = (v: any): AllowedRoute | undefined => v && typeof v.provider === 'string' && typeof v.model === 'string' ? { provider: v.provider, model: v.model } : undefined
const validRoutes = (list: unknown): AllowedRoute[] => (Array.isArray(list) ? list : [])
  .filter((r: any) => typeof r?.provider === 'string' && typeof r?.model === 'string' && r.provider !== '' && r.model !== '')

/** 设置里那个命名空间（宿主插件的 id）：子智能体模型选择。 */
const SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings'

import { pendingFromRecord, type PendingInRecord } from './waiting.ts'
import { addUsage, emptyUsage, validPrice, type Price, type PricingConfig, type Usage } from './cost.ts'
function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v) }
  return o
}

async function readEvents(ctx: Ctx, sessionId: string, each: (e: any) => void): Promise<void> {
  await readEventsFrom(ctx, sessionId, 0, each)
}

/** 从第 offset 条往后读，返回读完后的位置（G23 用量按增量累加，不每次从头读）。 */
async function readEventsFrom(ctx: Ctx, sessionId: string, start: number, each: (e: any) => void): Promise<number> {
  await ctx.sessionPersistence.flush()
  const handle = await ctx.sessionPersistence.open(sessionId, 'read')
  let offset = start
  try {
    for (;;) {
      const { events } = await handle.read(offset, 512)
      if (!events.length) break
      for (const e of events) each(e)
      offset += events.length
    }
  } finally {
    if (typeof handle[Symbol.asyncDispose] === 'function') await handle[Symbol.asyncDispose]()
    else await handle.close?.()
  }
  return offset
}

/** G24：DSH 0.3.0 上的模型目录（照宿主 buildModelCatalog：每个提供方列模型，列不出来的跳过，空的不算可路由）。 */
export async function llmCatalog(ctx: any): Promise<{ routableProviders: string[]; groups: { id: string; name?: string; models: { id: string; name?: string }[] }[] }> {
  const llm = ctx?.llm
  if (typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') throw new Error('宿主没有模型目录接口（sessionController.modelCatalog / llm.listModels 都没有）')
  const groups: { id: string; name?: string; models: { id: string; name?: string }[] }[] = []
  for (const p of llm.listProviders() ?? []) {
    try {
      const models = (await llm.listModels(p.id)) ?? []
      const g = { id: String(p.id), ...(typeof p.name === 'string' ? { name: p.name } : {}), models: models.filter((m: any) => typeof m?.id === 'string').map((m: any) => ({ id: m.id, ...(typeof m.name === 'string' ? { name: m.name } : {}) })) }
      if (g.models.length) groups.push(g)
    } catch { /* 宿主也是：单个提供方失败只记进 failures，不影响别的 */ }
  }
  return { routableProviders: groups.map(g => g.id), groups }
}

export class DshPorts implements DeliveryPort, SessionPort, PanelPort {
  /** 每个 Agent 会话里已经有的 dsh-master 消息 ID（实时事件 + 持久历史）。 */
  private readonly seen = new WeakMap<object, { ids: Set<string>; loaded?: Promise<void> }>()
  /** G23：每个会话已读到第几条、按模型累计的用量。同一会话同时只读一次（后来的等前一次）。 */
  private readonly usageCache = new Map<string, { offset: number; byModel: Map<string, Usage>; busy?: Promise<void> }>()
  constructor(private readonly ctx: Ctx, private readonly opts: PortOptions, private readonly faultFile?: string) {
    ctx.on('session/event', (session: any, event: any) => {
      if (event?.type !== 'user/message' || event.data?.source?.kind !== SOURCE_KIND) return
      this.seen.get(session)?.ids.add(event.data.id)
    })
  }

  private async history(agent: Agent): Promise<Set<string>> {
    let state = this.seen.get(agent.session)
    if (!state) { state = { ids: new Set() }; this.seen.set(agent.session, state) }
    const s = state
    s.loaded ??= readEvents(this.ctx, agent.id, e => {
      if (e.type === 'user/message' && e.data?.source?.kind === SOURCE_KIND) s.ids.add(e.data.id)
    }).catch(err => { s.loaded = undefined; throw err })
    await s.loaded
    return s.ids
  }

  private async resolve(id: string): Promise<Agent> {
    const r = await this.ctx.sessionController.resolveAgent(id)
    if ('error' in r) throw new Error(`resolveAgent(${id}): ${r.error?.code ?? JSON.stringify(r.error)}`)
    return r.agent
  }

  /** G28：这个会话收到过的用户消息：记录里的 + 收件箱里排着的（编号、看板发话的请求号）。 */
  async received(id: string): Promise<{ ids: Set<string>; rpc: Set<string> }> {
    const ids = new Set<string>(); const rpc = new Set<string>(); const add = (m: any) => { if (m?.id) ids.add(String(m.id)); if (m?.source?.rpcId) rpc.add(String(m.source.rpcId)) }
    await readEvents(this.ctx, id, e => { if (e.type === 'user/message') add(e.data) })
    const a = await this.agentOf(id); for (const m of [...(a?.inbox?.nextTurn ?? []), ...(a?.inbox?.nextStep ?? [])]) add(m)
    return { ids, rpc }
  }

  /** G27：会话记录里已经处理过的用户消息编号。 */
  async messageIds(id: string): Promise<Set<string>> {
    const out = new Set<string>(); await readEvents(this.ctx, id, e => { if (e.type === 'user/message' && e.data?.id) out.add(String(e.data.id)) }); return out
  }

  /** G27：拿到这个会话的宿主智能体（没载入就载入）；会话不在了 ⇒ undefined。 */
  async agentOf(id: string): Promise<Agent | undefined> {
    const r = await this.ctx.sessionController.resolveAgent(id)
    return 'error' in r ? undefined : r.agent
  }

  async deliver(input: DeliverInput): Promise<'delivered' | 'already'> {
    if (this.faultFile && fs.existsSync(this.faultFile)) throw new Error(`fault injection: ${this.faultFile} 存在`)
    const agent = await this.resolve(input.to)
    const ids = await this.history(agent)
    if (this.ctx.agents.get(input.to) !== agent) throw new Error('投递目标在等待期间被销毁')
    const pending = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])].some((m: any) => m.id === input.messageId)
    if (ids.has(input.messageId) || pending) return 'already'
    const source = input.mode === 'inject' ? { kind: SOURCE_KIND, form: 'notice', summary: input.summary.slice(0, 120) } : { kind: SOURCE_KIND, form: 'relay' }
    const message = deepFreeze(structuredClone({ id: input.messageId, role: 'user', content: [{ type: 'text', text: input.text }], source }))
    if (input.mode === 'inject') { agent.inject(message); ids.add(input.messageId) }
    else if (input.mode === 'steer') agent.steer(message)
    else agent.followup(message)
    await this.ctx.sessionPersistence.flush()
    return 'delivered'
  }

  async ensureSession(input: { id: string; cwd: string; title: string; role: Role; preset?: string | undefined; model?: AllowedRoute | undefined }): Promise<void> {
    let r = await this.ctx.sessionController.resolveAgent(input.id)
    if ('error' in r) {
      if (r.error?.code !== 'session/not-found') throw new Error(`resolveAgent(${input.id}): ${r.error?.code}`)
      const ws = await this.ctx.workspaceRegistry.create(input.cwd)
      await this.ctx.sessionController.create({ sessionId: input.id, workspaceId: ws.id, agentPreset: PRESET_IDS[input.role] })
      r = await this.ctx.sessionController.resolveAgent(input.id)
      if ('error' in r) throw new Error(`创建后仍找不到会话 ${input.id}: ${r.error?.code}`)
      await this.ctx.sessionController.rename({ sessionId: input.id, title: input.title })
      // 先设权限预设（下面选模型出错也不能让成员没了预设，G19-2 必改 2）
      this.ctx.permissionPresets?.set(r.agent.session, input.preset ?? this.opts.permissionPreset)
      // 插件配置的 sessionModel（旧配置，所有新会话一个模型）：0.2.2 起走 agent.model.select，不改用户的全局默认；
      // 0.2.1 没有 agent.model，只能照旧用 selectModel（会顺带改默认，README 已知问题写明）
      if (this.opts.sessionModel && !input.model) {
        if (typeof r.agent.model?.select === 'function') { r.agent.model.select({ ...this.opts.sessionModel }); await this.ctx.sessionPersistence?.flush?.() }
        else await this.ctx.sessionController.selectModel({ sessionId: input.id, ...this.opts.sessionModel })
      }
    } else this.ctx.permissionPresets?.set(r.agent.session, input.preset ?? this.opts.permissionPreset)
    // 成员的模型（总管挑的）：调用方（core）已经先核过宿主支持、路由在目录里。
    // 用 agent.model.select 而不是 sessionController.selectModel：后者还会把选择存成
    // 全局默认模型（agentDefaultModel.saveSelection），每派一个成员就会改掉用户的默认（G19-2 实测）。
    if (input.model) await this.selectOn(r.agent, input.model)
  }

  private async selectOn(agent: Agent, route: AllowedRoute): Promise<void> {
    if (typeof agent?.model?.select !== 'function') throw new ModelUnsupportedError('这个 DSH 版本不支持只给一个会话选模型（没有 agent.model，DSH 0.2.1）。请升级到 DSH 0.2.2 或更新的版本')
    agent.model.select({ provider: route.provider, model: route.model })
    await this.ctx.sessionPersistence?.flush?.()
  }

  /** 宿主能不能只给一个会话选模型、不改全局默认（0.2.2 起有 agent.model）。拿 probe 这个会话的 Agent 看。 */
  async modelSupported(probeSessionId: string): Promise<boolean> {
    try {
      const r = await this.ctx.sessionController.resolveAgent(probeSessionId)
      return !('error' in r) && typeof r.agent?.model?.select === 'function'
    } catch { return false }
  }

  /** 宿主目录里现在能用的模型（只放有值的字段）。目录拿不到 ⇒ 抛错，调用方报清楚。 */
  async catalogModels(): Promise<CatalogModel[]> {
    // G24：DSH 0.3.0 把模型目录挪到了 settings controller（remote.models.catalog），sessionController.modelCatalog 没了；
    // 那个目录是从 ctx.llm 现算的（dsh-api-settings-controller buildModelCatalog），宿主没有导出 ⇒ 0.3 上照它的算法自己算一份。
    const sc = this.ctx.sessionController
    const catalog = typeof sc?.modelCatalog === 'function' ? await sc.modelCatalog() : await llmCatalog(this.ctx)
    const routable = new Set<string>(Array.isArray(catalog?.routableProviders) ? catalog.routableProviders : (catalog?.groups ?? []).map((g: any) => g.id))
    const out: CatalogModel[] = []
    for (const g of catalog?.groups ?? []) {
      if (!routable.has(g.id)) continue
      for (const m of g.models ?? []) {
        if (typeof m?.id !== 'string') continue
        out.push({ provider: String(g.id), model: m.id, ...(typeof m.name === 'string' && m.name ? { name: m.name } : {}), ...(typeof g.name === 'string' && g.name ? { providerName: g.name } : {}) })
      }
    }
    return out
  }

  /** 选模型（总管 master_set_model / 看板）：只改这个会话，不改全局默认。返回换之前的模型。 */
  async selectModel(id: string, route: AllowedRoute): Promise<{ from?: AllowedRoute }> {
    const agent = await this.resolve(id)
    const from = this.modelOfAgent(agent)
    await this.selectOn(agent, route)
    return from ? { from } : {}
  }

  /** 会话现在实际用的模型（宿主 agent.model.current()）；会话没加载 / 宿主不支持 ⇒ undefined。 */
  currentModel(id: string): AllowedRoute | undefined {
    return this.modelOfAgent(this.ctx.agents.get(id))
  }

  private modelOfAgent(agent: Agent): AllowedRoute | undefined {
    try { return pickRoute(agent?.model?.current?.()) } catch { return undefined }
  }

  /**
   * 总管能给成员挑的模型（G20，Frank 定：两种来源都支持）：
   * 1. 插件配置 memberModels.allowed（写了就只用它）；
   * 2. 宿主插件页「内置插件配置 → 子智能体 → 模型选择」：先读服务 subagentModelSelection.current()，读不到再读 settings.describe()。
   * 都没有 ⇒ 空清单（总管不能挑）。每条带宿主目录里的显示名、能不能用；只放有值的字段（PR #2 栽在 undefined 上，宿主拒收）。
   */
  async allowedModels(): Promise<AllowedModels> {
    const cfg = validRoutes(this.opts.memberModels)
    const source: AllowedModels['source'] = cfg.length ? 'config' : 'host'
    const routes: Array<AllowedRoute & { note?: string }> = cfg.length ? (cfg as Array<AllowedRoute & { note?: string }>) : this.hostRoutes()
    if (!routes.length) return { source: 'none', models: [] }
    let catalog: CatalogModel[] | undefined
    try { catalog = await this.catalogModels() } catch { catalog = undefined }
    const models: ModelChoice[] = routes.map(r => {
      const hit = catalog?.find(c => c.provider === r.provider && c.model === r.model)
      return { provider: r.provider, model: r.model, ...(hit?.name ? { name: hit.name } : {}),
        ...(typeof r.note === 'string' && r.note ? { note: r.note } : {}), ...(catalog ? { available: Boolean(hit) } : {}) }
    })
    return { source, models }
  }

  /** 宿主「子智能体 → 模型选择」里勾的（开了才算）。 */
  private hostRoutes(): AllowedRoute[] {
    const fromValue = (v: any): AllowedRoute[] => v?.enabled ? validRoutes(v.allowedModels).map(r => ({ provider: r.provider, model: r.model })) : []
    try {
      const svc = this.ctx.get?.('subagentModelSelection')
      if (svc && typeof svc.current === 'function') return fromValue(svc.current())
    } catch { /* 服务读不到（或开了但一个都没勾时宿主报错）⇒ 退回读设置 */ }
    try {
      const rows = this.ctx.get?.('settings')?.describe?.() ?? []
      return fromValue(rows.find((r: any) => r?.ns === SUBAGENT_MODEL_SELECTION_NS)?.value)
    } catch { return [] }
  }

  status(id: string): LiveStatus {
    const a = this.ctx.agents.get(id)
    if (!a) return 'cold'
    return a.status === 'running' ? 'running' : 'idle'
  }

  async promptUser(sessionId: string, requestId: string, content: ContentPart[]): Promise<void> {
    await this.ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content }, AbortSignal.timeout(30_000))
  }

  /** 从会话记录里读出某一轮：用户原话 + 插件转来的消息 + 助手文字回复（只读，不另存副本）。 */
  /** G5-F ② 补扫用：读这个会话的记录，返回问了还没结果的审批 / 选择题。 */
  async pendingWaits(sessionId: string): Promise<PendingInRecord[]> {
    const evs: Array<{ type: string; time?: unknown; data?: any }> = []
    await readEvents(this.ctx, sessionId, e => { if (/^(approval\/|tool\/(call|result)$|turn\/end$)/.test(String(e?.type))) evs.push({ type: e.type, time: e.time, data: e.data }) })
    return pendingFromRecord(evs)
  }

  async turnText(sessionId: string, turn: number): Promise<TurnText | undefined> {
    let cur: TurnText | undefined; let done = false
    const textOf = (c: any[]) => (c ?? []).map((x: any) => x?.text ?? '').join('').trim()
    await readEvents(this.ctx, sessionId, e => {
      if (done) return
      if (e.type === 'turn/start') { if (cur) { done = true; return } if (Number(e.data?.turn) === turn) cur = { turn, seqStart: Number(e.seq), seqEnd: null, ended: false, parts: [] } ; return }
      if (!cur) return
      if (e.type === 'turn/end') { cur.seqEnd = Number(e.seq); cur.ended = true; done = true; return }
      if (e.type === 'user/message') {
        const k = e.data?.source?.kind; const t = textOf(e.data?.content)
        if (t && k === 'user') cur.parts.push({ role: 'user', text: t, seq: Number(e.seq) })
        else if (t && k === 'dsh-master' && e.data?.source?.form === 'relay') cur.parts.push({ role: 'relay', text: t, seq: Number(e.seq) })
      } else if (e.type === 'assistant/message') {
        const t = textOf(e.data?.message?.content); if (t) cur.parts.push({ role: 'assistant', text: t, seq: Number(e.seq) })
      }
    })
    return cur
  }

  /**
   * G23（issue #4）：这个会话按模型累计的用量（assistant/message 的 usage；模型取 message.source）。
   * 增量读：记住读到第几条，下次只读新的。会话不存在 / 读不了 ⇒ 返回已有的累计（可能是空）。
   */
  async usage(id: string): Promise<Map<string, Usage>> {
    let c = this.usageCache.get(id)
    if (!c) { c = { offset: 0, byModel: new Map() }; this.usageCache.set(id, c) }
    const cur = c
    while (cur.busy) await cur.busy
    cur.busy = (async () => {
      try {
        cur.offset = await readEventsFrom(this.ctx, id, cur.offset, e => {
          if (e?.type !== 'assistant/message' || !e.data?.usage) return
          const src = pickRoute(e.data?.message?.source)
          const key = src ? routeKey(src) : '?'
          let u = cur.byModel.get(key)
          if (!u) { u = emptyUsage(); cur.byModel.set(key, u) }
          addUsage(u, e.data.usage)
        })
      } catch { /* 会话还没落盘 / 读不了：用已有的 */ }
    })()
    try { await cur.busy } finally { cur.busy = undefined }
    return cur.byModel
  }

  /** G30：用户的默认模型（provider/model）。 */
  async defaultModelKey(): Promise<string | undefined> { const r = pickRoute(await this.ctx.get?.('agentDefaultModel')?.currentSelection?.()); return r ? routeKey(r) : undefined }
  /** G30：单独调一次模型——不给工具、不挂在任何会话上（宿主自己起标题也是这么调的，G25 三个版本实测）。 */
  async complete(key: string, system: string, text: string, maxTokens: number, signal: AbortSignal): Promise<ModelReply> {
    const i = key.indexOf('/'); let call: any
    // 模型名、提供方写错在这一步就抛错，还没连模型接口
    try { call = await this.ctx.llm.prepareCall({ provider: key.slice(0, i), model: key.slice(i + 1), maxTokens }, signal) } catch (e) { throw new BeforeCallError(`${key} 用不了：${String((e as any)?.message ?? e)}`) }
    const out: ModelReply = { text: '', finish: { kind: 'none', message: '模型没回完就断了' } }
    for await (const c of call.stream({ ...call.config, messages: [{ role: 'user', content: [{ type: 'text', text }] }], system, signal })) {
      if (c.type === 'text-delta') out.text += c.text
      else if (c.type === 'usage') out.usage = c.usage
      else if (c.type === 'finish') out.finish = { kind: String(c.reason?.kind), ...(c.reason?.failure ? { message: `${c.reason.failure.code ?? ''} ${c.reason.failure.message ?? ''}`.trim() } : {}) }
    }
    return out
  }

  /** G23：某个模型的单价（memberModels 里的 price 优先，其次 pricing.models）。没配 ⇒ undefined。 */
  priceOf(r: AllowedRoute): Price | undefined {
    const m = (this.opts.memberModels ?? []).find(x => x?.provider === r.provider && x?.model === r.model)
    return validPrice(m?.price) ?? validPrice(this.opts.pricing?.models?.[routeKey(r)])
  }

  currency(): string {
    const c = this.opts.pricing?.currency
    return typeof c === 'string' && c.trim() ? c.trim() : '¥'
  }

  async lastAssistantText(id: string): Promise<string | undefined> {
    let last: string | undefined
    try {
      await readEvents(this.ctx, id, e => {
        if (e.type !== 'assistant/message') return
        const t = (e.data?.message?.content ?? []).map((c: any) => c?.text ?? '').join('').trim()
        if (t) last = t
      })
    } catch { /* 读不到就算了 */ }
    return last
  }
}
