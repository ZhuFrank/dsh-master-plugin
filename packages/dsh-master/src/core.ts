/**
 * 总管业务核心：花名册、按角色的工具、派活 / 回报 / 验收、空闲没回报的兜底。
 * 不直接碰 DSH：DSH 的会话操作经 SessionPort，投递经 Delivery。便于在单测里用假实现。
 */
import fs from 'node:fs'
import { SHELL_TOOL, MEM_SELF_READ } from './platform.ts'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { Store, Role, TaskRow, AskRow } from './store.ts'
import { Delivery, DeliveryError, SOURCE_KIND } from './delivery.ts'
import { bjtIso, bjtStamp, type Clock } from './time.ts'
import { MemoryLayer, MemoryInputError, memoryTools } from 'dsh-master-devlog'
import { execFileSync } from 'node:child_process'
import { normClaims, conflictsWith, claimHit, rel, type Claim } from './claims.ts'
import { HOST_MODEL_SELECTION_PATH, NO_ALLOWED_MODELS } from './model-hints.ts'
import { perCallEstimate, summarizeUsage, mergeUsage, TYPICAL_CALL, type Price, type Usage, type UsageSummary } from './cost.ts'
import { isQuiet } from './stop.ts'

/**
 * G7 ①：闸门字段归一成编号。成员常把标题一起写进 gate（「G1 — 写清单」），状态没错，但数据里同一个闸门成了两种写法。
 * 认 G 后面的编号（G1、G6-1、G6a、G4b），后面的标题去掉；不是 G 开头的原样（去首尾空白）。
 */
export function normGate(g: string | undefined): string | undefined {
  const t = g?.trim()
  if (!t) return undefined
  const m = t.match(/^[Gg](\d+)(-\d+)?([a-zA-Z])?(?=$|[^0-9A-Za-z])/)
  return m ? `G${m[1]}${m[2] ?? ''}${(m[3] ?? '').toLowerCase()}` : t
}

