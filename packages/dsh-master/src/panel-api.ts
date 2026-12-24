/**
 * 看板（右侧栏）的服务端逻辑（纯函数，便于单测）：视图筛选、动作白名单与校验、POST 请求头检查。
 * G4c 起看板不再发消息：send / upload / new_task 及图片暂存已删除（对话一律回原生窗口）。
 * 路由只挂在 connection.fetch（/api，DSH owner 认证；手机经 pocket 也是 owner），不放进无鉴权的 webServer。
 */
import type { TaskRow } from './store.ts'
import { TERMINAL_TASK_STATES } from './core.ts'

export const PANEL_LIMITS = {
  actionBytes: 64 * 1024,        // 动作请求体 ≤64KB
  archiveAfterMs: 7 * 24 * 3600_000,
}


/**
 * G26 ②：Origin 和 Host 是不是同一个「主机 + 端口」。照宿主的 isSameAuthorityOrigin：用 Origin 的协议去解析 Host 再比，
 * 反向代理把默认端口写进 Host（https 的 :443、http 的 :80）时两边归一成一样；别的端口、别的主机照样不等。
 * Host 只认光秃秃的「主机[:端口]」：带 @ / ? # 的不交给 URL 解析去「修好」。
 */
function sameAuthority(origin: string, host: string | null): boolean {
  if (!host || /[\s/?#@\\]/.test(host)) return false
  try {
    const o = new URL(origin)
    if (o.protocol !== 'http:' && o.protocol !== 'https:') return false
    return new URL(`${o.protocol}//${host}`).host === o.host
  } catch { return false }
}

/**
 * POST 防跨站：带自定义头（简单请求带不上，跨站必须先预检，而宿主和插件都不回 CORS 头）、Content-Type 必须是 json；
 * 带了 Origin 的还必须同源。
 */
export function checkPost(req: Request): string | undefined {
  // 宿主转进来的 req.url 是 http://dsh.internal/…（不是浏览器看到的地址），所以拿 Host 头比；
  // 宿主的 /api 防线已经校验 Host 是本机 / 绑定地址 / trustedHosts、owner 认证，并且只在带了 Origin 时才比。
  // G15：官方桌面端（Electron）用 dsh-app://app 加载界面，转发 /api 前自己核过 origin，再删掉 origin / host / cookie 转给本机服务
  // ⇒ 请求到这里时根本没有 Origin。按 Fetch 规范，浏览器发 POST 一定带 Origin（最差是 "null"），所以「没带」只会是
  // 桌面端这种先自己核过再删掉的转发方，或非浏览器客户端（它们本来就能随手写一个同源 Origin，Origin 校验从来挡不住）。
  // 照宿主的口径放行，但自定义头和 json 两道照样要过。空字符串、"null" 不算没带。
  // 前提：整条链上没人回 CORS 头（宿主和本插件都不回，e2e g15-desktop-origin 钉住）。自建反向代理若删掉浏览器的 Origin
  // 又替你应答预检、回 CORS 头，这道防线就失效——那是代理的配置问题，见 README。
  const origin = req.headers.get('origin')
  if (origin !== null) {
    if (!sameAuthority(origin, req.headers.get('host'))) return 'origin 不是本服务'
  }
  if (req.headers.get('x-dsh-master') !== '1') return '缺少 x-dsh-master 请求头'
  const ct = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (ct !== 'application/json') return 'content-type 必须是 application/json'
  return undefined
}

/**
 * 读请求体；超过 limit 不再保存（不把超大请求读进内存）。
 * 超了之后继续读掉、丢弃，直到 drainLimit——宿主在请求体没读完时会直接断开连接，浏览器只看到「Failed to fetch」而拿不到 413；
 * 超过 drainLimit 才真的断开。
 */
export async function readLimited(req: Request, limit: number, drainLimit = limit * 3): Promise<Buffer | 'too_large'> {
  if (!req.body) return Buffer.alloc(0)
  const reader = req.body.getReader()
  const parts: Buffer[] = []; let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > drainLimit) { await reader.cancel().catch(() => {}); return 'too_large' }
    if (n <= limit) parts.push(Buffer.from(value))
  }
  return n > limit ? 'too_large' : Buffer.concat(parts)
}
/** 出错返回前把剩下的请求体读掉（最多 limit），理由同上。 */
export async function drain(req: Request, limit = 1024 * 1024): Promise<void> { await readLimited(req, 0, limit).catch(() => {}) }

