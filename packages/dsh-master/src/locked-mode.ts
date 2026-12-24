/**
 * G21（issue #1）：状态目录被占着时的降级模式。以前取锁失败 apply() 直接抛错，插件整个不激活：
 * 工具没了（模型看到 unknown tool）、看板接口 404、原因只在宿主日志里一行。现在：
 *   - 日志按错误级别写清楚原因；
 *   - 看板接口照常注册，一律回 503 + 原因（看板显示横幅和「接管」按钮）；
 *   - 总管会话照样挂上 master_* 工具，调用时回同一段说明（而不是 unknown tool）；
 *   - 「接管」：用户在看板上二次确认后删锁（只删当时看到的那一把），再让宿主重新加载插件。
 */
import { forceUnlock, type LockedInfo } from './lock.ts'
import { checkPost, readLimited, drain, PANEL_LIMITS } from './panel-api.ts'

/** 和 index.ts 里注册的 GET 接口一一对应（g21-lock.test 核对）。 */
export const PANEL_GET_ROUTES = ['state', 'attention', 'thread', 'sessions', 'models', 'projects', 'whoami', 'refs', 'candidates', 'turn', 'turns', 'usage', 'dream', 'stop-preview', 'continue-preview'].map(p => `/api/dsh-master/${p}`)

/** 总管会话在正常模式下有的工具（g21-lock.test 和 Core.toolsFor 核对）；降级模式下挂同名的桩。 */
export const MASTER_TOOL_NAMES = [
  'master_spawn', 'master_models', 'master_set_model', 'master_dispatch', 'master_send', 'master_sessions', 'master_close', 'master_review',
  'master_patrol', 'master_tag', 'master_pause', 'master_doctor', 'master_link', 'master_ask_user', 'master_ask_withdraw', 'master_ask_close', 'master_remind', 'master_reminders', 'master_remind_cancel',
]

export interface LockedModeDeps {
  /** 会话是不是总管：项目总管预设，或者旧单元的总管 ID。 */
  isMaster: (agent: any) => boolean
  log: (msg: string) => void
}

export function applyLocked(ctx: any, locked: LockedInfo, deps: LockedModeDeps): void {
  const view = { code: 'state-locked', error: locked.message, lockFile: locked.lockFile, owner: locked.owner, ownerStartedAt: locked.ownerStartedAt ?? null, reason: locked.reason }
  deps.log(locked.message)
  const reply = (code: number, v: unknown) => new Response(JSON.stringify(v), { status: code, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })

  for (const p of PANEL_GET_ROUTES) {
    ctx.effect(() => ctx.connection.fetch.register({ path: p, methods: ['GET'], requestBody: 'buffered', fetch: async () => reply(503, view) }))
  }
  ctx.effect(() => ctx.connection.fetch.register({ path: '/api/dsh-master/action', methods: ['POST'], requestBody: 'buffered', fetch: async (req: Request) => {
    const bad = checkPost(req); if (bad) { await drain(req, PANEL_LIMITS.actionBytes); return reply(403, { error: bad, code: 'forbidden' }) }
    const raw = await readLimited(req, PANEL_LIMITS.actionBytes); if (raw === 'too_large') return reply(413, { error: '请求体太大', code: 'too_large' })
    let body: any; try { body = JSON.parse(raw.toString('utf8')) } catch { return reply(400, { error: '不是合法 JSON', code: 'bad_json' }) }
    if (body?.action !== 'takeover') return reply(503, view)
    if (body.confirm !== true) return reply(400, { error: '接管要二次确认', code: 'bad_action' })
    // 只删当时看到的那一把：看板展示后锁又换了（别的 DSH 刚起来）就不删
    if (!forceUnlock(locked.lockFile, locked.owner)) return reply(409, { error: '锁已经变了（可能刚有别的 DSH 启动），刷新看板再看', code: 'lock-changed' })
    deps.log(`用户在看板上确认接管：已删除状态目录锁 ${locked.lockFile}（原持锁进程 ${locked.owner?.pid ?? '未知'}）`)
    // 让宿主按当前配置重新加载本插件；回完这次请求再做（重载会把这条路由一起卸掉）
    const fiber = ctx.fiber
    const canRestart = typeof fiber?.restart === 'function'
    if (canRestart) setTimeout(() => { Promise.resolve().then(() => fiber.restart()).catch((e: unknown) => deps.log(`重新加载 dsh-master 失败：${String(e)}；请在插件页停用再启用，或重启 DSH`)) }, 200)
    return reply(200, { ok: true, restarting: canRestart, message: canRestart ? '已接管，dsh-master 正在重新加载，几秒后刷新看板。' : '已删除锁。请在插件页停用再启用 dsh-master，或重启 DSH。' })
  } }))

  // 总管会话照样挂上 master_* 工具：调用时把原因告诉模型和用户，而不是 unknown tool
  const decorated = new Map<object, Array<() => void>>()
  const stub = (name: string) => ({
    name, description: `dsh-master 没有启动（状态目录被占着）。调用会返回原因和处理办法。`,
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a: unknown, v: unknown) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async () => { throw new Error(locked.message) },
  })
  const decorate = (agent: any) => {
    if (!agent || decorated.has(agent) || !deps.isMaster(agent)) return
    const ds: Array<() => void> = []
    decorated.set(agent, ds)
    for (const n of MASTER_TOOL_NAMES) { try { ds.push(agent.ctx.tools.register(stub(n))) } catch { /* 同名工具已在（旧实例没摘）就算了 */ } }
  }
  const undecorate = (agent: object) => { for (const d of decorated.get(agent) ?? []) { try { d() } catch {} } decorated.delete(agent) }
  for (const a of ctx.agents?.list?.() ?? []) { try { decorate(a) } catch {} }
  ctx.on('agent/created', ({ agent }: any) => { try { decorate(agent) } catch {} return undefined })
  ctx.on('agent/disposed', ({ agent }: any) => undecorate(agent))
  ctx.effect(() => () => { for (const a of [...decorated.keys()]) undecorate(a) })
}