export const MASTER_ID = 'master'
export const SYSTEM_ID = 'dsh-master'
export const EXEC_PREFIX = 'exec-'
export const REPORT_STATES = ['进展', '等待', '受阻', '失败', '就绪', '完成'] as const
export type ReportState = (typeof REPORT_STATES)[number]
const ACTIVE_TASK_STATES = new Set(['进行中', '打回', '等待'])
/** 终态：总管验收 final（或以后的取消）之后，执行会话的任何回报都不能再改任务状态（状态机单向）。 */
export const TERMINAL_TASK_STATES = new Set(['完成', '取消'])
/** G14 ④：压缩后提醒里「现状」一段的上限（字），超了截断、给全文路径。 */
export const COMPACT_BRIEF_MAX = 3000
/** G14 ⑥：成员回报正文投给总管的上限（字）；全文照存事件和任务书（照 Claude Code T010 回报 ≤1,200 字，DSH 放宽到 1,500）。 */
/** G14 ⑩：叫法规则（照 Claude Code 看板 T020 task_view.validate）。返回去掉首尾空白的叫法，'' = 恢复原标题；不合规抛 ToolInputError。 */
export function validateAlias(raw: string, others: string[]): string {
  const a = raw.trim()
  if (!a) return ''
  if (/[\n\r\u0000-\u001f]/.test(a)) throw new ToolInputError('叫法不能有换行')
  const len = [...a].length
  if (len < 4 || len > 20) throw new ToolInputError(`叫法要 4–20 个字（现在 ${len} 个）`)
  if (/[`*_#\[\]()|<>~\\@]/.test(a)) throw new ToolInputError('叫法里不能有 ` * _ # [ ] ( ) | < > ~ \\ @ 这些符号（括号用全角「（）」）')
  if (/T\d{3,}|L\d{4}-\d+|Q\d{4}-\d+/i.test(a.normalize('NFKC'))) throw new ToolInputError('叫法里不能含任务 / 等你定编号')
  const n = (x: string) => x.normalize('NFKC').toLowerCase()
  for (const o of others) {
    if (n(o) === n(a)) throw new ToolInputError(`和别的任务的叫法「${o}」重名了`)
    if (n(o).includes(n(a)) || n(a).includes(n(o))) throw new ToolInputError(`和别的任务的叫法「${o}」互为子串，容易认错`)
  }
  return a
}
/** G14 ⑧：总管被叫醒后只调这些 = 白叫醒（看了一眼就结束） */
export const WAKE_READONLY_TOOLS = new Set(['master_patrol', 'master_sessions', 'master_reminders', 'heavy_status', 'devlog_recall', 'memory_search'])
export const REPORT_BODY_MAX = 1500
const clipBody = (body: string) => body.length > REPORT_BODY_MAX ? `${body.slice(0, REPORT_BODY_MAX)}…\n（正文 ${body.length} 字，这里截断到前 ${REPORT_BODY_MAX} 字；全文在看板这件任务的时间线和任务书「执行回报」里）` : body

export type LiveStatus = 'running' | 'idle' | 'cold'
/** 一条被授权的模型路由（宿主设置里勾选的）。 */
export interface AllowedRoute { provider: string; model: string }
/** 授权路由 + 宿主目录里的显示名 + 配置里的备注 + 现在能不能用（给总管挑模型时看）。只放有值的字段。 */
export interface ModelChoice extends AllowedRoute { name?: string; note?: string; available?: boolean }
/** 总管能挑的模型和来源：config = 插件配置 memberModels.allowed；host = 宿主「子智能体 → 模型选择」；none = 都没有。 */
export interface AllowedModels { source: 'config' | 'host' | 'none'; models: ModelChoice[] }
/** 宿主模型目录里现在能用的一个模型（看板下拉用）。 */
export interface CatalogModel extends AllowedRoute { name?: string; providerName?: string }
export const routeKey = (r: AllowedRoute) => `${r.provider}/${r.model}`
export interface SessionPort {
  /** preset：权限预设（G6-4 项目成员默认「工作区内修改」）；不给就用插件配置的默认值。 */
  ensureSession(input: { id: string; cwd: string; title: string; role: Role; preset?: string | undefined; model?: AllowedRoute | undefined }): Promise<void>
  /** 总管能挑的模型（插件配置 memberModels.allowed 优先，其次宿主「子智能体 → 模型选择」）。 */
  allowedModels(): Promise<AllowedModels>
  /** 宿主能不能只给一个会话选模型、不改全局默认（DSH 0.2.2 起）。probe：拿哪个已有会话来看。 */
  modelSupported(probeSessionId: string): Promise<boolean>
  /** 宿主目录里现在能用的模型；目录拿不到就抛错。 */
  catalogModels(): Promise<CatalogModel[]>
  /** 给已有会话换模型（只改这个会话）。返回换之前的模型。 */
  selectModel(id: string, route: AllowedRoute): Promise<{ from?: AllowedRoute }>
  /** 会话现在实际用的模型（会话没加载 / 宿主不支持 ⇒ undefined）。 */
  currentModel(id: string): AllowedRoute | undefined
  status(id: string): LiveStatus
  lastAssistantText(id: string): Promise<string | undefined>
  /** G23（issue #4）：这个会话按模型累计的用量（宿主记的 token）。测试用的假端口可以不实现。 */
  usage?(id: string): Promise<Map<string, Usage>>
  /** G23：某个模型的单价（插件配置），没配 ⇒ undefined。 */
  priceOf?(r: AllowedRoute): Price | undefined
  /** G23：币种符号（默认 ¥）。 */
  currency?(): string
}

export interface JsonSchema { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false }
export interface ToolSpec { name: string; description: string; parameters: JsonSchema; run(args: unknown, caller: string): Promise<unknown> }

export class ToolInputError extends Error {}

export interface HeavyRunner {
  submit(input: { session: string; label: string; command: string; cwd: string; minFreeGb: number }): Promise<unknown>
  /** G14 ③：取消排队中的；权限在 Core 判 */
  cancel?(id: number, by: string): unknown
  job?(id: number): { id: number; session: string; label: string; state: string } | undefined
  jobs?(): Array<{ id: number; session: string; label: string; min_free_gb: number; state: string; created_at: string; started_at: string | null; ended_at: string | null }>
  memory?(): { free_gb: number; total_gb: number; how: string }
}
export interface CoreOptions {
  /** G4c：master_tag 的实现（归属在 attrib.ts）。 */
  tag?: (caller: string, args: Record<string, unknown>) => unknown
  /** G5：master_doctor 的实现（doctor.ts）。 */
  doctor?: () => unknown
  /** G8：master_pause 的实现（入口里删定时保底、记事件；只给项目单元）。 */
  pause?: (caller: string, reason: string) => unknown
  idleGraceMs: number
  /** G6-1：这个项目的总管会话 ID（不给就是旧的单总管 'master'）。 */
  masterId?: string
  /** G6-1：成员会话 ID 前缀（不给就是旧的 'exec-'；项目制下是 `<项目>.`）。 */
  memberPrefix?: string
  /** G6-2：项目根（项目制下成员的 cwd 固定是它；不给就是旧行为，master_spawn 要自己给 cwd）。 */
  projectRoot?: string
  /** G7 ④：项目总管的权限预设（入口按配置 projectMasterPreset 传，默认完全权限）。不设 ⇒ 用插件的 permissionPreset（旧单元）。 */
  masterPreset?: string | undefined
  /** G6-4：项目成员的权限预设（默认 workspace-write，产物放 <根>/.dsh-master/out/，往外写会弹等你批）。 */
  memberPreset?: string
  timer?: (fn: () => void, ms: number) => () => void
  /** 记忆层（devlog / 决策 / 记忆 / 受管文件）。不给就没有记忆、任务书、手册工具（G2 单测用）。 */
  mem?: MemoryLayer
  /** G30：整理记忆（做梦）用掉的，按模型 */
  dreamUsage?: () => Map<string, Usage>
  /** 巡检（master_patrol 工具用）。 */
  patrol?: () => Promise<{ findings: Array<{ key: string; text: string }> }>
  heavy?: HeavyRunner
  /** G11-1 消息直送（默认开）：用户在成员会话里开的那一轮不发空闲提醒；看板「回答等你定」直投负责成员；巡检报「直接对话」。false ⇒ 旧行为。 */
  directToMember?: boolean
}
/** G11-1：用户消息和「开始跑」相差多少毫秒以内，算这一轮是用户开的（宿主两个事件先后不定）。 */
export const USER_TURN_WINDOW_MS = 10_000
export const HANDBOOK_SECTIONS = ['标准做法', '坑', '工具与素材', '用户偏好与否决过的做法', '还没想清楚的', '做过的任务'] as const
export const SPEC_SECTIONS = ['目标', '要读的', '交付物', '验收标准', '红线'] as const
export interface SpecMeta { file: string; title: string; expected: string; output: string; resume: string; start?: string; writtenAt?: string; caller?: string; body?: Record<string, string> }
/** 正文 / 回报里以 # 开头的行加转义：渲染出来的任务书里只有插件写的那几个标题是真标题。 */
export function escapeHeadings(text: string): string { return text.replace(/^(\s*)(#{1,6}\s)/gm, '$1\\$2') }

const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 12)

function obj(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ToolInputError('参数必须是对象')
  return v as Record<string, unknown>
}
function str(a: Record<string, unknown>, key: string, opt: { required?: boolean; max?: number; pattern?: RegExp; hint?: string } = {}): string | undefined {
  const v = a[key]
  if (v === undefined || v === null || v === '') {
    if (opt.required) throw new ToolInputError(`缺少参数 ${key}`)
    return undefined
  }
  if (typeof v !== 'string') throw new ToolInputError(`参数 ${key} 必须是字符串`)
  const t = v.trim()
  if (opt.required && !t) throw new ToolInputError(`参数 ${key} 不能为空`)
  if (opt.max && t.length > opt.max) throw new ToolInputError(`参数 ${key} 太长（${t.length} > ${opt.max}）`)
  if (opt.pattern && !opt.pattern.test(t)) throw new ToolInputError(`参数 ${key} 格式不对：${opt.hint ?? opt.pattern}`)
  return t
}
const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra })
const schema = (properties: Record<string, unknown>, required: string[]): JsonSchema => ({ type: 'object', properties, required, additionalProperties: false })

const TASK_ID = /^(T\d{3,}|L\d{4}-\d+)$/
/** 闸门编号：G1、G6a、G6-1。 */
export const GATE_ID = /^G\d+(?:[a-z]|-\d+)?$/
export const GATE_TITLE_MAX = 20
export interface GateDef { gate: string; title: string; produces: string }
/** task_spec_write 的 gates 参数：至少一个；编号不重复；标题 1–20 字（按字符数，不按字节）；产物可空。 */
export function parseGates(v: unknown): GateDef[] {
  if (!Array.isArray(v) || !v.length) throw new ToolInputError('gates 至少写一个闸门：[{ id: "G1", title: "≤20 字短标题", produces: "产物路径或说明" }]')
  const seen = new Set<string>()
  return v.map((x, i) => {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>
    const gate = String(o.id ?? '').trim(), title = String(o.title ?? '').replace(/\s+/g, ' ').trim(), produces = String(o.produces ?? '').trim()
    if (!GATE_ID.test(gate)) throw new ToolInputError(`gates[${i}].id 要像 G1、G6a、G6-1：${JSON.stringify(gate)}`)
    if (seen.has(gate)) throw new ToolInputError(`闸门 ${gate} 重复了`)
    seen.add(gate)
    const n = Array.from(title).length
    if (!n) throw new ToolInputError(`闸门 ${gate} 要有标题`)
    if (n > GATE_TITLE_MAX) throw new ToolInputError(`闸门 ${gate} 的标题 ${n} 个字，超过 ${GATE_TITLE_MAX} 字，写短一点（只写这一闸门做什么，像「数据层」「开张与团队」）：${title}`)
    if (produces.length > 300) throw new ToolInputError(`闸门 ${gate} 的产物写得太长（>300 字），只写路径或一句话`)
    return { gate, title, produces }
  })
}
const NAME = /^[a-z][a-z0-9-]{0,30}$/

export class Core {
  /** 这个项目的总管会话 ID。 */
  get masterId(): string { return this.opts.masterId ?? MASTER_ID }
  /** 成员会话 ID 前缀。 */
  get memberPrefix(): string { return this.opts.memberPrefix ?? EXEC_PREFIX }
  private readonly timers = new Set<() => void>()
  private readonly timer: (fn: () => void, ms: number) => () => void

  constructor(readonly store: Store, readonly delivery: Delivery, readonly port: SessionPort, readonly clock: Clock, readonly opts: CoreOptions) {
    this.timer = opts.timer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t) })
  }

  dispose(): void { for (const cancel of this.timers) cancel(); this.timers.clear() }

  get mem(): MemoryLayer | undefined { return this.opts.mem }

  roleOf(sessionId: string): Role | undefined {
    const row = this.store.getSession(sessionId)
    return row && row.status === 'active' ? row.role : undefined
  }

  /** 插件启动时确保总管会话在花名册里、在 DSH 里存在。 */
  async ensureMaster(cwd: string): Promise<void> {
    fs.mkdirSync(cwd, { recursive: true })
    const now = this.clock()
    if (!this.store.getSession(this.masterId)) {
      this.store.upsertSession({ id: this.masterId, role: 'master', title: '总管', cwd, handbook: null, created_at: bjtIso(now) })
      this.store.addEvent({ at: bjtIso(now), session: this.masterId, type: 'session/registered', data: { role: 'master', cwd } })
    }
    await this.port.ensureSession({ id: this.masterId, cwd: this.store.getSession(this.masterId)!.cwd, title: '总管', role: 'master', preset: this.opts.masterPreset })
    this.ensureHandbook(this.masterId)
  }

  /** 角色 → 工具。不在花名册（或已关闭）的会话：空。 */
  toolsFor(sessionId: string): ToolSpec[] {
    const role = this.roleOf(sessionId)
    if (role === 'master') return [...this.masterTools(), ...this.memTools()]
    if (role === 'exec') return [...this.execTools(), ...this.memTools()]
    return []
  }

  /** 投递放到当前同步事务提交之后再跑，避免事务回滚了消息却已投出去。 */
  private memTools(): ToolSpec[] {
    const mem = this.opts.mem
    if (!mem) return []
    const wrap = (t: ReturnType<typeof memoryTools>[number]): ToolSpec => ({ name: t.name, description: t.description, parameters: t.parameters as unknown as JsonSchema,
      run: async (a, caller) => { try { return await t.run(a, caller) } catch (e) { if (e instanceof MemoryInputError) throw new ToolInputError(e.message); throw e } } })
    const common = memoryTools(mem, { turnKey: c => this.turnKey(c), currentTask: c => this.activeTasks(c)[0]?.id }).map(wrap)
    const handbook: ToolSpec = { name: 'handbook_add', description: '往你自己的专题经验手册里加一条经验：一句话结论 + 出处（devlog slug / 文件路径 / 记忆名）。写「下次怎么做」，不写流水账。任务收尾、踩到新坑、感觉上下文快满时写。',
      parameters: schema({ section: S('哪一节', { enum: [...HANDBOOK_SECTIONS] }), line: S('一句话结论（≤200 字，一行）'), source: S('出处') }, ['section', 'line', 'source']),
      run: (a, caller) => this.handbookAdd(obj(a), caller) }
    return [...common, handbook]
  }

  private kick(): void { setImmediate(() => { void this.delivery.pump() }) }

  private enqueue(input: Parameters<Delivery['enqueue']>[0]) {
    try {
      // G14 ⑩：插件发给会话的每条消息里，有叫法的任务第一次出现时写成「T018（你叫它：…）」
      const r = this.delivery.enqueue({ ...input, text: this.annotateTasks(input.text) })
      this.kick()
      return r
    } catch (e) {
      if (e instanceof DeliveryError) throw new ToolInputError(e.message)
      throw e
    }
  }

  private activeExec(id: string): string {
    const target = id.startsWith(this.memberPrefix) ? id : this.memberPrefix + id
    const row = this.store.getSession(target)
    if (!row || row.role !== 'exec') throw new ToolInputError(`${target} 不在花名册里（先用 master_spawn 建）`)
    if (row.status !== 'active') throw new ToolInputError(`${target} 已关闭`)
    return target
  }

  // ---------------- 总管工具 ----------------
  private masterTools(): ToolSpec[] {
    return [
      { name: 'master_spawn', description: `新建（或确认已存在）一个执行会话，加入花名册。会话 ID 为 ${this.memberPrefix}<name>，永久不变；之后派活即唤醒。${this.opts.projectRoot ? `工作目录固定是项目根 ${this.opts.projectRoot}。` : ''}可选 model 给这个成员指定模型（只能挑授权清单里的，见 master_models）；不写就用 DSH 的默认模型（不是总管当前的模型）。`,
        parameters: this.opts.projectRoot
          ? schema({ name: S('小写字母开头，只含小写字母、数字、连字符，如 docs、ui'), title: S('显示名'), purpose: S('负责什么（一句话，看板「会话」里显示；可选）'), handbook: S('专题手册路径（可选）'), model: S('这个成员用哪个模型（可选）：授权清单里的 provider/model，或清单里只出现一次的模型名；见 master_models') }, ['name', 'title'])
          : schema({ name: S('小写字母开头，只含小写字母、数字、连字符，如 3d、temp'), cwd: S('执行会话的工作目录（绝对路径，必须存在）'), title: S('显示名'), purpose: S('负责什么（一句话，看板「会话」里显示；可选）'), handbook: S('专题手册路径（可选）'), model: S('这个成员用哪个模型（可选）：授权清单里的 provider/model，或清单里只出现一次的模型名；见 master_models') }, ['name', 'cwd', 'title']),
        run: (a, caller) => this.spawn(obj(a), caller) },
      { name: 'master_models', description: `列出能给成员挑的模型（授权清单：插件配置 memberModels.allowed，没写就用 DSH ${HOST_MODEL_SELECTION_PATH}里勾的）。给成员指定模型前先看这里；available=false 的现在用不了。`,
        parameters: schema({}, []), run: () => this.models() },
      { name: 'master_set_model', description: '给已有成员换模型（只能挑授权清单里的，只改这个成员，不动用户的全局默认）。成员正在跑时下一步就换，这一轮剩下的步骤也用新模型，提示缓存会掉 ⇒ 尽量在它空闲时换；换活换模型更好的做法是新建一个指定模型的成员。',
        parameters: schema({ name: S('执行会话 ID 或名字'), model: S('授权清单里的 provider/model，或清单里只出现一次的模型名') }, ['name', 'model']),
        run: (a, caller) => this.setModel(obj(a), caller) },
      { name: 'master_dispatch', description: '给执行会话派一件任务（轻任务 L<月日>-<序号> 或重任务 T<三位数>）。重任务必须给闸门、预计耗时、产物目录、续跑方式。同样的派活重复调用不会重复投递。',
        parameters: schema({ task: S('任务 ID：T005 或 L1103-1'), kind: S('light 或 heavy', { enum: ['light', 'heavy'] }), title: S('一句话标题'), to: S('执行会话 ID 或名字'), gate: S('重任务当前闸门，如 G1'), text: S('派活说明（要自足，执行会话看不到你和用户的对话）'),
          expected: S('重任务：预计耗时'), output: S('重任务：产物目录'), resume: S('重任务：续跑方式（断了从哪接着做）'),
          ...(this.opts.projectRoot ? {
            claims: { type: 'array', items: { type: 'string' }, description: `认领：这件任务要改的目录或文件（相对项目根 ${this.opts.projectRoot} 或绝对路径）。别的成员写这些路径会被拦；和别的成员的有效认领重叠会被拒。再派同一任务的下一个闸门时不写就沿用上次的` },
            claims_reason: S('确实要和别人的认领重叠时写理由（会记进两边的时间线）') } : {}) }, ['task', 'kind', 'title', 'to', 'text']),
        run: (a, caller) => this.dispatch(obj(a), caller) },
      { name: 'master_send', description: '给执行会话发一条普通消息（不是派活）。同样内容重复发会被去重。',
        parameters: schema({ to: S('执行会话 ID 或名字'), text: S('消息正文'), task: S('相关任务 ID（可选）') }, ['to', 'text']),
        run: (a, caller) => this.send(obj(a), caller) },
      { name: 'master_sessions', description: '列出花名册：每个执行会话的状态（running/idle/cold）、在途任务、在用的模型，以及用量和花费（usage：调用次数、各类 token；配了单价才有 cost）；spent 是本项目合计。验收前、派大活前看一眼。',
        parameters: schema({}, []), run: async () => this.sessionsWithUsage() },
      { name: 'master_close', description: '把执行会话从花名册关闭（之后不能再给它派活）。',
        parameters: schema({ name: S('执行会话 ID 或名字') }, ['name']), run: (a, caller) => this.close(obj(a), caller) },
      { name: 'master_review', description: '验收：通过或打回一个闸门 / 任务，结果会发给负责的执行会话。final=true 表示整个任务完成。轻任务也要用它记一笔（回报「完成」时已结案，验收通过保持完成、打回会重新打开）。',
        parameters: schema({ task: S('任务 ID'), verdict: S('通过 或 打回', { enum: ['通过', '打回'] }), gate: S('闸门，如 G1'), notes: S('验收意见（打回时逐条写具体问题）'), final: { type: 'boolean', description: '通过且整个任务完成' } }, ['task', 'verdict', 'notes']),
        run: (a, caller) => this.review(obj(a), caller) },
      { name: 'task_spec_write', description: '写（或重写）重任务的任务书 docs/tasks/<任务>.md。派重任务前必须先有任务书：开始、预计耗时、产物目录、续跑方式、目标、要读的、交付物、验收标准、红线都要写。',
        parameters: schema({ task: S('T 编号'), title: S('标题'), start: S('开始时间（BJT，可选，默认现在）'), expected: S('预计耗时'), output: S('产物目录（绝对路径）'), resume: S('续跑方式'),
          ...Object.fromEntries(SPEC_SECTIONS.map(k => [k, S(k)])),
          gates: { type: 'array', description: '闸门（至少一个，按顺序）：编号 G1 / G6a / G6-1，标题 ≤20 字，产物写路径或一句话。重任务派活只能用这里定义过的闸门。',
            items: { type: 'object', properties: { id: S('闸门编号'), title: S('≤20 字短标题'), produces: S('产物（路径或一句话）') }, required: ['id', 'title'], additionalProperties: false } } },
          ['task', 'title', 'expected', 'output', 'resume', ...SPEC_SECTIONS, 'gates']),
        run: (a, caller) => this.specWrite(obj(a), caller) },
      { name: 'master_patrol', description: '立刻跑一遍巡检（不调模型的检查：停滞、投递失败、待你定、带外改动、记忆层一致性），返回全部发现。定时巡检保底消息到达时用它。',
        parameters: schema({}, []), run: async () => this.opts.patrol ? this.opts.patrol() : { findings: [] } },
      ...(this.opts.tag ? [{ name: 'master_tag', description: '兜底标注：把原生对话的某一轮归到某个任务（插件自动归不了的时候用；@任务、工具调用带任务号、@执行会话 都会自动归）。看板时间线和每轮末尾的小标签会显示。',
        parameters: schema({ turn: { type: 'integer', minimum: 1, description: '第几轮（对话每轮末尾小标签、看板时间线上都标着）' }, task: S('任务 ID'), session: S('会话 ID（可选，默认总管自己的会话）') }, ['turn', 'task']),
        run: async (a: unknown, caller: string) => this.opts.tag!(caller, obj(a)) }] : []),
      ...(this.opts.pause ? [{ name: 'master_pause', description: '暂停这个项目：删掉定时巡检保底、成员一轮结束不再提醒你、巡检不再给你发消息（工具和派活照常）。只在用户明确说要暂停时用；恢复只能由用户在看板上点「恢复」。',
        parameters: schema({ reason: S('为什么暂停（用户的原话或一句话）') }, ['reason']), run: async (a: unknown, caller: string) => this.opts.pause!(caller, str(obj(a), 'reason', { required: true, max: 500 })!) }] as ToolSpec[] : []),
      ...(this.opts.doctor ? [{ name: 'master_doctor', description: '自检：库与文件不一致、带外改动、投递卡住 / 出错、归属指向不存在的任务、负责会话不在花名册、已结案任务还挂着等你定、任务书缺失、太久没备份。只列问题，不自动修。',
        parameters: schema({}, []), run: async () => this.opts.doctor!() }] : []),
      { name: 'master_link', description: '确认两个任务相关（巡检报的「跨任务关联候选」你看过、认为确实是同一个主题时用）：两边时间线各留一条「关联 @另一个」。不确定就别连。',
        parameters: schema({ task: S('任务 ID'), with: S('另一个任务 ID'), why: S('为什么相关，一句话（会显示在两边时间线上）') }, ['task', 'with', 'why']),
        run: async (a, caller) => this.link(obj(a), caller) },
      { name: 'master_ask_user', description: '记下一件要用户拍板的事（一次一个具体问题），出现在看板「等你定」里。用户点选项，或者自己写一句。同一件事要重新问（问法、选项改了）就用 replaces 写上旧的编号，旧的自动作废，别让两张卡片同时挂着。',
        parameters: schema({ task: S('相关任务编号。还没建任务也要填：用准备派这件活的编号，轻任务 L<月日>-<序号>，以后派活沿用同一个'), question: S('具体问题'), options: { type: 'array', items: { type: 'string' }, description: '可选项（可选，最多 6 个）' }, recommend: { type: 'number', description: '你推荐第几个选项，从 1 数（可选）。有把握才写，理由写进问题里' }, replaces: S('要替换掉的旧等你定编号，如 Q1118-2（可选）') }, ['task', 'question']),
        run: (a) => this.askUser(obj(a)) },
      { name: 'master_ask_withdraw', description: '撤回一件还没答的等你定：问错了、情况变了不用问了。要换个问法重新问，用 master_ask_user 的 replaces，不用先撤回。',
        parameters: schema({ code: S('等你定编号，如 Q1118-2'), reason: S('为什么撤回，一句话（用户看得到）') }, ['code', 'reason']),
        run: (a) => this.askWithdraw(obj(a)) },
      { name: 'master_ask_close', description: '用户在对话里（不是在看板上点）已经回答了某件等你定时，用它把那件结案，写上用户怎么答的。不结案的话它会一直挂在看板「等你定」里。',
        parameters: schema({ code: S('等你定编号，如 Q1118-2'), answer: S('用户的回答（照原话概括）') }, ['code', 'answer']),
        run: (a) => this.askClose(obj(a)) },
      // G14 ⑤：跟进提醒（「两周后再核一次」这类承诺落库，压缩后不丢；到点叫醒总管）
      { name: 'master_remind', description: '挂一个到点提醒：到了时间插件给你发一条消息（会叫醒你）。用于「过两天再核一次」「11-28 看看市场刷新没有」这类承诺，别只记在上下文里。at 写北京时间「2026-11-28 10:00」或相对时间「30m」「3h」「2d」。',
        parameters: schema({ at: S('什么时候：北京时间 YYYY-MM-DD HH:MM，或 30m / 3h / 2d'), text: S('到点时提醒你做什么（写清楚，到时你可能已经压缩过）'), task: S('相关任务 ID（可选）') }, ['at', 'text']),
        run: (a, caller) => this.remind(obj(a), caller) },
      { name: 'master_reminders', description: '列出挂着的到点提醒（还有最近到点 / 取消的）。',
        parameters: schema({}, []), run: async () => this.reminderList() },
      { name: 'master_remind_cancel', description: '取消一个还没到点的提醒。',
        parameters: schema({ id: { type: 'number', description: 'master_remind 返回的 id' } }, ['id']), run: (a) => this.remindCancel(obj(a)) },
      ...this.heavyAdminTools(),
    ]
  }

  // ---------------- 执行会话工具 ----------------
  /** G14 ③ ④：总管和成员都有（总管要能看队列、取消卡住的活）。 */
  private heavyAdminTools(): ToolSpec[] {
    if (!this.opts.heavy?.cancel) return []
    return [
      { name: 'heavy_cancel', description: '取消一件还在排队的重活（成员只能取消自己提交的；总管能取消本项目成员的）。跑着的停不了。门槛设高了排着不动时，取消后用低一点的门槛重提。',
        parameters: schema({ id: { type: 'number', description: 'heavy_run 返回的 id' } }, ['id']),
        run: (a: unknown, caller: string) => this.heavyCancel(obj(a), caller) } as ToolSpec,
      { name: 'heavy_status', description: `看重活队列（本项目成员的活：排队 / 在跑 / 最近结束的，门槛、排了多久）和插件读到的当前可用内存。看内存用它，${MEM_SELF_READ}。`,
        parameters: schema({}, []),
        run: (_a: unknown, caller: string) => this.heavyStatus(caller) } as ToolSpec]
  }

  private execTools(): ToolSpec[] {
    return [
      { name: 'master_report', description: '向总管回报（结构化状态行）。状态只能是：进展、等待、受阻、失败、就绪、完成。时间由插件按北京时间自动填，不要自己写时间。闸门到了用「就绪」并停下等验收。body 要点放前面：超过 1,500 字时总管只收到前 1,500 字（全文照存在看板和任务书）。',
        parameters: schema({ task: S('任务 ID'), state: S('状态', { enum: [...REPORT_STATES] }), action: S('当前动作，一句话'), ask: S('要总管/用户定的一个具体问题（可选）'), gate: S('就绪时：哪个闸门'), body: S('做了什么、产物绝对路径、怎么验的、遇到的问题（可选）') }, ['task', 'state', 'action']),
        run: (a, caller) => this.report(obj(a), caller) },
      ...(this.opts.heavy ? [{ name: 'heavy_run', description: `重活（渲染、转写、分离音轨、本地大模型推理）排队跑：先查系统可用内存，同一时间只跑一件；跑完会自动发消息告诉你结果和日志路径。不要用 ${SHELL_TOOL} 直接跑这些。`,
        parameters: schema({ label: S('简短标签'), command: S('要跑的命令（在你的工作目录里执行）'), min_free_gb: { type: 'number', description: '至少要多少 GB 可用内存才开跑（默认 4）' } }, ['label', 'command']),
        run: (a: unknown, caller: string) => this.heavyRun(obj(a), caller) } as ToolSpec,
      ...this.heavyAdminTools()] : []),
    ]
  }

  // ---------------- 实现 ----------------
  /** G6-4：某个任务的认领（不管有效没有）。 */
  claimOf(task: string): Claim | undefined {
    const v = this.store.getMeta(`claims:${task}`); if (!v) return undefined
    try { return JSON.parse(v) as Claim } catch { return undefined }
  }
  /** G6-4：有效认领 = 任务没完成 / 取消、负责的成员还在花名册里没关闭。 */
  activeClaims(): Claim[] {
    const out: Claim[] = []
    for (const t of this.store.listTasks()) {
      if (TERMINAL_TASK_STATES.has(t.state)) continue
      const c = this.claimOf(t.id); if (!c || !c.paths.length) continue
      if (this.store.getSession(t.owner)?.status !== 'active') continue
      out.push({ ...c, owner: t.owner })
    }
    return out
  }
  /** G6-4：成员要写 target，落在别人的有效认领里 ⇒ 命中的认领。总管不受限。 */
  claimHitFor(caller: string, target: string) {
    if (!this.opts.projectRoot || this.roleOf(caller) !== 'exec') return undefined
    return claimHit(target, caller, this.activeClaims())
  }
  /** 已确认关联的任务对（"A|B"，字母序），巡检不再报。 */
  linkedPairs(): Set<string> {
    const out = new Set<string>()
    for (const e of this.store.events({ type: 'task/linked' })) { const d = JSON.parse(e.data || '{}'); if (e.task && d.with) out.add([e.task, d.with].sort().join('|')) }
    return out
  }
  link(a: Record<string, unknown>, caller: string) {
    const task = String(a.task ?? '').trim().toUpperCase(), other = String(a.with ?? '').trim().toUpperCase(), why = String(a.why ?? '').replace(/\s+/g, ' ').trim()
    if (!this.store.getTask(task)) throw new ToolInputError(`没有任务 ${task}`)
    if (!this.store.getTask(other)) throw new ToolInputError(`没有任务 ${other}`)
    if (task === other) throw new ToolInputError('不能和自己关联')
    if (!why) throw new ToolInputError('why 要写一句为什么相关')
    if (this.linkedPairs().has([task, other].sort().join('|'))) return { task, with: other, linked: false, already: true }
    const at = bjtIso(this.clock())
    this.store.addEvent({ at, task, type: 'task/linked', data: { with: other, why, by: caller } })
    this.store.addEvent({ at, task: other, type: 'task/linked', data: { with: task, why, by: caller } })
    return { task, with: other, linked: true }
  }

  async spawn(a: Record<string, unknown>, caller: string) {
    const name = str(a, 'name', { required: true, pattern: NAME, hint: '小写字母开头，只含小写字母、数字、连字符' })!
    const root = this.opts.projectRoot
    const given = str(a, 'cwd')
    const wt = root && given && path.resolve(given) !== root ? path.resolve(given) : undefined
    if (wt && !sameRepoWorktree(wt, root!)) throw new ToolInputError(`项目制下成员的工作目录固定是项目根 ${root}，不能另设（项目里的子目录、产物目录写在派活说明里，用绝对路径）。只有大重构时临时开的 git worktree（同一个仓库，先由总管 git worktree add 建好）可以作为工作目录`)
    const cwd = wt ?? root ?? str(a, 'cwd', { required: true })!
    const title = str(a, 'title', { required: true, max: 60 })!
    const handbook = str(a, 'handbook') ?? null
    const purpose = str(a, 'purpose', { max: 80 })
    if (!path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new ToolInputError(`cwd 必须是存在的绝对路径目录：${cwd}`)
    const id = this.memberPrefix + name
    // 先解析、核宿主支持、核目录，全过了才建会话（0.2.1 上不留半成品，G19-2 必改 2）
    const model = await this.resolveModel(str(a, 'model'), caller)
    const now = this.clock()
    const existed = this.store.getSession(id)
    this.store.upsertSession({ id, role: 'exec', title, cwd, handbook, created_at: existed?.created_at ?? bjtIso(now) })
    if (purpose) this.store.setMeta(`purpose:${id}`, purpose)
    if (wt) this.store.setMeta(`worktree:${id}`, wt)
    this.store.addEvent({ at: bjtIso(now), session: id, type: existed ? 'session/reopened' : 'session/spawned', data: { by: caller, cwd, title } })
    const before = model ? this.port.currentModel(id) : undefined
    await this.port.ensureSession({ id, cwd, title, role: 'exec', preset: root ? (this.opts.memberPreset ?? 'workspace-write') : undefined, model })
    if (model) this.recordModel(id, model, caller, before, 'spawn')
    this.ensureHandbook(id)
    return { id, status: this.port.status(id), existed: Boolean(existed), ...(model ? { model } : {}), ...(wt ? { worktree: wt } : {}), ...(this.opts.mem ? { handbook: this.opts.mem.docs.abs(this.handbookFile(id, handbook)) } : {}) }
  }

  /**
   * master_models：授权清单 + 来源；清单空时说清楚去哪里配。
   * G23（issue #4）：配了单价的模型带 price（每百万 token）和 perCall（一次典型调用的估算），cheapest 是现在能用、配了价的里最便宜的。
   */
  async models() {
    const r = await this.port.allowedModels()
    const currency = this.port.currency?.() ?? '¥'
    const models = r.models.map(m => { const p = this.port.priceOf?.(m); return p ? { ...m, price: p, perCall: perCallEstimate(p) } : m })
    const priced = models.filter((m): m is ModelChoice & { price: Price; perCall: number } => 'perCall' in m && m.available !== false)
    const cheapest = priced.length ? priced.reduce((a, b) => (b.perCall < a.perCall ? b : a)) : undefined
    return { source: r.source, models,
      ...(r.models.length ? {} : { hint: NO_ALLOWED_MODELS }),
      ...(r.models.length && !priced.length ? { priceHint: `这些模型都没配单价，看不出贵贱：请用户在插件配置写 pricing.models（或 memberModels.allowed 每条的 price），单位是每百万 token 的 input / cacheRead / output，币种 pricing.currency（默认 ¥）。` } : {}),
      ...(priced.length ? { currency, perCallMeans: `perCall = 一次典型调用的估算（${TYPICAL_CALL.inputTokens / 10_000} 万没命中缓存的输入 + ${TYPICAL_CALL.cacheReadTokens / 10_000} 万缓存读取 + ${TYPICAL_CALL.outputTokens / 1_000} 千输出），只用来比贵贱`, cheapest: routeKey(cheapest!) } : {}) }
  }

  /** G23：某个会话的用量汇总（端口不支持 ⇒ undefined）。 */
  async usageOf(id: string): Promise<{ by: Map<string, Usage>; summary: UsageSummary } | undefined> {
    if (!this.port.usage) return undefined
    const by = await this.port.usage(id)
    return { by, summary: summarizeUsage(by, k => this.priceByKey(k)) }
  }

  priceByKey(key: string): Price | undefined {
    const i = key.indexOf('/')
    return i > 0 ? this.port.priceOf?.({ provider: key.slice(0, i), model: key.slice(i + 1) }) : undefined
  }

  /** master_sessions：花名册 + 每个会话的用量 / 花费 + 项目合计（G23，issue #4）。 */
  async sessionsWithUsage() {
    const list = this.sessions()
    if (!this.port.usage) return { sessions: list }
    const currency = this.port.currency?.() ?? '¥'
    const all: Array<Map<string, Usage>> = []
    const sessions = []
    for (const s of list) {
      const u = await this.usageOf(s.id)
      if (u) all.push(u.by)
      sessions.push(u && u.summary.calls ? { ...s, usage: u.summary } : s)
    }
    const dream = this.opts.dreamUsage?.(); if (dream?.size) all.push(dream) // G30：整理记忆花的也算
    const spent = summarizeUsage(mergeUsage(all), k => this.priceByKey(k))
    return { sessions, spent: { ...spent, currency, ...(spent.unpriced?.length ? { note: '没配单价的模型（unpriced）只计 token、不计入 cost' } : {}) } }
  }

  /**
   * 把总管给的 model 解析成一条被授权、现在能用的路由；任何一步不过都在建会话 / 换模型之前抛错：
   * ① 授权清单里有（provider/model，或清单里只出现一次的模型名）；② 宿主支持只给一个会话选模型（0.2.1 不支持）；③ 宿主目录里现在有这个模型。
   */
  private async resolveModel(raw: string | undefined, caller: string): Promise<AllowedRoute | undefined> {
    if (raw === undefined) return undefined
    const { models: allowed } = await this.port.allowedModels()
    if (!allowed.length) throw new ToolInputError(`${NO_ALLOWED_MODELS}现在不能给成员指定模型（不写 model 就用 DSH 的默认模型）。`)
    const list = allowed.map(routeKey).join('、')
    const byKey = allowed.find(c => routeKey(c) === raw)
    const byName = byKey ? [] : allowed.filter(c => c.model === raw)
    if (!byKey && byName.length > 1) throw new ToolInputError(`模型名 ${raw} 在授权清单里不止一个，请写成 provider/model：${byName.map(routeKey).join('、')}`)
    const hit = byKey ?? byName[0]
    if (!hit) throw new ToolInputError(`模型 ${raw} 不在授权清单里。可选：${list}`)
    const route = { provider: hit.provider, model: hit.model }
    await this.requireUsable(route, caller)
    return route
  }

  /** 宿主支持 + 目录里现在有。用户在看板上选也走这里（用户选不受授权清单限制，但也得是能用的）。 */
  private async requireUsable(route: AllowedRoute, probe: string): Promise<void> {
    if (!await this.port.modelSupported(probe)) throw new ToolInputError('这个 DSH 版本不支持只给一个会话选模型而不改你的全局默认模型（DSH 0.2.1 没有这个接口）。请升级到 DSH 0.2.2 或更新的版本；没升级前成员都用 DSH 的默认模型。')
    let catalog: CatalogModel[]
    try { catalog = await this.port.catalogModels() } catch (e) { throw new ToolInputError(`读不到 DSH 的模型目录，没法确认 ${routeKey(route)} 能不能用：${String((e as Error)?.message ?? e)}`) }
    if (!catalog.some(c => c.provider === route.provider && c.model === route.model)) throw new ToolInputError(`模型 ${routeKey(route)} 现在用不了（DSH 模型目录里没有：提供方被删了或 key 失效）。现在能用的：${catalog.map(routeKey).join('、') || '（一个都没有）'}`)
  }

  /** 记下指定的模型（会话没加载时花名册显示它）+ 事件 session/model（任务时间线、总管都看得到）。 */
  private recordModel(id: string, to: AllowedRoute, by: string, from: AllowedRoute | undefined, via: 'spawn' | 'set' | 'panel') {
    this.store.setMeta(`model:${id}`, JSON.stringify(to))
    this.store.addEvent({ at: bjtIso(this.clock()), session: id, type: 'session/model', data: { by, via, to: routeKey(to), ...(from ? { from: routeKey(from) } : {}) } })
  }

  /** master_set_model：总管给已有成员换模型（授权清单内）。 */
  async setModel(a: Record<string, unknown>, caller: string) {
    const id = this.memberId(str(a, 'name', { required: true })!)
    const route = await this.resolveModel(str(a, 'model', { required: true })!, caller)
    return this.applyModel(id, route!, caller, 'set')
  }

  /** 看板「会话」页：用户给某个会话换模型（目录里能用的都行，不受授权清单限制）。 */
  async setModelByUser(id: string, raw: string) {
    const s = this.store.getSession(id)
    if (!s) throw new ToolInputError(`花名册里没有 ${id}`)
    const [provider, ...rest] = raw.split('/'); const model = rest.join('/')
    if (!provider || !model) throw new ToolInputError(`模型要写成 provider/model：${raw}`)
    const route = { provider, model }
    await this.requireUsable(route, id)
    const r = await this.applyModel(id, route, 'user', 'panel')
    // 告诉总管（不叫醒）：以用户选的为准，别再改回去
    if (id !== this.masterId) try { this.systemNotify({ key: `model:${id}:${this.clock()}`, to: this.masterId, mode: 'inject', label: '用户换模型',
      text: `用户在看板把 ${id} 的模型换成了 ${routeKey(route)}${r.from ? `（原来是 ${routeKey(r.from)}）` : ''}。以用户选的为准：除非用户之后亲口让你换，别自己用 master_set_model 改回去。` }) } catch { /* 限频：花名册里照样看得到 */ }
    return r
  }

  private async applyModel(id: string, route: AllowedRoute, by: string, via: 'set' | 'panel') {
    const running = this.port.status(id) === 'running'
    const { from } = await this.port.selectModel(id, route)
    this.recordModel(id, route, by, from, via)
    this.renderBoard()
    return { id, model: route, ...(from ? { from } : {}), ...(running ? { note: '成员正在跑：下一步起就用新模型（这一轮剩下的步骤也会换），提示缓存会掉一次。' } : {}) }
  }

  private memberId(name: string): string {
    const id = this.store.getSession(name) ? name : this.memberPrefix + name
    if (!this.store.getSession(id)) throw new ToolInputError(`花名册里没有 ${name}（先用 master_spawn 建）`)
    return id
  }

  async dispatch(a: Record<string, unknown>, caller: string) {
    const task = str(a, 'task', { required: true, pattern: TASK_ID, hint: '重任务 T005，轻任务 L1103-1' })!
    const kind = str(a, 'kind', { required: true, pattern: /^(light|heavy)$/, hint: 'light 或 heavy' }) as 'light' | 'heavy'
    if ((kind === 'heavy') !== task.startsWith('T')) throw new ToolInputError('重任务用 T 编号，轻任务用 L 编号')
    const title = str(a, 'title', { required: true, max: 120 })!
    const to = this.activeExec(str(a, 'to', { required: true })!)
    const text = str(a, 'text', { required: true })!
    const gate = normGate(str(a, 'gate', { max: 40 })) ?? null
    const meta: Record<string, string> = {}
    if (kind === 'heavy') {
      if (!gate) throw new ToolInputError('重任务必须给 gate（当前闸门，如 G1）')
      const spec = this.spec(task)
      if (this.opts.mem) {
        if (!spec) throw new ToolInputError(`${task} 还没有任务书：先用 task_spec_write 写（开始、预计耗时、产物目录、续跑方式、目标、验收标准、红线、闸门都要有）`)
        const defined = this.store.gatesFor(task)
        if (!defined.length) throw new ToolInputError(`${task} 的任务书还没有定义闸门：用 task_spec_write 的 gates 写上（编号 + ≤20 字标题 + 产物），再派活`)
        if (!defined.some(g => g.gate === gate)) throw new ToolInputError(`${task} 的任务书里没有闸门 ${gate}；定义过的是：${defined.map(g => `${g.gate}（${g.title}）`).join('、')}。要加闸门就先改任务书`)
        Object.assign(meta, { 预计耗时: spec.expected, 产物目录: spec.output, 续跑方式: spec.resume, 任务书: this.opts.mem.docs.abs(spec.file) })
      } else {
        for (const [k, label] of [['expected', '预计耗时'], ['output', '产物目录'], ['resume', '续跑方式']] as const) {
          const v = str(a, k)
          if (!v) throw new ToolInputError(`重任务必须给 ${k}（${label}）`)
          meta[label] = v
        }
      }
    }
    const now = this.clock(); const at = bjtIso(now)
    const cur = this.store.getTask(task)
    if (cur && cur.owner !== to) throw new ToolInputError(`${task} 由 ${cur.owner} 负责，不能改派给 ${to}（G2 不支持改派）`)
    if (cur && cur.state === '完成') throw new ToolInputError(`${task} 已完成`)
    // G6-4 软认领
    const root = this.opts.projectRoot
    let claims: string[] | undefined; let overlap: ReturnType<typeof conflictsWith> = []
    const claimsReason = str(a, 'claims_reason', { max: 200 })
    if (root && a.claims !== undefined) {
      try { claims = normClaims(a.claims, root) } catch (e) { throw new ToolInputError(String((e as Error).message)) }
      overlap = conflictsWith(claims, to, task, this.activeClaims())
      if (overlap.length && !claimsReason) throw new ToolInputError(`认领重叠：${overlap.map(o => `${rel(root, o.path)} 和 ${o.claim.task}（${o.claim.owner}）认领的 ${rel(root, o.other)}`).join('；')}。` +
        `换一个不重叠的范围，或者等那件任务完成；确实要一起改就在 claims_reason 写理由（两个人改同一批文件，冲突要靠宿主的乐观锁和你来协调）`)
    }
    const prevClaim = root ? this.claimOf(task) : undefined
    if (prevClaim && !claims) meta['认领'] = prevClaim.paths.map(p => rel(root!, p)).join('、')
    if (claims?.length) meta['认领'] = claims.map(p => rel(root!, p)).join('、') + '（只改这些；要改别的先回报。别的成员认领的文件插件会拦）'
    const metaLines = Object.entries(meta).map(([k, v]) => `- ${k}：${v}`).join('\n')
    const body = `派活：${task}（${kind === 'heavy' ? '重任务' : '轻任务'}${gate ? ` · 闸门 ${gate}` : ''}）${title}\n${metaLines ? metaLines + '\n' : ''}\n${text}\n\n` +
      (kind === 'heavy' ? `到闸门用 master_report(state=就绪) 回报并停下等验收。` : `做完用 master_report(state=完成) 回报一次。`)
    const key = `dispatch:${task}:${gate ?? '-'}:${hash(text)}`
    const result = this.store.tx(() => {
      if (!cur) this.store.insertTask({ id: task, kind, title, owner: to, state: '进行中', gate, meta: JSON.stringify(meta), created_at: at, updated_at: at })
      const r = this.enqueue({ key, from: caller, to, task, mode: 'followup', text: body, label: '派活' })
      if (r.status === 'queued') {
        if (cur) this.store.updateTask(task, { state: '进行中', gate }, at)
        this.store.addEvent({ at, task, session: to, type: 'task/dispatched', data: { by: caller, kind, gate, key, ...(claims ? { claims: claims.map(p => rel(root!, p)) } : {}) } })
      }
      if (claims) {
        this.store.setMeta(`claims:${task}`, JSON.stringify({ task, owner: to, paths: claims, at, ...(overlap.length ? { reason: claimsReason } : {}) } satisfies Claim))
        for (const o of overlap) for (const t of new Set([task, o.claim.task])) this.store.addEvent({ at, task: t, session: to, type: 'claims/overlap', data: { by: caller, task, with: o.claim.task, path: rel(root!, o.path), other: rel(root!, o.other), reason: claimsReason } })
      }
      return r
    })
    this.renderBoard()
    return { task, to, ...result }
  }

  async send(a: Record<string, unknown>, caller: string) {
    const to = this.activeExec(str(a, 'to', { required: true })!)
    const text = str(a, 'text', { required: true })!
    const task = str(a, 'task', { pattern: TASK_ID }) ?? null
    return this.enqueue({ key: `send:${caller}:${to}:${hash(text)}`, from: caller, to, task, mode: 'followup', text })
  }

  sessions() {
    const tasks = this.store.listTasks()
    return this.store.listSessions().map(s => ({ id: s.id, role: s.role, title: s.title, cwd: s.cwd, status: s.status, live: this.port.status(s.id),
      ...this.modelView(s.id),
      tasks: tasks.filter(t => t.owner === s.id && t.state !== '完成').map(t => ({ id: t.id, state: t.state, gate: t.gate })) }))
  }

  /**
   * 花名册里的模型：会话加载着就显示宿主里的实际模型（用户在会话里手动换过也准）；
   * 没加载显示最后一次指定的（标 modelLive: false）；都没有就不显示（= DSH 默认模型）。
   */
  modelView(id: string): { model?: string; modelLive?: boolean } {
    const live = this.port.currentModel(id)
    if (live) return { model: routeKey(live), modelLive: true }
    const set = this.modelOf(id)
    return set ? { model: routeKey(set), modelLive: false } : {}
  }

  /** 这个会话最后一次被指定的模型（master_spawn / master_set_model / 看板），没有就 undefined。 */
  private modelOf(id: string): AllowedRoute | undefined {
    const raw = this.store.getMeta(`model:${id}`)
    if (!raw) return undefined
    try { const v = JSON.parse(raw); return typeof v?.provider === 'string' && typeof v?.model === 'string' ? { provider: v.provider, model: v.model } : undefined } catch { return undefined }
  }

  async close(a: Record<string, unknown>, caller: string) {
    const name = str(a, 'name', { required: true })!
    const id = name.startsWith(this.memberPrefix) ? name : this.memberPrefix + name
    const row = this.store.getSession(id)
    if (!row || row.role !== 'exec') throw new ToolInputError(`${id} 不在花名册里`)
    const at = bjtIso(this.clock())
    const closed = this.store.closeSession(id, at)
    if (closed) this.store.addEvent({ at, session: id, type: 'session/closed', data: { by: caller } })
    return { id, closed }
  }

  async review(a: Record<string, unknown>, caller: string) {
    const task = str(a, 'task', { required: true, pattern: TASK_ID })!
    const verdict = str(a, 'verdict', { required: true, pattern: /^(通过|打回)$/, hint: '通过 或 打回' })!
    const notes = str(a, 'notes', { required: true })!
    const cur = this.requireTask(task)
    const gate = normGate(str(a, 'gate', { max: 40 })) ?? cur.gate
    // G5-F ③ 轻任务没有闸门：通过就是完成（不管 final），打回就重新打开；已经按「完成」结案的轻任务也能验收，验收进时间线
    const light = cur.kind === 'light'
    const final = a.final === true || light
    const state = verdict === '打回' ? '打回' : final ? '完成' : '进行中'
    const now = this.clock(); const at = bjtIso(now)
    const text = `验收：${task}${gate ? ` 闸门 ${gate}` : ''} ${verdict}${final && verdict === '通过' ? '（任务完成）' : ''}\n\n${notes}\n\n` +
      (verdict === '打回' ? '按上面逐条改，改完再用 master_report(state=就绪) 回报。' : final ? '任务到此结束，记得把这次的经验写进专题手册。' : '可以继续下一个闸门。')
    return this.store.tx(() => {
      const r = this.enqueue({ key: `review:${task}:${gate ?? '-'}:${verdict}:${hash(notes)}`, from: caller, to: cur.owner, task, mode: 'followup', text, label: '验收' })
      if (r.status === 'queued') {
        this.store.updateTask(task, { state }, at)
        this.store.addEvent({ at, task, session: cur.owner, type: 'task/reviewed', data: { by: caller, verdict, gate, final, notes } })
        this.appendSpec(task, 'review', `- ${bjtStamp(now)} ${gate ?? ''} ${verdict}${final && verdict === '通过' ? '（任务完成）' : ''}：${notes.split('\n').join(' ')}`)
      }
      const note = this.openAsksNote(task)
      return { task, verdict, state, ...r, ...(note ? { note } : {}) }
    })
  }

  /** 今天还没用过的轻任务编号（任务和提问都算用过，答过的也算）。 */
  private nextLight(): string {
    const head = `L${bjtStamp(this.clock()).slice(5, 10).replace('-', '')}-`
    const used = [...this.store.listTasks().map(t => t.id), ...this.store.askedTasks()].filter(x => x.startsWith(head)).map(x => Number(x.slice(head.length)))
    return `${head}${Math.max(0, ...used) + 1}`
  }

  async askUser(a: Record<string, unknown>) {
    let task: string
    // G32-1：还没建任务时模型不知道 task 填什么，会先错一次 ⇒ 报错里直接给一个能用的
    try { task = str(a, 'task', { required: true, pattern: TASK_ID, hint: '重任务 T005，轻任务 L1103-1' })! } catch (e) { throw new ToolInputError(`${(e as Error).message}。还没建任务就填 ${this.nextLight()}，以后派这件活沿用它`) }
    const question = str(a, 'question', { required: true, max: 500 })!
    const options = Array.isArray(a.options) ? a.options.filter((o): o is string => typeof o === 'string').slice(0, 6) : []
    // G28：推荐第几个（从 1 数，和用户看到的一致）
    const rec = a.recommend === undefined || a.recommend === null ? null : Number(a.recommend)
    if (rec !== null && (!Number.isInteger(rec) || rec < 1 || rec > options.length)) throw new ToolInputError(`recommend 是推荐第几个选项，从 1 数，现在有 ${options.length} 个选项`)
    const same = (x: string) => x.normalize('NFKC').replace(/\s+/g, '')
    const codes = str(a, 'replaces', { max: 20 })
    const old = codes ? this.openAsk(codes) : this.store.openAsks().find(q => q.task === task && same(q.question) === same(question))
    if (old) this.notPending(old, '替换')
    const at = bjtIso(this.clock())
    return this.store.tx(() => {
      const id = this.store.addAsk({ task, question, options, at, recommended: rec === null ? null : rec - 1 })
      const code = this.store.getAsk(id)!.code
      if (old) {
        this.store.closeAsk(old.id, { answer: null, by: 'replaced', at, replacedBy: code })
        this.store.addEvent({ at, task: old.task, type: 'ask/replaced', data: { id: old.id, code: old.code, by: code } })
      }
      const note = this.openAsksNote(task, id) // G14 审稿 SHOULD 7 ③：同一件任务上还挂着别的等你定 ⇒ 提醒对话里答过的要结案
      this.store.addEvent({ at, task, type: 'ask/open', data: { id, code, question, options, ...(rec === null ? {} : { recommend: rec }) } })
      return { id, code, task, question, options, ...(rec === null ? {} : { recommend: rec }), ...(old ? { replaced: old.code } : {}), ...(note ? { note } : {}) }
    })
  }
  private openAsk(code: string): AskRow {
    const ask = this.store.findAskByCode(code)
    if (!ask) throw new ToolInputError(`没有等你定 ${code}`)
    if (ask.state !== 'open') throw new ToolInputError(`${code} 已经结案了（${ask.answer ?? (ask.closed_by === 'replaced' ? `换成了 ${ask.replaced_by}` : '撤回了')}）`)
    return ask
  }
  /** G28：用户已经在卡片上选了、还没发出（10 秒内可以改主意）⇒ 以用户的为准，总管这边先别动。不说他选了什么：还可能改。 */
  private notPending(ask: AskRow, what: string): void {
    if (ask.pending !== null) throw new ToolInputError(`用户刚在卡片上答了 ${ask.code}，答案马上就到，不能${what}。先结束本轮，等答案来了再说。`)
  }
  /** G28：问错了 / 不用问了 ⇒ 撤回。 */
  async askWithdraw(a: Record<string, unknown>) {
    const ask = this.openAsk(str(a, 'code', { required: true, max: 20 })!); const reason = str(a, 'reason', { required: true, max: 200 })!
    this.notPending(ask, '撤回')
    const at = bjtIso(this.clock())
    this.store.closeAsk(ask.id, { answer: reason, by: 'withdrawn', at })
    this.store.addEvent({ at, task: ask.task, type: 'ask/withdrawn', data: { id: ask.id, code: ask.code, reason } })
    return { code: ask.code, id: ask.id, task: ask.task, state: 'withdrawn' }
  }

  /** G14 审稿 SHOULD 7 ③：这件任务还挂着等你定时，给总管的一句提示（用户在对话里答过的要用 master_ask_close 结案）。 */
  openAsksNote(task: string, except?: number): string | undefined {
    const open = this.store.openAsks().filter(q => q.task === task && q.id !== except)
    if (!open.length) return undefined
    return `${task} 还挂着等你定 ${open.map(q => q.code ?? `#${q.id}`).join('、')}：用户要是已经在对话里答了，用 master_ask_close 结案，不然它会一直挂在看板上`
  }

  // ---------------- G14 ⑩ 任务叫法 ----------------
  aliasOf(task: string): string | null { return this.store.getMeta(`alias:${task}`) || null }
  /** 正文里每个有叫法的任务编号，第一次出现（后面还没写叫法的）换成「编号（你叫它：叫法）」。 */
  annotateTasks(text: string): string {
    const aliases = this.store.markMap('alias:')
    if (!aliases.size) return text
    let out = text
    for (const [id, alias] of aliases) {
      if (!alias) continue
      // G14 审稿 SHOULD 4：路径 / 文件名里的编号不改（前面是 / \\ _ .，后面是 . 字母数字 _ / -）；函数式 replace，叫法里的 $ 原样
      const re = new RegExp(`(?<![A-Za-z0-9_./\\\\-])${id.replace(/[-]/g, '\\-')}(?![A-Za-z0-9_./\\\\-])(?!（你叫它)`)
      out = out.replace(re, () => `${id}（你叫它：${alias}）`)
    }
    return out
  }
  /** G14 审稿 SHOULD 7 ⑩：守则里的叫法对照表（只列没结的、有叫法的任务；一件都没有 ⇒ 空串，不占守则）。 */
  aliasTable(): string {
    const rows = this.store.listTasks().filter(t => !TERMINAL_TASK_STATES.has(t.state)).map(t => ({ t, a: this.aliasOf(t.id) })).filter(x => x.a)
    if (!rows.length) return ''
    return ['## 叫法对照（用户给任务起的名字）', '用户说这些名字就是指对应的任务；跟用户说任务时写成「叫法（编号）」，命令和工具参数里只写编号。',
      ...rows.map(x => `- 「${x.a}」= ${x.t.id}（${x.t.title}）`)].join('\n')
  }

  /** G14 审稿 SHOULD 7 ⑩：用户的话里出现叫法（含改名前的旧叫法）⇒ 第一次出现的后面加「（= 编号）」。
   *  只对上一件任务才标；正文里已经写了这个编号不标；旧叫法落在别的任务现在的叫法里面不算（照 Claude Code 看板 T020 find_hits）。只标注，不改路由。 */
  annotateUserAliases(text: string): string {
    const cur = [...this.store.markMap('alias:')].filter(([, v]) => v).map(([task, alias]) => ({ task, alias, current: true }))
    if (!cur.length) return text
    const old = this.store.events({ type: 'task/alias' }).flatMap(e => { try { const d = JSON.parse(e.data); return d.old ? [{ task: String(e.task), alias: String(d.old), current: false }] : [] } catch { return [] } })
      .filter(o => !cur.some(c => c.alias === o.alias))
    // G14 复核：和叫法校验同一套规则（NFKC + 不分大小写）；逐字归一并记下每个归一后的字来自原文第几个字，命中位置映射回原文
    const norm = (x: string) => x.normalize('NFKC').toLowerCase()
    let low = ''; const from: number[] = []
    for (let i = 0; i < text.length; i++) { const n = norm(text[i]!); low += n; for (let k = 0; k < n.length; k++) from.push(i) }
    from.push(text.length)
    const hits = [...cur, ...old].map(x => { const a = norm(x.alias); const j = low.indexOf(a); return { ...x, at: j < 0 ? -1 : from[j]!, endAt: j < 0 ? -1 : from[j + a.length]! } }).filter(x => x.at >= 0)
    const curSpans = hits.filter(h => h.current).map(h => [h.at, h.endAt] as const)
    const kept = hits.filter(h => h.current || !curSpans.some(([s0, e0]) => h.at >= s0 && h.endAt <= e0))
    const tasks = new Set(kept.map(h => h.task))
    if (tasks.size !== 1) return text
    const task = [...tasks][0]!
    if (new RegExp(`(?<![A-Za-z0-9-])${task.replace(/-/g, '\\-')}(?![0-9-])`).test(text)) return text
    const first = kept.filter(h => h.task === task).sort((x, y) => x.at - y.at)[0]!
    const end = first.endAt
    return `${text.slice(0, end)}（= ${task}）${text.slice(end)}`
  }

  /** 看板上改叫法（只有用户能改）。改了 ⇒ 总管和负责成员各收一条 inject；历史只追加（task/alias 事件）。 */
  setAlias(task: string, raw: string): { alias: string; old: string | null } {
    const t = this.requireTask(task)
    const old = this.aliasOf(task)
    const others = [...this.store.markMap('alias:')].filter(([id, v]) => id !== task && v).map(([, v]) => v)
    const alias = validateAlias(raw, others)
    if ((old ?? '') === alias) return { alias, old }
    const at = bjtIso(this.clock())
    this.store.setMark('alias:', task, alias || null)
    this.store.addEvent({ at, task, type: 'task/alias', data: { old, new: alias || null } })
    const text = alias ? `用户在看板上把 ${task}「${t.title}」叫作「${alias}」。以后用户说「${alias}」就是指 ${task}；跟用户说这件任务时写成「${alias}（${task}）」。命令和工具参数里照旧只写编号。`
      : `用户在看板上取消了 ${task} 的叫法${old ? `「${old}」` : ''}，以后照原标题「${t.title}」说。`
    const to = new Set([this.masterId, ...(t.owner && this.roleOf(t.owner) === 'exec' ? [t.owner] : [])])
    for (const id of to) { try { this.systemNotify({ key: `alias:${task}:${at}:${id}`, to: id, task, mode: 'inject', label: '任务叫法', text }) } catch { /* 限频：叫法已存，消息里照样会标注 */ } }
    return { alias, old }
  }

  // ---------------- G14 ⑧ 统计白叫醒 ----------------
  /** 巡检 / 保底真把总管叫醒了：记一笔（同一时刻只记最近一次）。 */
  noteWake(source: 'patrol' | 'schedule', keys: string[]): void {
    this.store.setMeta('wake:pending', JSON.stringify({ at: this.clock(), source, keys }))
  }
  /** G32-1：巡检半路并进了总管正在跑的一轮（或和用户的话一起到）⇒ 不是它叫醒的，这一笔不算。 */
  noteStep(sessionId: string, step: number, messages: Array<{ id?: unknown; source?: { kind?: string } }>): void {
    if (sessionId !== this.masterId || !messages.some(m => String(m?.id).startsWith(`${SOURCE_KIND}:patrol:`))) return
    if (step > 1 || messages.some(m => m?.source?.kind === 'user')) this.store.setMeta('wake:pending', 'null')
  }
  /** 总管这一轮调了哪些工具（入口在 tools/pre-execute 里调）。 */
  noteToolCall(sessionId: string, name: string | undefined): void {
    if (!name || this.roleOf(sessionId) !== 'master') return
    let cur: string[] = []; try { cur = JSON.parse(this.store.getMeta(`turntools:${sessionId}`) || '[]') } catch { /* 坏了就重来 */ }
    if (cur.length < 50) this.store.setMeta(`turntools:${sessionId}`, JSON.stringify([...cur, name]))
  }
  /** 总管一轮结束：这一轮是叫醒之后开始的 ⇒ 只调了只读工具 = noop，否则 = acted。 */
  private closeWake(sessionId: string): void {
    let w: { at: number; source: string; keys: string[] } | undefined
    try { w = JSON.parse(this.store.getMeta('wake:pending') || 'null') ?? undefined } catch { w = undefined }
    const t = this.store.getTurn(sessionId)
    if (!w || !t?.started_ms || t.started_ms < w.at) return
    let tools: string[] = []; try { tools = JSON.parse(this.store.getMeta(`turntools:${sessionId}`) || '[]') } catch { /* 当成没调 */ }
    const outcome = tools.some(x => !WAKE_READONLY_TOOLS.has(x)) ? 'acted' : 'noop'
    this.store.addEvent({ at: bjtIso(this.clock()), session: sessionId, type: 'wake/outcome', data: { source: w.source, keys: w.keys, outcome, tools: [...new Set(tools)] } })
    this.store.setMeta('wake:pending', 'null')
  }
  /** 最近 days 天：按发现种类（key 冒号前那段）数叫醒次数和白叫醒次数，多的在前。 */
  wakeStats(days = 7): Array<{ kind: string; wakes: number; noop: number }> {
    const since = this.clock() - days * 86400_000
    const m = new Map<string, { kind: string; wakes: number; noop: number }>()
    for (const e of this.store.events({ type: 'wake/outcome' })) {
      if (Date.parse(e.at) < since) continue
      let d: { keys?: string[]; outcome?: string } = {}; try { d = JSON.parse(e.data) } catch { continue }
      for (const kind of new Set((d.keys ?? []).map(k => k.split(':')[0]!))) {
        const r = m.get(kind) ?? { kind, wakes: 0, noop: 0 }
        r.wakes++; if (d.outcome === 'noop') r.noop++
        m.set(kind, r)
      }
    }
    return [...m.values()].sort((x, y) => y.wakes - x.wakes)
  }

  // ---------------- G14 ⑤ 到点提醒 ----------------
  /** at：北京时间「YYYY-MM-DD HH:MM」或相对时间「30m / 3h / 2d」（也认 分钟 / 小时 / 天）。 */
  private parseAt(raw: string, now: number): number {
    const t = raw.trim()
    const rel = t.match(/^(\d+)\s*(m|min|分钟|h|小时|d|天)$/i)
    if (rel) return now + Number(rel[1]) * ({ m: 60_000, min: 60_000, 分钟: 60_000, h: 3600_000, 小时: 3600_000, d: 86400_000, 天: 86400_000 } as Record<string, number>)[rel[2]!.toLowerCase()]!
    const abs = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/)
    if (abs) {
      // G14 审稿 SHOULD 6：Date.UTC 会把 02-30 悄悄顺延成 03-02 ⇒ 算完再按北京时间拆回来，和输入逐项对不上就是不存在的时间
      const ms = Date.UTC(Number(abs[1]), Number(abs[2]) - 1, Number(abs[3]), Number(abs[4]) - 8, Number(abs[5]))
      if (bjtStamp(ms) !== `${abs[1]}-${abs[2]}-${abs[3]} ${abs[4]}${abs[5]}`) throw new ToolInputError(`${raw} 这个时间不存在（月 / 日 / 时 / 分超出范围）`)
      return ms
    }
    throw new ToolInputError(`at 看不懂：「${raw}」。写北京时间 2026-11-28 10:00，或 30m / 3h / 2d`)
  }

  async remind(a: Record<string, unknown>, caller: string) {
    const raw = str(a, 'at', { required: true, max: 40 })!
    const text = str(a, 'text', { required: true, max: 500 })!
    const task = str(a, 'task', { pattern: TASK_ID }) ?? null
    const now = this.clock(); const atMs = this.parseAt(raw, now)
    if (atMs <= now) throw new ToolInputError(`${bjtStamp(atMs)} 已经过去了，提醒要挂在以后`)
    const id = this.store.addReminder({ task, at: bjtIso(atMs), at_ms: atMs, text, created_by: caller, created_at: bjtIso(now) })
    this.store.addEvent({ at: bjtIso(now), task, session: caller, type: 'reminder/set', data: { id, at: bjtIso(atMs), text } })
    return { id, at: bjtStamp(atMs), state: 'pending', ...(task ? { task } : {}) }
  }

  async reminderList() {
    const all = this.store.reminders()
    const show = [...all.filter(r => r.state !== 'pending').slice(-10), ...all.filter(r => r.state === 'pending')].sort((x, y) => x.id - y.id)
    return { reminders: show.map(r => ({ id: r.id, at: bjtStamp(r.at_ms), state: r.state, text: r.text, ...(r.task ? { task: r.task } : {}) })) }
  }

  async remindCancel(a: Record<string, unknown>) {
    const id = Number(a.id)
    const r = Number.isInteger(id) ? this.store.getReminder(id) : undefined
    if (!r) throw new ToolInputError(`没有提醒 #${a.id}`)
    if (r.state !== 'pending') throw new ToolInputError(`提醒 #${id} 已经是 ${r.state === 'done' ? '到点发过了' : '取消了'}`)
    this.store.setReminderState(id, 'cancelled', bjtIso(this.clock()))
    return { id, state: 'cancelled' }
  }

  /** 心跳里调：到点的提醒投给总管（插话，会叫醒）；实例没开 / 暂停中错过的，补投并写明晚了多久。投不出去（限频）留到下次。 */
  fireReminders(): number {
    const now = this.clock(); let n = 0
    for (const r of this.store.reminders('pending')) {
      if (r.at_ms > now) break
      const late = now - r.at_ms > 5 * 60_000 ? `（原定 ${bjtStamp(r.at_ms)}，晚了 ${Math.round((now - r.at_ms) / 60_000)} 分钟：实例没开或项目暂停中）` : ''
      try {
        this.systemNotify({ key: `reminder:${r.id}`, to: this.masterId, label: '到点提醒', ...(r.task ? { task: r.task } : {}),
          text: `到点提醒 #${r.id}${r.task ? `（${r.task}）` : ''}：${r.text}\n（这是你 ${bjtStamp(Date.parse(r.created_at))} 用 master_remind 挂的${late ? `；${late.slice(1, -1)}` : ''}）` })
      } catch { continue }
      this.store.setReminderState(r.id, 'done', bjtIso(now)); n++
    }
    return n
  }

  /** G14 ③d（T005 待评估第 5 项）：在对话里答过的等你定由总管结案。 */
  async askClose(a: Record<string, unknown>) {
    const code = str(a, 'code', { required: true, max: 20 })!
    const answer = str(a, 'answer', { required: true, max: 500 })!
    const ask = this.openAsk(code)
    this.notPending(ask, '替他结案')
    const at = bjtIso(this.clock())
    this.store.closeAsk(ask.id, { answer, by: 'master', at })
    this.store.addEvent({ at, task: ask.task, type: 'ask/answered', data: { id: ask.id, answer, to: this.masterId, via: 'conversation' } })
    return { code, id: ask.id, task: ask.task, state: 'answered' }
  }

  async report(a: Record<string, unknown>, caller: string) {
    const task = str(a, 'task', { required: true, pattern: TASK_ID })!
    const state = str(a, 'state', { required: true }) as ReportState
    if (!REPORT_STATES.includes(state)) throw new ToolInputError(`state 只能是：${REPORT_STATES.join('、')}`)
    const action = str(a, 'action', { required: true, max: 200 })!
    const ask = str(a, 'ask', { max: 300 })
    const body = str(a, 'body') ?? ''
    if (this.roleOf(caller) !== 'exec') throw new ToolInputError(`${caller} 不是花名册里在用的执行会话（可能已被总管关闭），不能回报`)
    const cur = this.requireTask(task)
    if (cur.owner !== caller) throw new ToolInputError(`${task} 不是派给你（${caller}）的，负责人是 ${cur.owner}`)
    const gate = normGate(str(a, 'gate', { max: 40 })) ?? cur.gate
    const now = this.clock(); const at = bjtIso(now)
    const line = `[${task}] 状态=${state} ｜时间：${bjtStamp(now)} ｜当前动作：${action}${ask ? ` ｜要你定：${ask}` : ''}`
    // 状态机单向：已结案的任务，回报照记（事件 + 任务书），但不改状态；给总管的提示标成「迟到回报」，不唤醒
    const closed = TERMINAL_TASK_STATES.has(cur.state)
    const taskState = closed ? cur.state : ({ 进展: '进行中', 等待: '等待', 受阻: '受阻', 失败: '失败', 就绪: '待验收', 完成: cur.kind === 'light' ? '完成' : '待验收' } as const)[state]
    const quiet = closed || state === '进展' || state === '等待'
    const lateNote = closed ? `【已结案任务的迟到回报：${task} 已是「${cur.state}」，这条回报不改任务状态】\n` : ''
    const result = this.store.tx(() => {
      const r = this.enqueue({ key: `report:${task}:${state}:${hash(action + '\n' + (ask ?? '') + '\n' + body)}`, from: caller, to: this.masterId, task, mode: quiet ? 'inject' : 'steer',
        text: `${lateNote}${body ? `${line}\n${clipBody(body)}` : line}${!closed && cur.kind === 'light' && state === '完成' ? `\n\n【轻任务 ${task} 已按「完成」结案。你核对完产物后用 master_review 记一笔（通过 / 打回），看板时间线上才看得到验收】` : ''}`, summary: closed ? `迟到回报 ${line}` : line, label: closed ? '已结案任务的迟到回报' : '回报' })
      if (r.status === 'queued') {
        if (!closed) this.store.updateTask(task, { state: taskState, gate: this.taskGateFor(task, cur.gate, gate) }, at)
        this.store.addEvent({ at, task, session: caller, type: closed ? 'task/late-report' : 'task/report', data: { state, gate, line, body, ...(closed ? { taskState: cur.state } : {}) } })
      }
      return r
    })
    this.store.setLastReport(caller, now)
    if (result.status === 'queued') this.appendSpec(task, 'report', `${closed ? '- （迟到回报，不改状态）' + line.slice(0) : `- ${line}`}${body ? `\n${body.split('\n').map(l => '  ' + l).join('\n')}` : ''}`)
    this.renderBoard()
    return { line, taskState, ...(closed ? { late: true, note: `${task} 已结案（${cur.state}），这条回报已记录但不改状态` } : {}), ...result }
  }

  /**
   * 回报里的闸门不能把任务拉回上一闸。
   * 派活（master_dispatch）和验收（master_review）才推进闸门；成员回报只是「我停在哪个闸门」，
   * 报旧闸门（补做上一闸、串台）不该把任务书的当前闸门退回去——退回去了看板会显示错的当前闸门，
   * 下一次验收也会记到错的闸门上。
   * 闸门编号按任务书里的定义顺序比；没定义闸门的任务（轻任务）按原样记。
   */
  private taskGateFor(task: string, current: string | null | undefined, reported: string | null | undefined): string | null | undefined {
    if (!reported) return current ?? null
    if (!current || current === reported) return reported
    const defs = this.store.gatesFor(task)
    if (!defs.length) return reported
    const order = defs.map(d => d.gate)
    const cur = order.indexOf(current)
    const rep = order.indexOf(reported)
    // 报的是已定义过的旧闸门 ⇒ 不动当前闸门；其余（当前闸门没定义 / 报的是新闸门）照记
    if (cur >= 0 && rep >= 0 && rep < cur) return current
    return reported
  }

  private requireTask(task: string): TaskRow {
    const t = this.store.getTask(task)
    if (!t) throw new ToolInputError(`没有任务 ${task}`)
    return t
  }

  // ---------------- 轮次、空闲兜底（落库，DSH 重启后不漏）----------------
  /** 一轮的标识：会话 + 这一轮开始的时间（devlog「一次请求一条」用）。 */
  turnKey(sessionId: string): string | undefined {
    const t = this.store.getTurn(sessionId)
    return t?.started_ms ? `${sessionId}:${t.started_ms}` : undefined
  }
  activeTasks(sessionId: string): TaskRow[] {
    return this.store.listTasks().filter(t => t.owner === sessionId && ACTIVE_TASK_STATES.has(t.state))
  }

  /** G11-1 消息直送开着吗（配置 directToMember，默认开）。 */
  get directEnabled(): boolean { return this.opts.directToMember !== false }
  /** G11-1：这一轮是用户开的吗（onStatus running / onUserMessage 两边谁后到谁记）。 */
  private isUserTurn(sessionId: string, started: number): boolean {
    return this.store.getMeta(`userturn:${sessionId}`) === String(started)
  }

  /** DSH 的 agent/status 事件进来。执行会话一轮结束却没回报 → 宽限期后提醒总管。 */
  onStatus(sessionId: string, status: 'running' | 'idle'): void {
    const role = this.roleOf(sessionId)
    if (!role) return
    const now = this.clock()
    if (status === 'running') {
      this.store.setTurnStart(sessionId, now)
      const u = Number(this.store.getMeta(`usermsg:${sessionId}`) || NaN)
      if (role === 'exec' && now - u >= 0 && now - u <= USER_TURN_WINDOW_MS) this.store.setMeta(`userturn:${sessionId}`, String(now))
      // 一条用户消息只认领一轮：开始跑了就用掉（g2-flow 回归：用户说完、10 秒内派活开的一轮被误当成用户开的，空闲提醒没了）
      if (role === 'exec') this.store.setMeta(`usermsg:${sessionId}`, '')
      if (role === 'master') this.store.setMeta(`turntools:${sessionId}`, '[]')
      return
    }
    if (role === 'master') { this.closeWake(sessionId); return }
    if (role !== 'exec') return
    const t = this.store.getTurn(sessionId)
    if (!t?.started_ms) return
    // G11-1：记下这一轮结束的时间（巡检判「直接对话 30 分钟没回」）；用户开的那一轮，看成员的回答里有没有「改了结论」
    this.store.setMeta(`turnend:${sessionId}`, String(now))
    if (this.isUserTurn(sessionId, t.started_ms)) void this.noteDirectReply(sessionId)
    if ((t.last_report_ms ?? -1) >= t.started_ms) return
    if (!this.activeTasks(sessionId).length) return
    this.scheduleIdleCheck(sessionId, t.started_ms, this.opts.idleGraceMs)
  }

  private scheduleIdleCheck(sessionId: string, started: number, ms: number): void {
    const cancel = this.timer(() => { this.timers.delete(cancel); void this.idleCheck(sessionId, started) }, ms)
    this.timers.add(cancel)
  }

  /** 插件启动（含 DSH 重启）时：库里有「开了一轮、还没回报」的执行会话 → 重新排一次兜底检查。 */
  recover(): number {
    let n = 0
    for (const t of this.store.listTurns()) {
      if (this.roleOf(t.session) !== 'exec' || !t.started_ms) continue
      if ((t.last_report_ms ?? -1) >= t.started_ms) continue
      if (!this.activeTasks(t.session).length) continue
      this.scheduleIdleCheck(t.session, t.started_ms, this.opts.idleGraceMs); n++
    }
    return n
  }

  private async idleCheck(sessionId: string, started: number): Promise<void> {
    if (this.port.status(sessionId) === 'running') return
    // G8 / G27：项目暂停中、全部停下时不提醒总管（不叫醒模型）；记一笔，看得出是被挡掉的
    if (isQuiet(this.store)) { this.store.addEvent({ at: bjtIso(this.clock()), session: sessionId, type: 'reminder/paused', data: { started } }); return }
    const t = this.store.getTurn(sessionId)
    if (!t || t.started_ms !== started) return // 之后又开了新一轮，交给那一轮判断
    if ((t.last_report_ms ?? -1) >= started) return
    const active = this.activeTasks(sessionId)
    if (!active.length) return
    // G11-1：用户直接在成员会话里开的这一轮（追问、闲聊），成员没回报是正常的 ⇒ 不叫醒总管；要紧的由巡检「直接对话」报
    if (this.directEnabled && this.isUserTurn(sessionId, started)) {
      this.store.addEvent({ at: bjtIso(this.clock()), session: sessionId, task: active[0]!.id, type: 'reminder/user-turn', data: { started } })
      return
    }
    const last = ((await this.port.lastAssistantText(sessionId)) ?? '（没有文字输出）').slice(0, 600)
    const text = `${sessionId} 一轮结束了，但没有用 master_report 回报（在途任务：${active.map(t => `${t.id}[${t.state}]`).join('、')}）。它最后说：\n${last}`
    try {
      this.enqueue({ key: `idle:${sessionId}:${started}`, from: SYSTEM_ID, to: this.masterId, task: active[0]!.id, mode: 'steer', text, label: '空闲提醒' })
    } catch { /* 限频等：下一轮再说 */ }
  }

  // ---------------- 用户直接对执行会话说话 / 压缩后提醒 ----------------
  /** 用户直接在执行会话里说话，而它有在途任务 → 告诉总管一声（T003 教训：用户叫停而总管不知道）。 */
  onUserMessage(sessionId: string, messageId: string, text: string): void {
    const row = this.store.getSession(sessionId)
    if (row?.role === 'exec' && this.directEnabled) {
      // G11-1：记下来给巡检「直接对话」用（已关闭的会话也记：要报「已不归总管管」）
      const now = this.clock()
      this.store.addEvent({ at: bjtIso(now), session: sessionId, task: this.activeTasks(sessionId)[0]?.id ?? null, type: 'user/direct', data: { msg: messageId, ms: now, text: text.slice(0, 300) } })
      this.store.setMeta(`usermsg:${sessionId}`, String(now))
      // 宿主先报「开始跑」、后报用户消息的情况：这一轮刚开始、上一轮已经结束 ⇒ 也算用户开的
      const t = this.store.getTurn(sessionId)
      const end = Number(this.store.getMeta(`turnend:${sessionId}`) ?? 0)
      if (t?.started_ms && now - t.started_ms >= 0 && now - t.started_ms <= USER_TURN_WINDOW_MS && end < t.started_ms) {
        this.store.setMeta(`userturn:${sessionId}`, String(t.started_ms))
        this.store.setMeta(`usermsg:${sessionId}`, '') // 已经认领了这一轮，别再给下一轮用
      }
    }
    if (this.roleOf(sessionId) !== 'exec') return
    const active = this.activeTasks(sessionId)
    if (!active.length) return
    try {
      this.enqueue({ key: `userdirect:${messageId}`, from: SYSTEM_ID, to: this.masterId, task: active[0]!.id, mode: 'inject', label: '用户直接指示',
        text: `用户直接在 ${sessionId} 里说了话（在途任务：${active.map(t => t.id).join('、')}）。如果它改变了在途任务（叫停、改范围、改方向），按新情况调整：\n${text.slice(0, 1500)}` })
    } catch { /* 限频 */ }
  }
  /**
   * G11-1：接下来这一轮算用户开的（看板「回答等你定」直投成员时用：答案是用户给的，成员接着干、不回报也不叫醒总管）。
   * 和用户直接说话走同一个时间窗：USER_TURN_WINDOW_MS 内开始跑的那一轮。
   */
  markUserOpened(sessionId: string): void {
    if (this.directEnabled) this.store.setMeta(`usermsg:${sessionId}`, String(this.clock()))
  }
  /** G11-1：用户开的那一轮结束，成员的回答里写了「改了结论」⇒ 记一笔，巡检报给总管。 */
  private async noteDirectReply(sessionId: string): Promise<void> {
    try {
      const text = (await this.port.lastAssistantText(sessionId)) ?? ''
      if (!/改了结论/.test(text)) return
      const last = this.store.events({ session: sessionId, type: 'user/direct', limit: 1 })[0]
      const msg = last ? JSON.parse(last.data).msg : null
      this.store.addEvent({ at: bjtIso(this.clock()), session: sessionId, task: last?.task ?? null, type: 'user/direct-changed', data: { msg, excerpt: text.slice(0, 300) } })
    } catch { /* 读不到最后一句：不影响别的 */ }
  }
  /** 会话刚被压缩：提醒它先读手册、任务书、回忆相关前情。 */
  onCompaction(sessionId: string, marker: string): void {
    const role = this.roleOf(sessionId)
    if (!role) return
    const row = this.store.getSession(sessionId)!
    const hbRel = this.handbookFile(sessionId, row.handbook)
    const hb = this.opts.mem ? this.opts.mem.docs.abs(hbRel) : row.handbook ?? '（无）'
    // G14 ④：不只给路径，直接把库里的现状带进去（照 Claude Code 版压缩后读回「当前在途」）。总管看整个项目没结的任务，成员只看自己的
    const tasks = role === 'master' ? this.store.listTasks().filter(t => !TERMINAL_TASK_STATES.has(t.state)) : this.activeTasks(sessionId)
    const specs = tasks.map(t => { const sp = this.spec(t.id); return sp && this.opts.mem ? `${t.id}：${this.opts.mem.docs.abs(sp.file)}` : '' }).filter(Boolean)
    const brief = this.compactBrief(sessionId, role, tasks, hbRel)
    const cut = brief.length > COMPACT_BRIEF_MAX ? `${brief.slice(0, COMPACT_BRIEF_MAX)}…\n（上面超过 ${COMPACT_BRIEF_MAX} 字已截断，全文见下面的手册和任务书）` : brief
    try {
      this.enqueue({ key: `compact:${sessionId}:${marker}`, from: SYSTEM_ID, to: sessionId, mode: 'inject', label: '压缩后提醒',
        text: [`你刚被压缩过（摘要是有损的）。下面是插件按库里的状态给你的现状，先看这些再接着干：`, '', cut || '（没有在途任务，手册「标准做法」也还是空的）', '',
          `要细节时：① 专题手册全文 ${hb}；② ${specs.length ? `任务书：${specs.join('、')}` : '确认有没有在途任务（master_sessions / 任务书）'}；③ 对要动的地方 devlog_recall 一下。`].join('\n') })
    } catch { /* 限频 */ }
  }

  /** G14 ④：压缩后提醒里的现状：在途任务（目标、闸门、负责、最后一次回报）、还没答的等你定、手册「标准做法」原文。 */
  private compactBrief(sessionId: string, role: string, tasks: TaskRow[], hbRel: string): string {
    const out: string[] = []
    if (tasks.length) {
      out.push('【在途任务】')
      for (const t of tasks) {
        const goal = this.spec(t.id)?.body?.['目标']?.replace(/\s+/g, ' ').slice(0, 150)
        out.push(`- ${t.id}「${t.title}」［${t.state}${t.gate ? ` · 闸门 ${t.gate}` : ''} · 负责 ${t.owner}］${goal ? `目标：${goal}` : ''}`)
        const last = this.store.events({ task: t.id, type: 'task/report' }).at(-1)
        if (last) { try { out.push(`  最后回报：${String(JSON.parse(last.data).line ?? '')}`) } catch { /* 坏数据就不列 */ } }
      }
    }
    const ids = new Set(tasks.map(t => t.id))
    const asks = this.store.openAsks().filter(a => role === 'master' || ids.has(a.task))
    if (asks.length) out.push('【还没答的等你定】', ...asks.map(a => `- ${a.code ?? `#${a.id}`}（${a.task}）${a.question}`), ...(role === 'master' ? ['（用户已经在对话里答过的，用 master_ask_close 结案）'] : []))
    const hbText = this.opts.mem?.docs.read(hbRel)
    const std = hbText?.match(/\n## 标准做法\n([\s\S]*?)(?=\n## |$)/)?.[1]?.trim()
    if (std) out.push('【你的手册 · 标准做法】', std)
    return out.join('\n')
  }

  // ---------------- 任务书、手册、任务板（受管 markdown）----------------
  spec(task: string): SpecMeta | undefined {
    const v = this.store.getMeta(`spec:${task}`)
    return v ? JSON.parse(v) : undefined
  }

  async specWrite(a: Record<string, unknown>, caller: string) {
    const mem = this.opts.mem
    if (!mem) throw new ToolInputError('没有记忆层，不能写任务书')
    const task = str(a, 'task', { required: true, pattern: /^T\d{3,}$/, hint: '重任务 T 编号' })!
    const title = str(a, 'title', { required: true, max: 120 })!
    const expected = str(a, 'expected', { required: true, max: 120 })!
    const output = str(a, 'output', { required: true })!
    if (!path.isAbsolute(output)) throw new ToolInputError('output（产物目录）要写绝对路径')
    const resume = str(a, 'resume', { required: true })!
    const body: Record<string, string> = {}
    for (const k of SPEC_SECTIONS) body[k] = str(a, k, { required: true })!
    const gates = parseGates(a.gates)
    const now = this.clock()
    const start = str(a, 'start') ?? bjtStamp(now)
    const file = `tasks/${task}.md`
    const prev = this.spec(task)
    const old = mem.docs.read(file)
    // 一次性迁移：G4 之前写的任务书（meta 里没有正文）回报只存在文件里 ⇒ 把旧文件的两节导成 spec/line 事件，之后不再读文件
    if (prev && !prev.body && old) for (const where of ['report', 'review'] as const) {
      const m = old.match(new RegExp(`\n## ${where === 'report' ? '执行回报' : '验收记录'}\n([\\s\\S]*?)(?=\n## (执行回报|验收记录)\n|$)`))
      const t = m?.[1]?.trim(); if (t) this.store.addEvent({ at: bjtIso(now), task, session: caller, type: 'spec/line', data: { where, text: t, migrated: true } })
    }
    const meta: SpecMeta = { file, title, expected, output, resume, start, writtenAt: bjtStamp(now), caller, body }
    this.store.setMeta(`spec:${task}`, JSON.stringify(meta))
    this.store.setGates(task, gates, bjtIso(now))
    this.store.addEvent({ at: bjtIso(now), task, session: caller, type: old ? 'spec/rewritten' : 'spec/written', data: { file } })
    this.renderSpec(task)
    this.renderBoard()
    return { task, file: mem.docs.abs(file) }
  }

  /** 任务书整份从库里渲染：正文在 meta、回报 / 验收是只追加的 spec/line 事件。不从 Markdown 里读回任何状态。 */
  private renderSpec(task: string): void {
    const mem = this.opts.mem; const sp = this.spec(task)
    if (!mem || !sp?.body) return
    const gates = this.store.gatesFor(task)
    const lines = (where: string) => this.store.events({ task, type: 'spec/line' }).map(e => JSON.parse(e.data)).filter(d => d.where === where).map(d => escapeHeadings(String(d.text)))
    const content = [`# ${task} ${sp.title}`, '', `- 开始：${sp.start}`, `- 预计耗时：${sp.expected}`, `- 产物目录：${sp.output}`, `- 续跑方式：${sp.resume}`, `- 写于：${sp.writtenAt}（${sp.caller}）`, '',
      ...SPEC_SECTIONS.flatMap(k => [`## ${k}`, '', escapeHeadings(sp.body![k] ?? ''), '']),
      ...(gates.length ? ['## 闸门', '', ...gates.flatMap(g => [`### ${g.gate} — ${g.title}`, `- 产物：${g.produces ? escapeHeadings(g.produces) : '（验收时补）'}`, ''])] : []), '## 执行回报', '', lines('report').join('\n'), '', '## 验收记录', '', lines('review').join('\n'), ''].join('\n').replace(/\n{3,}/g, '\n\n')
    mem.docs.write(sp.file, content, 'task')
  }

  private appendSpec(task: string, where: 'report' | 'review', text: string): void {
    const mem = this.opts.mem; const sp = this.spec(task)
    if (!mem || !sp) return
    if (sp.body) { this.store.addEvent({ at: bjtIso(this.clock()), task, type: 'spec/line', data: { where, text } }); this.renderSpec(task); return }
    // 旧格式任务书（G4 之前、还没重写过）：照旧追加到文件
    const cur = mem.docs.read(sp.file) ?? ''
    const m = where === 'report' ? cur.match(/\n## 执行回报\n([\s\S]*?)\n## 验收记录/) : undefined
    const next = m
      ? cur.replace(m[0], `\n## 执行回报\n\n${[m[1]!.trim(), text].filter(Boolean).join('\n')}\n\n## 验收记录`)
      : `${cur.replace(/\n*$/, '\n')}${cur.match(/## 验收记录\n*$/) ? '\n' : ''}${text}\n`
    mem.docs.write(sp.file, next, 'task')
  }

  handbookFile(sessionId: string, configured?: string | null): string {
    return configured && !path.isAbsolute(configured) ? configured : `handbooks/${sessionId}.md`
  }

  /** 手册骨架：建会话时就有（G3 真模型试用：守则让先读手册，文件却要等第一次 handbook_add 才出现）。已有就不动。 */
  ensureHandbook(sessionId: string): void {
    const mem = this.opts.mem; const row = this.store.getSession(sessionId)
    if (!mem || !row) return
    const file = this.handbookFile(sessionId, row.handbook)
    if (mem.docs.read(file) !== undefined) return
    mem.docs.write(file, this.handbookSkeleton(sessionId, row.title), 'handbook')
  }
  private handbookSkeleton(sessionId: string, title: string): string {
    return [`# ${sessionId} 专题经验手册`, '', `> 负责：${title}`, '> 每条 = 一句话结论 + 出处，不写流水账。', `> 最近更新：${bjtStamp(this.clock())}（建会话时生成）`, '',
      ...HANDBOOK_SECTIONS.flatMap(k => [`## ${k}`, '']), ''].join('\n')
  }

  async handbookAdd(a: Record<string, unknown>, caller: string) {
    const mem = this.opts.mem
    if (!mem) throw new ToolInputError('没有记忆层，不能写手册')
    const section = str(a, 'section', { required: true }) as (typeof HANDBOOK_SECTIONS)[number]
    if (!HANDBOOK_SECTIONS.includes(section)) throw new ToolInputError(`section 只能是：${HANDBOOK_SECTIONS.join('、')}`)
    const line = str(a, 'line', { required: true, max: 200 })!
    if (line.includes('\n')) throw new ToolInputError('一条经验一行')
    const source = str(a, 'source', { required: true, max: 200 })!
    const row = this.store.getSession(caller)!
    const file = this.handbookFile(caller, row.handbook)
    const now = bjtStamp(this.clock())
    let cur = mem.docs.read(file) ?? this.handbookSkeleton(caller, row.title)
    cur = cur.replace(/> 最近更新：.*/, `> 最近更新：${now}`)
    const header = `## ${section}\n`
    const entry = `- ${line} —— 出处 ${source}`
    const i = cur.indexOf(header)
    if (i < 0) cur = `${cur.replace(/\n*$/, '\n')}\n${header}\n${entry}\n`
    else {
      const after = cur.indexOf('\n## ', i + header.length)
      const end = after < 0 ? cur.length : after + 1
      const body = cur.slice(i + header.length, end).trim()
      cur = `${cur.slice(0, i)}${header}\n${[body, entry].filter(Boolean).join('\n')}\n\n${cur.slice(end).replace(/^\n+/, '')}`
    }
    mem.docs.write(file, cur, 'handbook')
    this.store.addEvent({ at: bjtIso(this.clock()), session: caller, type: 'handbook/add', data: { file, section, line } })
    return { file: mem.docs.abs(file), section, line }
  }

  /** 任务板（只读视图）：真实来源是库。 */
  renderBoard(): void {
    const mem = this.opts.mem
    if (!mem) return
    const tasks = this.store.listTasks()
    const sessions = this.store.listSessions()
    const lines = ['# 任务板', '', `由 dsh-master 插件生成，只读（真实来源是状态库）。更新：${bjtStamp(this.clock())}`, '',
      '## 重任务', '', '| 任务 | 负责 | 状态 | 闸门 | 标题 | 任务书 |', '|---|---|---|---|---|---|',
      ...tasks.filter(t => t.kind === 'heavy').map(t => `| ${t.id} | ${t.owner} | ${t.state} | ${t.gate ?? ''} | ${t.title} | ${this.spec(t.id) ? `tasks/${t.id}.md` : ''} |`), '',
      '## 轻任务', '', '| 任务 | 负责 | 状态 | 标题 |', '|---|---|---|---|',
      ...tasks.filter(t => t.kind === 'light').map(t => `| ${t.id} | ${t.owner} | ${t.state} | ${t.title} |`), '',
      '## 会话', '', '| 会话 | 角色 | 状态 | 工作目录 |', '|---|---|---|---|',
      ...sessions.map(x => `| ${x.id} | ${x.role} | ${x.status} | ${x.cwd} |`), '',
      '## 等你定', '', ...this.store.openAsks().map(q => `- #${q.id}（${q.task}）${q.question}`), '']
    mem.docs.write('board.md', lines.join('\n'), 'board')
  }

  /**
   * 插件内部发的系统消息（巡检、重活结束等）。
   * G32-1：没写 mode 的，发给总管用插话（忙时并进它当前这一轮，空闲照样叫醒），发给成员照旧排队（是下一件事，不插进手上这件）。
   * 宿主每开一轮只从队列取一条：发给总管的也排队的话，它忙一阵就要一条一轮地重看早就知道的回报。
   */
  systemNotify(input: { key: string; to: string; text: string; label: string; task?: string | null; mode?: 'followup' | 'inject' }): void {
    this.enqueue({ key: input.key, from: SYSTEM_ID, to: input.to, task: input.task ?? null, mode: input.mode ?? (input.to === this.masterId ? 'steer' : 'followup'), text: input.text, label: input.label })
  }

  /** 用户在看板上把任务标完成 / 取消（终态）。通知总管（不唤醒）和负责的执行会话。 */
  userCloseTask(task: string, to: '完成' | '取消', note?: string): { task: string; state: string } {
    const cur = this.requireTask(task)
    if (TERMINAL_TASK_STATES.has(cur.state)) throw new ToolInputError(`${task} 已经是「${cur.state}」`)
    const now = this.clock(); const at = bjtIso(now)
    this.store.tx(() => {
      this.store.updateTask(task, { state: to }, at)
      this.store.addEvent({ at, task, session: cur.owner, type: to === '完成' ? 'task/user-done' : 'task/user-cancel', data: { by: 'user', note: note ?? null } })
    })
    const why = note ? `（用户说明：${note}）` : ''
    try { this.systemNotify({ key: `user-${to}:${task}:${now}`, to: this.masterId, task, mode: 'inject', label: '看板操作', text: `用户在看板把 ${task} 标为「${to}」${why}。` }) } catch { /* 限频 */ }
    try {
      this.systemNotify({ key: `user-${to}-owner:${task}:${now}`, to: cur.owner, task, mode: to === '取消' ? 'followup' : 'inject', label: '看板操作',
        text: to === '取消' ? `用户在看板取消了 ${task}${why}：停下手上与它有关的工作，不用再回报这个任务。` : `用户在看板把 ${task} 标为完成${why}。` })
    } catch { /* 限频 */ }
    this.renderBoard()
    return { task, state: to }
  }

  // ---------------- 重活 ----------------
  async heavyRun(a: Record<string, unknown>, caller: string) {
    if (!this.opts.heavy) throw new ToolInputError('heavy_run 没有启用')
    const label = str(a, 'label', { required: true, max: 60 })!
    const command = str(a, 'command', { required: true, max: 4000 })!
    const minFreeGb = typeof a.min_free_gb === 'number' && a.min_free_gb > 0 ? a.min_free_gb : 4
    const row = this.store.getSession(caller)!
    return this.opts.heavy.submit({ session: caller, label, command, cwd: row.cwd, minFreeGb })
  }

  /** G14 ③：成员只能取消自己提交的；总管能取消本项目花名册里的会话提交的（全局队列里别的项目的活不归它管）。 */
  async heavyCancel(a: Record<string, unknown>, caller: string) {
    const h = this.opts.heavy
    if (!h?.cancel || !h.job) throw new ToolInputError('heavy_cancel 没有启用')
    const id = Number(a.id)
    if (!Number.isInteger(id) || id <= 0) throw new ToolInputError('id 要写 heavy_run 返回的数字编号')
    const j = h.job(id)
    if (!j) throw new ToolInputError(`没有重活 #${id}`)
    const role = this.roleOf(caller)
    if (role !== 'master' && j.session !== caller) throw new ToolInputError(`重活 #${id} 是 ${j.session} 提交的，你只能取消自己提交的`)
    if (role === 'master' && !this.store.getSession(j.session)) throw new ToolInputError(`重活 #${id} 是 ${j.session} 提交的，不是本项目的成员，不归你管`)
    try { return h.cancel(id, caller) } catch (e) { throw new ToolInputError(String((e as Error).message ?? e)) }
  }

  /** G14 ① ④：本项目成员的重活 + 插件读到的可用内存和口径。 */
  async heavyStatus(_caller: string) {
    const h = this.opts.heavy
    if (!h?.jobs || !h.memory) throw new ToolInputError('heavy_status 没有启用')
    const now = this.clock()
    const mine = h.jobs().filter(j => this.store.getSession(j.session))
    const live = mine.filter(j => j.state === 'queued' || j.state === 'running')
    const recent = mine.filter(j => j.state !== 'queued' && j.state !== 'running').slice(-10)
    const mins = (iso: string | null) => iso ? Math.max(0, Math.round((now - Date.parse(iso)) / 60_000)) : null
    return { ...h.memory(), jobs: [...recent, ...live].sort((x, y) => x.id - y.id).map(j => ({ id: j.id, label: j.label, session: j.session, min_free_gb: j.min_free_gb, state: j.state,
      ...(j.state === 'queued' ? { queued_min: mins(j.created_at) } : {}), ...(j.state === 'running' ? { running_min: mins(j.started_at) } : {}) })) }
  }

  /** 面板 / 调试用的只读快照。 */
  snapshot() {
    return {
      now: bjtIso(this.clock()),
      sessions: this.sessions(),
      tasks: this.store.listTasks(),
      asks: this.store.openAsks(),
      deliveries: { pending: this.store.deliveriesByState('pending').length, error: this.store.deliveriesByState('error').map(d => ({ key: d.key, to: d.to_id, error: d.last_error })) },
      messages: this.store.recentMessages(30).map(m => ({ at: m.at, key: m.key, from: m.from_id, to: m.to_id, task: m.task, mode: m.mode, text: m.text.slice(0, 400) })),
      events: this.store.events({ limit: 40 }),
    }
  }
}

/** G6-4：wt 是不是 root 这个仓库的 git worktree（git 公共目录相同，且 wt 本身是一个工作树的根）。 */
export function sameRepoWorktree(wt: string, root: string): boolean {
  try {
    const common = (d: string) => path.resolve(d, execFileSync('git', ['-C', d, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim())
    const top = execFileSync('git', ['-C', wt, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
    // G16：Windows 上用 realpathSync.native（展开 8.3 短名，比如 RUNNER~1）并且不分大小写；别的平台照旧
    const real = process.platform === 'win32' ? (p: string) => fs.realpathSync.native(p).toLowerCase() : (p: string) => fs.realpathSync(p)
    return real(top) === real(wt) && real(common(wt)) === real(common(root))
  } catch { return false }
}