// ---------------- 视图 ----------------
export type PanelView = 'active' | 'archived' | 'all' | 'hidden'
/** G14 ⑨：手动标记。hidden 只放「收起后没有新动静」的（新回报 / 新等你定会让它自动回来，由调用方算好）。 */
export interface ViewMarks { hidden: Set<string>; archived: Set<string>; restored: Set<string> }
export interface ViewMarkSnapshot { hide: string | null; archive: string | null; restore: string | null }
const ms = (iso: string) => Date.parse(iso) || 0
/** 「进行中 + 结束 7 天内」/「已归档」（结束超过 7 天）；可再按派出日期（北京时间 YYYY-MM-DD，含首尾）筛。 */
/** openAsk：还挂着没回答的等你定的任务 ID（G7 ⑨：这些任务就算结案超过 7 天也不进已归档，问题不能被藏起来）。 */
export function filterTasks(tasks: TaskRow[], view: PanelView, now: number, range: { from?: string; to?: string } = {}, openAsk: Set<string> = new Set(), focus: Set<string> = new Set(),
  marks: ViewMarks = { hidden: new Set(), archived: new Set(), restored: new Set() }): TaskRow[] {
  const day = (iso: string) => iso.slice(0, 10) // 存的就是 +08:00 的 ISO，前 10 位即北京日期
  return tasks.filter(t => {
    const { archived: isArch, hidden: isHidden } = viewState(t, now, openAsk, focus, marks)
    if (view === 'active' && (isArch || isHidden)) return false
    if (view === 'archived' && !isArch) return false
    if (view === 'hidden' && !isHidden) return false
    if (range.from && day(t.created_at) < range.from) return false
    if (range.to && day(t.created_at) > range.to) return false
    return true
  })
}

/** G14 ⑨：一件任务在看板上算不算归档 / 收起。归档优先于收起；手动归档优先于 Focus；恢复过的不再自动归档。 */
export function viewState(t: TaskRow, now: number, openAsk: Set<string>, focus: Set<string>, marks: ViewMarks): { archived: boolean; hidden: boolean } {
  const ended = TERMINAL_TASK_STATES.has(t.state)
  // G11-3：置顶（Focus）的已结任务不自动归档，一直留在默认视图，直到用户取消置顶
  const old = ended && !openAsk.has(t.id) && !focus.has(t.id) && now - ms(t.updated_at) > PANEL_LIMITS.archiveAfterMs
  const archived = marks.archived.has(t.id) || (old && !marks.restored.has(t.id))
  return { archived, hidden: !archived && marks.hidden.has(t.id) }
}

const posInt = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v > 0
// ---------------- 动作 ----------------
export type PanelAction =
  | { action: 'answer'; ask: number; answer: string }
  /** G28：选了还没发出的撤回 */
  | { action: 'answer-undo'; ask: number }
  /** G30：做梦（整理记忆） */
  | { action: 'dream-switch'; on: boolean } | { action: 'dream-model'; model: string | null } | { action: 'dream-run' }
  | { action: 'dream-apply'; id: number; picks: number[] } | { action: 'dream-dismiss'; id: number } | { action: 'dream-undo'; id: number } | { action: 'dream-protect'; name: string; on: boolean }
  | { action: 'done'; task: string; note?: string }
  | { action: 'cancel'; task: string; note?: string }
  | { action: 'confirm_tag'; session: string; turn: number; task: string }
  | { action: 'pause'; reason?: string }
  | { action: 'resume' }
  /** G27：全部停下 / 继续（入口里处理，不经 PanelService） */
  | { action: 'stop-all' }
  | { action: 'continue-all' }
  /** G11-3：任务置顶到「★ Focus」区（存项目库，手机电脑一致） */
  | { action: 'focus'; task: string; on: boolean }
  /** G14 ⑨：收起 / 取消收起 / 归档 / 恢复（存项目库） */
  | { action: 'hide' | 'unhide' | 'archive' | 'restore'; task: string }
  /** G14 审稿 SHOULD 3：撤销 = 把动作前的三个标记原样写回（hide / archive / restore，null = 没有） */
  | { action: 'setmarks'; task: string; marks: ViewMarkSnapshot }
  /** G14 ⑩：任务叫法（'' = 恢复原标题） */
  | { action: 'alias'; task: string; alias: string }
  /** G20：给会话换模型（provider/model，只改这个会话，不动全局默认） */
  | { action: 'set-model'; session: string; model: string }

const TASK_ID = /^(T\d{3,}|L\d{4}-\d+)$/
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,80}$/
/** 动作白名单 + 字段校验；返回规范化动作或错误。 */
export function validateAction(body: unknown): PanelAction | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: '请求体必须是对象' }
  const b = body as Record<string, unknown>
  const s = (k: string, max: number, required = true): string | undefined | { error: string } => {
    const v = b[k]
    if (v === undefined || v === null || v === '') return required ? { error: `缺少 ${k}` } : undefined
    if (typeof v !== 'string') return { error: `${k} 必须是字符串` }
    if (v.length > max) return { error: `${k} 太长` }
    return v.trim()
  }
  const isErr = (v: unknown): v is { error: string } => typeof v === 'object' && v !== null && 'error' in v
  switch (b.action) {
    case 'answer': {
      if (typeof b.ask !== 'number' || !Number.isInteger(b.ask) || b.ask <= 0) return { error: 'ask 必须是正整数' }
      const answer = s('answer', 2000); if (isErr(answer)) return answer
      return { action: 'answer', ask: b.ask, answer: answer! }
    }
    case 'dream-switch': return typeof b.on === 'boolean' ? { action: 'dream-switch', on: b.on } : { error: 'on 必须是 true / false' }
    case 'dream-model': return b.model === null || (typeof b.model === 'string' && /^[^/\s]+\/\S+$/.test(b.model) && b.model.length <= 200) ? { action: 'dream-model', model: b.model as string | null } : { error: 'model 写成 提供方/模型，或 null（用默认模型）' }
    case 'dream-run': return { action: 'dream-run' }
    case 'dream-apply':
      if (!posInt(b.id)) return { error: 'id 必须是正整数' }
      if (!Array.isArray(b.picks) || b.picks.length > 50 || b.picks.some((x: unknown) => typeof x !== 'number' || !Number.isInteger(x) || x < 0)) return { error: 'picks 是要采用的第几条（从 0 数）' }
      return { action: 'dream-apply', id: b.id as number, picks: b.picks as number[] }
    case 'dream-dismiss': case 'dream-undo': return posInt(b.id) ? { action: b.action, id: b.id as number } : { error: 'id 必须是正整数' }
    case 'dream-protect': return typeof b.name === 'string' && /^[a-z0-9-]{1,120}$/.test(b.name) && typeof b.on === 'boolean' ? { action: 'dream-protect', name: b.name, on: b.on } : { error: 'name / on 不对' }
    case 'answer-undo':
      if (typeof b.ask !== 'number' || !Number.isInteger(b.ask) || b.ask <= 0) return { error: 'ask 必须是正整数' }
      return { action: 'answer-undo', ask: b.ask }
    case 'done': case 'cancel': {
      const task = s('task', 20); if (isErr(task)) return task
      if (!TASK_ID.test(task!)) return { error: 'task 格式不对' }
      const note = s('note', 500, false); if (isErr(note)) return note
      return { action: b.action, task: task!, ...(note ? { note } : {}) }
    }
    case 'confirm_tag': {
      const session = s('session', 80); if (isErr(session)) return session
      if (!SESSION_ID.test(session!)) return { error: 'session 格式不对' }
      if (typeof b.turn !== 'number' || !Number.isInteger(b.turn) || b.turn <= 0) return { error: 'turn 必须是正整数' }
      const task = s('task', 20); if (isErr(task)) return task
      if (!TASK_ID.test(task!)) return { error: 'task 格式不对' }
      return { action: 'confirm_tag', session: session!, turn: b.turn, task: task! }
    }
    // G8：暂停 / 恢复项目总管（入口里处理，不经 PanelService）
    case 'pause': {
      const reason = s('reason', 500, false); if (isErr(reason)) return reason
      return { action: 'pause', ...(reason ? { reason } : {}) }
    }
    case 'resume': return { action: 'resume' }
    case 'stop-all': case 'continue-all': return { action: b.action }
    case 'focus': {
      const task = s('task', 20); if (isErr(task)) return task
      if (!TASK_ID.test(task!)) return { error: 'task 格式不对' }
      if (typeof b.on !== 'boolean') return { error: 'on 必须是 true / false' }
      return { action: 'focus', task: task!, on: b.on }
    }
    case 'hide': case 'unhide': case 'archive': case 'restore': {
      const task = s('task', 20); if (isErr(task)) return task
      if (!TASK_ID.test(task!)) return { error: 'task 格式不对' }
      return { action: b.action, task: task! }
    }
    case 'setmarks': {
      const task = s('task', 20); if (isErr(task)) return task
      if (!TASK_ID.test(task!)) return { error: 'task 格式不对' }
      const m = b.marks as Record<string, unknown> | undefined
      if (!m || typeof m !== 'object') return { error: 'marks 必须是对象' }
      const ok = (v: unknown) => v === null || (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+08:00$/.test(v))
      if (!ok(m.hide) || !ok(m.archive) || !ok(m.restore)) return { error: 'marks 里的值要么是 null，要么是北京时间 ISO' }
      return { action: 'setmarks', task: task!, marks: { hide: m.hide as string | null, archive: m.archive as string | null, restore: m.restore as string | null } }
    }
    case 'alias': {
      const task = s('task', 20); if (isErr(task)) return task
      if (!TASK_ID.test(task!)) return { error: 'task 格式不对' }
      if (typeof b.alias !== 'string') return { error: 'alias 必须是字符串（空 = 恢复原标题）' }
      if (b.alias.length > 200) return { error: 'alias 太长' }
      return { action: 'alias', task: task!, alias: b.alias }
    }
    case 'set-model': {
      const session = s('session', 80); if (isErr(session)) return session
      if (!SESSION_ID.test(session!)) return { error: 'session 格式不对' }
      const model = s('model', 200); if (isErr(model)) return model
      if (!/^[^/\s]+\/\S+$/.test(model!)) return { error: 'model 要写成 provider/model' }
      return { action: 'set-model', session: session!, model: model! }
    }
    default: return { error: `不支持的动作：${String(b.action)}` }
  }
}
