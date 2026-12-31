/**
 * dsh-master 插件入口（宿主端）。
 * 状态目录默认 $DSH_HOME/dsh-master/：master.db、memory.db、docs/（git 仓库，插件不 commit）、backups/、heavy/、.lock、projects.db、projects/<项目>/。
 *
 * G6-2 起按「单元」运行：
 * - 旧单元（legacy）：状态目录里的 master.db / memory.db / docs/，总管 master，成员 exec-<名字>。没有开张任何项目时只有它，行为和以前完全一样。
 * - 项目单元：projects.db 里登记的每个项目一个（运行库 projects/<项目>/，文档 <项目根>/.dsh-master/docs/，总管 = 开张时的那个会话，成员 <项目>.<名字>）。
 * - 工具、系统提示、每步前处理、会话事件、投递、巡检都按会话所属的单元走；守卫、重活队列、等你点是全局的。
 * - 开张：在某个目录里用「dsh-master 总管」预设新建会话 ⇒ session/created 里认出来 ⇒ 登记项目、写 .git/info/exclude 和 owner 文件、把这个会话设为项目总管。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { MemoryLayer } from 'dsh-master-devlog'
import { Store } from './store.ts'
import { Delivery, SOURCE_KIND, messageIdOf } from './delivery.ts'
import { Core, ToolInputError, TERMINAL_TASK_STATES, MASTER_ID, type ToolSpec } from './core.ts'
import { DshPorts, PRESET_IDS } from './dsh-port.ts'
import { toolOutput } from './tool-output.ts'
import { pausedInfo, setPaused } from './pause.ts'
import { stoppedInfo, setStopped, isQuiet, installStopGate, rosterOwner, cancelAll, wake, inboxRows, restore, settleHeld, wakes, ForegroundCalls } from './stop.ts'
import { resolveLegacyMode, masterPresetOf, stillSelected, type LegacyMode } from './release-defaults.ts'
import { checkCall, fileToolTargets } from './guard.ts'
import { denyText, fsConflict, CONFLICT_HINT, rel as relPath } from './claims.ts'
import { waitService } from './services.ts'
import { tryStateLock, takeoverReasonText } from './lock.ts'
import { applyLocked } from './locked-mode.ts'
import { systemClock, bjtIso, bjtStamp } from './time.ts'
import { rolePrompt, pausedSection, CONTINUE_TEXT } from './prompts.ts'
import { Patrol } from './patrol.ts'
import { Dream, DREAM_LIMITS } from './dream.ts'
import { HeavyQueue, LOG_READ_HINT } from './heavy.ts'
import { FilePushGate, topicPriors, scheduleStep, isSafetyNetDelivery } from './recall-push.ts'
import { PanelService, ANSWER_UNDO_MS, PanelError } from './panel-service.ts'
import { validateAction, checkPost, readLimited, drain, PANEL_LIMITS } from './panel-api.ts'
import { Attribution } from './attrib.ts'
import { doctor } from './doctor.ts'
import { WaitingTracker, track, waitTitle } from './waiting.ts'
import { MasterNowTracker } from './status-bar.ts'
import { schedEntries, schedCreateEvery, schedDelete, normEntry } from './schedule-compat.ts'
import { ProjectRegistry, projectPaths, memberPrefixOf, projectDotDir, findProjectRoot, gitExclude, claimOwner, type ProjectRow } from './projects.ts'
import { HOST_MODEL_SELECTION_PATH, NO_ALLOWED_MODELS } from './model-hints.ts'
import { costOf, type Price, type PricingConfig } from './cost.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
export const name = 'dsh-master'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'tools', 'webServer', 'connection', 'permissionPresets', 'systemPrompt', 'llm'] // G24：llm 给 0.3.0 上自己算模型目录用（0.2.1 起各版本都有）

export interface Config {
  /** G11-1 消息直送（默认开）：用户在成员会话里直接说话不叫醒总管、看板「回答等你定」直投负责成员、巡检报要紧的直接对话。false ⇒ 旧行为。 */
  directToMember?: boolean
  stateDir?: string
  masterCwd?: string
  idleGraceMs?: number
  pumpIntervalMs?: number
  /** G28：看板上选了答案以后多久才发出（毫秒，默认 10000；0 = 马上发，不能撤回） */
  askUndoMs?: number
  /** G30：整理记忆的上限（测试、特殊情况才改）：everyMs 隔多久、timeoutMs 等多久、inputChars 最多给模型多少字 */
  dream?: Partial<typeof DREAM_LIMITS>
  /** G27：点「全部停下」后等会话静下来多久（毫秒，默认 8000）；到点还在跑的在看板上写明。 */
  stopWaitMs?: number
  permissionPreset?: string
  /** G7：只有总管能读的目录，默认 [$DSH_HOME/logs]。 */
  secretPaths?: string[]
  /** G18：再加几个凭据文件 / 目录（任何会话都不能读写，总管也不行）。默认的 $DSH_HOME/.credentials.yaml、$DSH_HOME/.env、$DSH_HOME/liveshare 总是在，这里只能加不能减（改过凭据插件 path 的把新位置加进来）。 */
  credentialPaths?: string[]
  /** G33-1：总管和成员能不能用自己跑程序的工具（cua_run_code 电脑操作，DSH 0.3.0 起默认开着；run_code；workflow）。默认不能：守卫看不到程序里在读写什么。 */
  allowProgramTools?: boolean
  /** G7 ④：项目总管的权限预设。默认 danger-full-access（完全权限，Frank 11-07 #427 定）；写 workspace-write 就收窄成「工作区内修改」。 */
  projectMasterPreset?: string
  /** G6-4：项目成员的权限预设（默认 workspace-write：只写项目根，往外写弹等你批）。 */
  projectMemberPreset?: string
  /** 所有新建会话用的模型（旧配置）。0.2.5 起只改那个会话，不再顺带改你的全局默认模型（DSH 0.2.1 上照旧会改）。 */
  sessionModel?: { provider: string; model: string }
  /** G20：总管能给成员挑的模型。写了就只用它；不写就用 DSH 插件页「内置插件配置 → 子智能体 → 模型选择」里勾的（G23 更正位置）。note 给总管看（比如「贵，只给验收用」）。 */
  memberModels?: { allowed?: Array<{ provider: string; model: string; note?: string; price?: Price }> }
  /** G23（issue #4）：模型单价（每百万 token；币种默认 ¥）。key 是 provider/model。memberModels.allowed 里每条的 price 优先。没配的模型只显示 token、不出金额。 */
  pricing?: PricingConfig
  rate?: { perMinute?: number; maxBytes?: number; maxAttempts?: number; backoffMs?: number }
  /** 巡检间隔（默认 10 分钟）、停滞阈值（默认 2 小时）、单轮过长阈值（默认 1 小时）。 */
  patrol?: { intervalMs?: number; stallMs?: number; longRunMs?: number; firstBackupMs?: number; waitMs?: number; rescanMs?: number; heavyStuckMs?: number; reviewStallMs?: number }
  /** G14 ⑤：重活排第一的够不着时先跑后面够得着的（默认开） */
  heavySkipAhead?: boolean
  /** ctx.schedule 绑总管的保底巡检间隔（秒，默认 6 小时；0 关闭）。 */
  scheduleEverySeconds?: number
  /** 自动推送回忆：按文件（写前提醒）、按话题（每步开始前）。默认都开。 */
  autoRecall?: { byFile?: boolean; byTopic?: boolean }
  /**
   * 旧单元（master / exec-，不分项目的早期形态）。
   * - archived（G6-5）：只读，不投递、不提醒、不装工具、删旧定时保底；状态目录里有 legacy-archived 标记文件也算。
   * - off（G10）：不建旧总管、不巡检、没有定时保底，只用项目制。
   * - 不配置：状态目录里已经有旧花名册 ⇒ active（老用户升级后不变），否则 off（新装）。
   */
  legacy?: LegacyMode
  /** G6-2：项目制开张（用「dsh-master 总管」预设新建会话 ⇒ 登记项目）。默认开；false 时只跑旧单元。 */
  projects?: boolean
  /** 只给测试用：开一个只认 127.0.0.1 的调试接口 /dsh-master-debug。 */
  debugControl?: boolean
  /** 只给测试用：这个文件存在时所有投递都失败（验证持久重试 / 重启后重试）。 */
  faultFile?: string
  /** 只给测试用：插件启动后这么多毫秒内假装宿主的 schedule 服务还没就绪（复现 3090 上存档模式启动太快的时序）。 */
  fakeScheduleDelayMs?: number
  /** 只给测试用：重活队列看到的可用内存（GB）。 */
  fakeFreeGb?: number
}

/** 执行会话不许用的内置工具（只对全局工具生效；preset 里的工具靠 preset 本身不装）。 */
const EXEC_DENY = ['send_message', 'list_agents', 'interrupt_agent', 'schedule_create', 'schedule_update', 'schedule_delete']
const PUSH_FILE = '[dsh-master 前情提醒（自动推送，不是用户说的，也不是执行失败）]'
const PUSH_TOPIC = '[dsh-master 相关前情（自动推送，不是用户说的）]'
/** 「dsh-master 总管」预设的 ID（cordis.patch.yml）。用户在某个目录里用它新建会话 = 开张。 */
export const MASTER_PRESET = 'dsh-master-master'
export const LEGACY = 'legacy'

function deepFreeze<T>(o: T): T { if (o && typeof o === 'object') { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v) } return o }
const textOf = (m: any) => (m?.content ?? []).map((c: any) => c?.text ?? '').join('')

/** 一个单元：一套库 + 记忆层 + 总管 + 归属 + 巡检 + 面板。 */
export interface Unit {
  key: string
  project?: ProjectRow
  store: Store
  mem: MemoryLayer
  /** G30：整理记忆（做梦） */
  dream: Dream
  delivery: Delivery
  core: Core
  attrib: Attribution
  patrol: Patrol
  panel: PanelService
  filePush: FilePushGate
  pushed: Map<string, Set<string>>
  backupDir: string
}

export function apply(ctx: any, config: Config = {}): void {
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  const stateDir = path.resolve(config.stateDir ?? path.join(home, 'dsh-master'))
  // G21（issue #1）：被占着时不再抛错让插件整个消失，进降级模式把原因说清楚；陈旧锁（pid 被复用、重启过）自动接管
  const lock = tryStateLock(stateDir)
  if (!lock.ok) {
    applyLocked(ctx, lock.locked, {
      isMaster: (agent: any) => agent?.id === MASTER_ID || agent?.session?.header?.agentPreset === MASTER_PRESET,
      log: (msg: string) => { const l = ctx.logger; (l?.error ?? l?.warn ?? l?.info)?.call(l, `[dsh-master] ${msg}`) },
    })
    if (config.debugControl) registerLockedDebug(ctx)
    return
  }
  ctx.effect(() => lock.release)
  const ports = new DshPorts(ctx, { sessionModel: config.sessionModel, permissionPreset: config.permissionPreset ?? 'danger-full-access', memberModels: config.memberModels?.allowed, pricing: config.pricing }, config.faultFile)
  const r = config.rate ?? {}
  const deliveryOpts = {
    ...(r.perMinute ? { ratePerMinute: r.perMinute } : {}), ...(r.maxBytes ? { maxBytes: r.maxBytes } : {}),
    ...(r.maxAttempts ? { maxAttempts: r.maxAttempts } : {}), ...(r.backoffMs ? { backoffMs: r.backoffMs } : {}),
  }
  const log = (msg: string, ...args: unknown[]) => ctx.logger?.info?.(`[dsh-master] ${msg}`, ...args)
  const warn = (msg: string, ...args: unknown[]) => ctx.logger?.warn?.(`[dsh-master] ${msg}`, ...args)
  const env = { DSH_HOME: home, HOME: os.homedir() }
  /** G7：实例日志目录（dsh.log 里有登录令牌）只有总管能读。 */
  const secretPaths = config.secretPaths ?? [path.join(home, 'logs')]
  /** G18：凭据文件（模型 key、网页登录 cookie 的签名密钥），任何会话都不能读写。 */
  const credentialPaths = [...new Set([path.join(home, '.credentials.yaml'), path.join(home, '.env'), path.join(home, 'liveshare'), ...(config.credentialPaths ?? []).map(p => path.resolve(home, p))])]
  const cwdOf = (agent: any): string | undefined => {
    try { return ctx.get?.('workingDirectory')?.get(agent.session) ?? agent?.session?.header?.cwd } catch { return agent?.session?.header?.cwd }
  }
  const pc = config.patrol ?? {}

  // ---- 单元表 ----
  const units = new Map<string, Unit>()
  const unitList = () => [...units.values()]
  /** 会话属于哪个单元（按各单元的花名册）。不在任何花名册里 ⇒ undefined。 */
  const unitOf = (sessionId: string | undefined): Unit | undefined => {
    if (!sessionId) return undefined
    for (const u of units.values()) if (u.core.roleOf(sessionId)) return u.key === LEGACY && !legacyLive ? undefined : u
    return undefined
  }
  /** G6-5：旧单元已存档 ⇒ 旧会话当成普通会话（不在任何单元里）：不装工具、不提醒、不归属；旧单元不投递、不巡检、没有定时保底，看板只读。 */
  const archiveMarker = path.join(stateDir, 'legacy-archived')
  /** 还在跑的单元（存档的旧单元不算）。 */
  const liveUnits = () => unitList().filter(u => !(u.key === LEGACY && !legacyLive))
  /** 守卫保护的目录：全局状态目录 + 每个项目的 <根>/.dsh-master/。 */
  /** 成员手上没结束的任务（G6-4 把认领 / 冲突事件记到这些任务的时间线上）。 */
  const activeTasksOf = (u: Unit, sid: string) => u.store.listTasks().filter(t => t.owner === sid && !TERMINAL_TASK_STATES.has(t.state)).map(t => t.id)
  const protectedPaths = () => [stateDir, ...unitList().filter(u => u.project).map(u => projectDotDir(u.project!.root))]
  /** G6-4：受保护目录里放行的产物目录 <根>/.dsh-master/out/。 */
  const allowPaths = () => unitList().filter(u => u.project).map(u => path.join(projectDotDir(u.project!.root), 'out'))

  // 旧单元：状态目录里的库（重活队列也记在这里，全机一个队列）
  const legacyStore = new Store(path.join(stateDir, 'master.db'))
  /** G10：旧单元模式（见 Config.legacy）。archived 只读；off 不建旧总管；active 和以前一样。 */
  const legacyMode: LegacyMode = resolveLegacyMode({ config: config.legacy, marker: fs.existsSync(archiveMarker), legacySessions: legacyStore.listSessions().length })
  const legacyArchived = legacyMode === 'archived'
  const legacyLive = legacyMode === 'active'
  const legacyDocs = path.join(stateDir, 'docs')
  const legacyMem = new MemoryLayer({ dbFile: path.join(stateDir, 'memory.db'), docsRoot: legacyDocs, clock: systemClock })
  try { if (!fs.existsSync(path.join(legacyDocs, '.git'))) execFileSync('git', ['init', '-q', legacyDocs], { stdio: 'ignore' }) } catch { /* 没有 git 也能用 */ }
  const heavy = new HeavyQueue(legacyStore, systemClock, {
    logDir: path.join(stateDir, 'heavy'),
    ...(config.fakeFreeGb !== undefined ? { freeGb: () => config.fakeFreeGb! } : {}),
    ...(config.heavySkipAhead === false ? { skipAhead: false } : {}),
    hold: session => { const u = unitOf(session); return !!u && !!stoppedInfo(u.store) }, // G27
    // G16：Windows 上重活用 PowerShell 跑 ⇒ 按 pwsh 的规则判；带上调用者的角色和配置（Q5：成员不能借 heavy_run 动 git、读实例日志；产物目录不误拦）
    guard: (command, cwd, session) => {
      const u = unitOf(session)
      const role = session && u ? u.core.roleOf(session) : undefined
      const noGit = !!(u?.project && role === 'exec' && session && !u.store.getMeta(`worktree:${session}`))
      const { reason, crashed } = checkCall({ name: process.platform === 'win32' ? 'pwsh' : 'bash', args: { command }, cwd, role }, { protectedPaths: protectedPaths(), allowPaths: allowPaths(), env, noGit, secretPaths, credentialPaths, context: 'heavy' }, env)
      if (crashed) (u ?? units.get(LEGACY)!).store.addEvent({ at: bjtIso(systemClock()), session: session ?? null, type: 'guard/error', data: { tool: 'heavy_run', reason, error: crashed } })
      return reason
    },
    onDone: job => {
      try { (unitOf(job.session) ?? units.get(LEGACY)!).core.systemNotify({ key: `heavy:${job.id}:${job.state}`, to: job.session, label: '重活结束', text: job.state === 'cancelled' ? `heavy_run #${job.id}「${job.label}」已取消（${(job as any).cancelled_by ?? '未知'} 取消的），没有跑。` : `heavy_run #${job.id}「${job.label}」${job.state === 'done' ? '跑完了' : '失败了'}（${job.start_error ? `启动失败：${job.start_error}` : `exit=${job.exit_code ?? '中断'}`}）。日志：${job.log}${LOG_READ_HINT}` }) }
      catch (e) { warn('heavy notify: %s', String(e)) }
    },
  })
  const waiting = new WaitingTracker(systemClock)
  const masterNow = new MasterNowTracker() // G11-2 状态栏「正在：」（只在内存）

  /** G27：正在把留底的消息补回去的项目。同一条可能既在留底里、又还记着「没投」（刚投给宿主就关了）⇒ 补完再投，投的时候就认得出已经有了。 */
  const releasing = new Set<string>()
  /** G32-1：这次 DSH 进程是什么时候起来的（插件重载不算重开：宿主没关，收件箱还在）。 */
  const processStart = Date.now() - process.uptime() * 1000
  function makeUnit(key: string, store: Store, mem: MemoryLayer, backupDir: string, project?: ProjectRow): Unit {
    const delivery = new Delivery(store, ports, systemClock, { ...deliveryOpts, hold: () => !!stoppedInfo(store) || releasing.has(key) }) // G27：全部停下时、正在补回留底时只排不投
    const u = { key, project, store, mem, delivery, backupDir, pushed: new Map<string, Set<string>>(), filePush: new FilePushGate(file => mem.relatedForFiles([file])) } as Unit
    u.core = new Core(store, delivery, ports, systemClock, { idleGraceMs: config.idleGraceMs ?? 120_000, mem, heavy, directToMember: config.directToMember !== false,
      ...(project ? { masterId: project.master, memberPrefix: memberPrefixOf(project), projectRoot: project.root, memberPreset: config.projectMemberPreset ?? 'workspace-write', masterPreset: masterPresetOf(config) } : {}),
      // G14 ⑧：master_patrol 还返回最近 7 天哪类发现叫醒最多、白叫的占多少
      patrol: async () => ({ findings: u.patrol.findings(), wakeStats: u.core.wakeStats() }), tag: (caller, a) => u.attrib.tag(caller, a),
      dreamUsage: () => u.dream?.usage().by ?? new Map(),
      doctor: () => ({ problems: doctor(store, mem, { now: systemClock(), backupDir }) }),
      // G8：只有项目单元能暂停（旧单元没有这个工具）
      ...(project ? { pause: (caller: string, reason: string) => pauseUnit(u, caller, reason) } : {}) })
    u.attrib = new Attribution(store, u.core, systemClock)
    // 等你点：旧单元报不在任何项目里的会话（和以前一样），项目单元只报自己的
    const mine = () => waiting.list().filter(w => { const o = unitOf(w.session); return project ? o === u : (!o || o === u) })
    u.patrol = new Patrol(store, u.core, mem, systemClock, { stallMs: pc.stallMs ?? 2 * 3600_000, longRunMs: pc.longRunMs ?? 3600_000, backupDir, waiting: mine, waitMs: pc.waitMs, reviewStallMs: pc.reviewStallMs ?? 45 * 60_000,
      heavy: () => ({ jobs: heavy.jobs(), free: heavy.memory().free_gb }), heavyStuckMs: pc.heavyStuckMs })
    u.dream = new Dream(store, mem, systemClock, { backupDir, log: m => warn('%s', m), complete: (...x) => ports.complete(...x), defaultModel: () => ports.defaultModelKey(),
      blocked: () => stoppedInfo(store) ? '项目已全部停下，点「继续」以后才能整理' : pausedInfo(store) ? '项目暂停着，恢复以后才能整理' : undefined }, { ...DREAM_LIMITS, ...(config.dream ?? {}) })
    try { u.dream.recover() } catch (e) { warn('整理记忆收尾 %s：%s', key, String(e)) } // 界面能点之前就收好尾：晚了会把刚点的那次当成「上次跑到一半」
    u.panel = new PanelService(store, u.core, u.attrib, ports, systemClock, { dream: u.dream, undoMs: config.askUndoMs ?? ANSWER_UNDO_MS })
    const again = delivery.requeueUnread(processStart); if (again) log('补投 %d 条上次没读到的（%s）', again, key) // G32-1
    store.addEvent({ at: bjtIso(systemClock()), type: 'plugin/start', data: { pid: process.pid, stateDir, unit: key, pending: store.deliveriesByState('pending').length } })
    ctx.effect(() => () => { try { u.dream.abort('插件停了') } catch {} ; try { u.core.dispose() } catch {} ; try { mem.close() } catch {} ; try { store.close() } catch {} })
    units.set(key, u)
    if (project && !stoppedInfo(store) && store.heldSessions().length) releasing.add(key) // 上次「继续」到一半：开机补完之前先别投
    return u
  }
  const legacy = makeUnit(LEGACY, legacyStore, legacyMem, path.join(stateDir, 'backups'))
  if (lock.takeover) {
    const { owner, reason } = lock.takeover
    warn('接管了陈旧的状态目录锁（%s）：原 pid %s，写于 %s', takeoverReasonText(reason), owner.pid, owner.at ?? '未知')
    legacyStore.addEvent({ at: bjtIso(systemClock()), type: 'state/lock-takeover', data: { reason, owner } })
  }

  const registry = new ProjectRegistry(path.join(stateDir, 'projects.db'), systemClock)
  ctx.effect(() => () => { try { registry.db.close() } catch {} })
  function openUnit(p: ProjectRow): Unit {
    const had = units.get(p.id); if (had) return had
    const paths = projectPaths(stateDir, p)
    const store = new Store(paths.dbFile)
    const mem = new MemoryLayer({ dbFile: paths.memoryDb, docsRoot: paths.docsRoot, clock: systemClock })
    return makeUnit(p.id, store, mem, path.join(paths.runtimeDir, 'backups'), p)
  }
  if (config.projects !== false) for (const p of registry.list()) { try { openUnit(p) } catch (e) { warn('打开项目 %s 失败：%s', p.id, String(e)) } }

  // ---- G27：全部停下的闸。要在任何一轮开始之前装好（DSH 重启后宿主可能马上恢复会话）----
  const foreground = new ForegroundCalls()
  ctx.on('session/event', (session: any, e: any) => foreground.onEvent(String(session?.id), e))
  // G28：看板答案的那条消息进了对方会话记录，才算送到
  ctx.on('session/event', (session: any, e: any) => { if (e?.type === 'user/message' && ['user', SOURCE_KIND].includes(e.data?.source?.kind)) { try { unitOf(String(session?.id))?.panel.answers.recorded(String(session.id), { id: e.data.id, rpcId: e.data.source?.rpcId }) } catch (err) { warn('answers recorded: %s', String(err)) } } })
  // G32-1：插话投的，进了会话记录才算读到
  ctx.on('session/event', (session: any, e: any) => { if (e?.type === 'user/message' && e.data?.source?.kind === SOURCE_KIND) { try { unitOf(String(session?.id))?.delivery.recorded(String(session.id), String(e.data.id)) } catch (err) { warn('delivery recorded: %s', String(err)) } } })
  /** 这个会话归哪个停着的项目：花名册里的（关掉的成员也算）和它们开的子代理。 */
  const stoppedUnitOf = (agent: any): Unit | undefined => {
    if (!agent) return undefined
    return unitList().find(u => u.project && stoppedInfo(u.store) && rosterOwner(agent, id => !!u.store.getSession(id), id => ctx.agents.get(id)))
  }
  const gate = installStopGate(ctx, { stopped: a => !!stoppedUnitOf(a), warn: s => warn('%s', s),
    midTurn: m => { const id = String(m?.id ?? ''); return id.startsWith(`${SOURCE_KIND}:`) && unitList().some(u => u.store.getDelivery(id.slice(SOURCE_KIND.length + 1))?.mode === 'steer') }, // G32-1
    // G37：停着时新来的都先留底，留底记着它本来排在哪一格
    ownTurn: (a, m) => !!stoppedUnitOf(a)?.store.held(String(a.id)).some(r => r.id === String(m?.id) && r.target === 'next-turn'),
    drop: m => isSafetyNetDelivery({ kind: m?.source?.kind, text: textOf(m) }), // 自己的定时保底不留：继续时会重建
    // 只给花名册里的会话留底：子代理是父会话手上的活，DSH 一关它本来就没了
    remember: a => { const u = stoppedUnitOf(a); if (u?.store.getSession(a.id)) u.store.hold(a.id, inboxRows(a)) },
    forget: (a, id) => { stoppedUnitOf(a)?.store.unhold(a.id, id) } })

  // ---- 按角色装饰会话：工具 + 系统提示（角色守则 + 记忆层常驻摘要）----
  // Map 不用 WeakMap：插件卸载 / 停用时要能逐个摘掉（智能体销毁时本来就会删掉自己那一项）
  const decorated = new Map<object, Array<() => void>>()
  // G15：插件正在卸载 / 停用。启动链、ensureSchedule 里 await 之后都要看它，别在旧实例死后还往宿主上挂东西、建定时
  let disposed = false
  /** G33-1：插件自己注册的工具名（守卫认得出是自己的，正文里提到凭据不拦）。 */
  const ownTools = new Set<string>()
  const toolDef = (u: Unit, spec: ToolSpec, caller: string) => (ownTools.add(spec.name), {
    name: spec.name, description: spec.description, parameters: spec.parameters,
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a: unknown, v: unknown) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args: unknown) => {
      try {
        const out = await spec.run(args, caller)
        if (spec.name.startsWith('master_')) u.core.renderBoard()
        // G24：关掉的成员当场换成「原身份已结束」（摘掉守则和工具），不用等重启；DSH 0.3.0 会把这次变化补发给它
        if (spec.name === 'master_close' && (out as any)?.closed) { try { const ag = ctx.agents.get((out as any).id); if (ag) { undecorate(ag); decorate(ag) } } catch (e) { warn('关闭后换装饰失败：%s', String(e)) } }
        try { u.attrib.onTool(caller, spec.name, args) } catch (e) { warn('attrib tool: %s', String(e)) }
        // G7 ⑥：输出声明的是对象，宿主会校验；不是对象的包一层（master_sessions 曾经返回数组，每次都报 invalid output）
        return toolOutput(out)
      }
      catch (e) { if (e instanceof ToolInputError) throw new Error(e.message); throw e }
    },
  })
  /**
   * G24：DSH 0.3.0 把会话开头的系统提示冻结，中途只追加「某段已更新 / 不再适用」的提醒；而且只对这次运行里挂过又摘掉的段发「不再适用」。
   * ⇒ 以前当过总管 / 成员、现在已关闭（或旧单元已存档）的会话，重启后插件不再挂守则段，宿主就不知道要撤，旧守则会一直留在它的上下文里。
   * 这类会话（只限插件库里有记录的）改挂一段很短的「原身份已不再适用」，宿主会把它当成同名段的更新补发。0.2.x 上就是多一句说明，无害。
   */
  const retireRole = (agent: any, u: Unit | undefined) => {
    let text: string | undefined
    // unitOf 只认在册（active）的会话 ⇒ 关掉的成员要自己按「库里有这条会话」找回所属单元（存档的旧单元走下面那支）
    u ??= liveUnits().find(x => x.store.getSession(agent.id))
    if (u) {
      const row = u.store.getSession(agent.id)
      if (row) text = `# dsh-master：这个会话原来的${row.role === 'master' ? '总管' : '成员'}身份已结束\n这个会话（${agent.id}）在 dsh-master 里已经关闭（状态：${row.status}）。之前「你是${row.role === 'master' ? '总管' : '成员'}」那段守则不再适用：你没有 master_* 工具，插件也不再给你投递、提醒；不要再派活、回报或改任务状态。用户直接找你时照常对话。`
    } else if (legacyArchived && legacy.core.roleOf(agent.id)) {
      const role = legacy.core.roleOf(agent.id)
      text = `# dsh-master：这个会话属于已存档的旧单元\n这个会话（${agent.id}）原来是 dsh-master 旧单元的${role === 'master' ? '总管' : '执行会话'}，旧单元已存档（只读）。之前那段守则不再适用：你没有 master_* 工具，插件也不再给你投递、提醒、定时巡检。用户第一次找你时会收到一条详细说明（新总管在哪）。`
    }
    if (!text || typeof agent.ctx?.systemPrompt?.section !== 'function') return
    const disposers: Array<() => void> = []
    decorated.set(agent, disposers)
    try { disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-master-role', order: 9000, interpolate: false, text: () => text })) }
    catch (e) { warn('systemPrompt.section（已结束身份）失败：%s', String(e)) }
  }
  const decorate = (agent: any) => {
    if (!agent || disposed || decorated.has(agent)) return
    const u = unitOf(agent.id)
    const role = u?.core.roleOf(agent.id)
    if (!u || !role) { retireRole(agent, u); return }
    const disposers: Array<() => void> = []
    decorated.set(agent, disposers)
    try { for (const spec of u.core.toolsFor(agent.id)) disposers.push(agent.ctx.tools.register(toolDef(u, spec, agent.id))) }
    catch (e) { undecorate(agent); throw e } // 挂了一半的摘掉，不留半套
    let lastGood = ''; let lastErr = ''
    try {
      disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-master-role', order: 9000, interpolate: false, text: () => {
        // 这段每一轮都会被宿主调用：这里抛错，整轮就「运行失败」。读库出错不拖垮会话，但也不能静默丢掉守则：
        // 有上次成功的就用上次的并写明可能过期；从没成功过就给最小守则，让它先别动任务、告诉用户
        try {
          const row = u.store.getSession(agent.id)
          lastGood = rolePrompt(role, agent.id, u.mem.docs.abs(u.core.handbookFile(agent.id, row?.handbook)), u.core.masterId, u.project ? { root: u.project.root, worktree: u.store.getMeta(`worktree:${agent.id}`) } : undefined) // G24：暂停 / 常驻记忆 / 叫法表拆成下面三段
          lastErr = ''
          return lastGood
        } catch (e) {
          const why = String((e as Error)?.message ?? e)
          if (why !== lastErr) { warn('角色守则生成失败（%s）：%s', agent.id, why); lastErr = why }
          if (lastGood) return `${lastGood}\n\n（dsh-master：本轮读取插件状态失败（${why}），以上守则可能已过期。）`
          return `# 你是${role === 'master' ? '总管' : '成员'}（会话 ${agent.id}）\n\ndsh-master 插件这一轮读不到自己的状态（${why}）。这一轮不要派活、不要改任务状态；先告诉用户插件出错了，建议重启 DSH。`
        }
      } }))
      // G24：会变的部分各挂一段。DSH 0.3.0 把会话开头的系统提示冻结，某段一变就把那一整段补发一次；
      // 和守则正文（约 4–7 千字）放在一起时，暂停 / 记忆 / 改叫法每变一次都要重发整段守则 ⇒ 拆开只补发变的那一小段。
      // 文字为空 = 这一段现在没有内容（0.3 对原来有内容、现在为空的段补发「不再适用」）。读库出错给空，不拖垮整轮（守则正文那段会报错）。
      const extra = (name: string, order: number, f: () => string | undefined) => disposers.push(agent.ctx.systemPrompt.section({ name, order, interpolate: false, text: () => { try { return f() ?? '' } catch { return '' } } }))
      if (role === 'master' && u.project) extra('dsh-master-paused', 9001, () => { const p = pausedView(u); return p ? pausedSection(p) : '' })
      extra('dsh-master-memory', 9002, () => u.mem.residentSummary())
      extra('dsh-master-aliases', 9003, () => u.core.aliasTable()) // G14 审稿 SHOULD 7 ⑩：叫法对照表
    } catch (e) { warn('systemPrompt.section 失败：%s', String(e)) }
    if (role === 'exec') {
      // 保持 0.2.1 的行为：挂不上只记一笔（G15 第二轮审稿建议改成「摘掉重来」，全套 e2e 显示宿主上这一步会抛错，
      // 那样成员就一个插件工具都没有了 ⇒ 回退；为什么会抛错另查）
      try { disposers.push(agent.ctx.tools.restrict({ deny: EXEC_DENY })) } catch (e) { warn('restrict 失败：%s', String(e)) }
    }
    log('decorated %s as %s（%s）', agent.id, role, u.key)
  }
  // 一个智能体挂不上（比如宿主拒了同名工具）不能拖垮启动流程：启动链后面还有 recover / 定时保底 / ready。挂失败的不自动重试，开张 / 重启时再挂
  const decorateLive = (id?: string) => { if (disposed) return; for (const a of ctx.agents.list?.() ?? []) if (!id || a.id === id) { try { decorate(a) } catch (e) { warn('装饰 %s 失败：%s', a.id, String(e)) } } }
  ctx.on('agent/created', ({ agent }: any) => { try { decorate(agent) } catch (e) { warn('装饰 %s 失败：%s', agent?.id, String(e)) } return undefined })
  const undecorate = (agent: object) => { for (const d of decorated.get(agent) ?? []) { try { d() } catch {} } decorated.delete(agent) }
  ctx.on('agent/disposed', ({ agent }: any) => undecorate(agent))
  // G15：插件被停用 / 卸载 / 换版本而宿主没重启（桌面端和插件页都是这样）时，开着的会话还在。
  // 挂在智能体自己 ctx 上的工具和守则段不会随插件一起消失 ⇒ 这里摘干净；否则旧守则每一轮去读已关的库（database is not open），
  // 新实例的同名守则段 / 工具也挂不上。新实例启动时 decorateLive() 会重新挂。
  ctx.effect(() => () => { for (const agent of [...decorated.keys()]) undecorate(agent) })
  ctx.on('agent/status', ({ agent, status }: any) => {
    if (status === 'running' || status === 'idle') unitOf(agent.id)?.core.onStatus(agent.id, status)
  })
  ctx.on('session/event', (session: any, event: any) => {
    try {
      if (event?.type === 'user/message' && event.data?.source?.kind === 'user') unitOf(session.id)?.core.onUserMessage(session.id, String(event.data.id), textOf(event.data))
      else if (typeof event?.type === 'string' && event.type.startsWith('compaction/') && event.type.endsWith('end')) unitOf(session.id)?.core.onCompaction(session.id, String(event.seq ?? event.time ?? Date.now()))
      // G5-F ②：宿主记下审批结果 / 工具结果 ⇒ 对应的等你点消失（补扫进来的那些没有 waterfall 的 finally，只能靠这个）
      else if (event?.type === 'approval/decided' && event.data?.id) waiting.settle(session.id, String(event.data.id))
      else if (event?.type === 'tool/result') { const cid = event.data?.message?.toolCallId; if (cid) waiting.settle(session.id, String(cid)) }
      else if (event?.type === 'turn/end') for (const w of waiting.list()) if (w.session === session.id && w.backfilled) waiting.end(w.key)
    } catch (e) { warn('session/event: %s', String(e)) }
  })

  // ---- G6-2 开张：用「dsh-master 总管」预设新建会话 ⇒ 登记项目、设为项目总管 ----
  /** 给一个不在花名册里的会话直接投一条插件消息（开张被拒时告诉它原因）。 */
  // 用 followup：会话里马上能看到（inject 要等它下一步才进上下文，新会话还没有下一步）
  const tellLoose = (sessionId: string, key: string, text: string) => ports.deliver({ to: sessionId, messageId: `${SOURCE_KIND}:${key}`, mode: 'followup', summary: '开张', text: `[dsh-master 消息 · 开张]\n${text}` }).catch(e => warn('tellLoose: %s', String(e)))
  /** 最近 50 次开张判断（调试接口 /open-log 看；宿主日志里看不到插件的告警）。 */
  const openLog: Array<{ at: string; session: string; via: string; preset: unknown; cwd: unknown; result: unknown }> = []
  async function onSessionCreated(session: any, via: 'created' | 'preset-selected' = 'created'): Promise<unknown> {
    const rec = { at: bjtIso(systemClock()), session: String(session?.id ?? ''), via, preset: session?.header?.agentPreset ?? null, cwd: session?.header?.cwd ?? null, result: null as unknown }
    openLog.push(rec); if (openLog.length > 50) openLog.shift()
    try { rec.result = await openOrRecord(session, via) } catch (e) { rec.result = { error: String((e as Error)?.message ?? e) }; throw e }
    return rec.result
  }
  async function openOrRecord(session: any, via: string): Promise<unknown> {
    const id = String(session?.id ?? ''); const preset = session?.header?.agentPreset; const cwd = session?.header?.cwd
    // 插件自己建的总管 / 成员（建之前就写进了花名册）。按花名册查、不用 unitOf：旧单元存档后 unitOf 不认旧会话，
    // 但旧总管是用总管预设建的，宿主重新加载它时还会发 session/created，不能把它当成新总管去开张（G6-5 沙盒里踩到过）
    if (!id || !cwd || unitList().some(u => u.core.roleOf(id))) return { skipped: 'roster' }
    if (preset !== MASTER_PRESET) {
      const p = registry.find(cwd); const u = p ? units.get(p.id) : undefined
      if (u) u.store.addEvent({ at: bjtIso(systemClock()), session: id, type: 'session/unenrolled', data: { cwd, preset, via } })
      // 自己选了「dsh-master 执行会话」预设：成员只能由总管 master_spawn 建，自己选预设不会进团队 ⇒ 告诉它
      if (preset === PRESET_IDS.exec) void tellLoose(id, `exec-preset:${id}`, `这个会话选了「dsh-master 执行会话」预设，但成员只能由总管用 master_spawn 建（ID 是 <项目>.<名字>），自己选预设不会加入团队，也拿不到回报工具。${u ? `它现在是项目 ${u.key} 里的未入编会话：要它干活，请到总管会话里让总管建成员。` : '这个目录还没有开张成项目。'}`)
      return { skipped: 'not-master-preset', unenrolledIn: u?.key }
    }
    const root = findProjectRoot(cwd)
    const had = registry.byRoot(root)
    if (had && had.master !== id) {
      const u = units.get(had.id)
      u?.store.addEvent({ at: bjtIso(systemClock()), session: id, type: 'project/second-master', data: { cwd, existing: had.master } })
      void tellLoose(id, `second-master:${id}`, `这个目录属于项目 ${had.id}（项目根 ${had.root}），它已经有总管 ${had.master}。这个会话**不会**被当成总管：要派活、看看板请到总管会话里；要加成员，请总管用 master_spawn。`)
      return { refused: 'second-master', project: had.id }
    }
    const owner = claimOwner(root, stateDir)
    if (owner) {
      legacy.store.addEvent({ at: bjtIso(systemClock()), session: id, type: 'project/owned-elsewhere', data: { root, owner } })
      void tellLoose(id, `owned:${id}`, `项目根 ${root} 正被另一个 dsh-master 实例（状态目录 ${owner.stateDir}）管着，这里不开张，免得两边一起写任务书。`)
      return { refused: 'owned-elsewhere', owner }
    }
    const p = registry.ensure(root, id)
    const excluded = gitExclude(root)
    try { fs.mkdirSync(path.join(projectDotDir(root), 'out'), { recursive: true }) } catch { /* 写不了就算了，成员第一次写产物时会建 */ }
    const u = openUnit(p)
    await u.core.ensureMaster(root)
    u.store.addEvent({ at: bjtIso(systemClock()), session: id, type: 'project/opened', data: { project: p.id, root, excluded: excluded ?? null } })
    decorateLive(id)
    await ensureSchedule(u).catch(e => warn('schedule %s: %s', p.id, String(e)))
    // G7 ⑧：用 followup，不用 inject。inject 要等这个会话下一步才进上下文：用户选完预设没说话的话，它一直挂在收件箱里，
    // 6 小时后跟定时保底挤进同一步，让那一步不再「全是保底消息」而叫醒模型（3090 worker 11-07 07:00）。followup 会马上跑一轮。
    // G23（0.2.7）：开张通知写清两件事。① 总管能挑哪些模型（空清单时说怎么开：以前只有总管调 master_models 才看得到，用户在界面上无从知道）；
    // ② 这一轮只报到、等用户派活（T005 待评估第 27 项：空目录开张 6 次里 1 次自己建成员去 git init，目录里有资料时更常抢跑）
    const allowed = await u.core.port.allowedModels().catch(() => undefined)
    const modelLine = !allowed ? '' : allowed.models.length
      ? `能给成员挑的模型（${allowed.source === 'config' ? '插件配置 memberModels.allowed' : `DSH ${HOST_MODEL_SELECTION_PATH}`}）：${allowed.models.map(m => `${m.name ?? m.model}（${m.provider}/${m.model}）${m.note ? `：${m.note}` : ''}`).join('；')}。`
      : NO_ALLOWED_MODELS
    u.core.systemNotify({ key: `opened:${p.id}`, to: id, mode: 'followup', label: '开张',
      text: `这个工作区已开张为项目 ${p.id}（项目根 ${root}）。你是这个项目的总管：成员用 master_spawn 建（ID 是 ${memberPrefixOf(p)}<名字>，工作目录固定是项目根）；任务书 / devlog / 手册在 ${path.join(projectDotDir(root), 'docs')}/（本机，${excluded ? '已写进 .git/info/exclude，不进 git' : '不在 git 仓库里'}）。${modelLine}\n这一轮只向用户报到（两三句：项目已开张、你能做什么、等他派活），不要自己建成员、不要动手做事，目录里已有的文件也先别处理，等用户说要做什么。` })
    log('开张 %s（%s，总管 %s）', p.id, root, id)
    return { opened: p.id, root, master: id }
  }
  if (config.projects !== false) ctx.on('session/created', (session: any) => { void onSessionCreated(session).catch(e => warn('开张失败：%s', String(e?.stack ?? e))) })
  // G6-5：界面上的开张流程是「新建会话（头里是默认预设 standard）→ 在模式菜单里选『dsh-master 总管』」，选好就开张、不等第一句话（03 期 R1_live 实录：选预设后约 1.7 秒看板就出现）。
  // 预设是随后单独记的一条 agent-preset/selected，不在 session/created 的头里；宿主的预设登记表会把它再广播成
  // agent-preset/selected(会话 ID, 预设)（session/event 里收不到这一条，沙盒实测）⇒ 按选中的预设再走一遍开张判断，工作目录按 ID 向宿主要
  if (config.projects !== false) ctx.on('agent-preset/selected', (sessionId: string, preset: string) => {
    void (async () => {
      const r: any = await ctx.sessionController.resolveAgent(String(sessionId))
      const s = 'error' in r ? undefined : r.agent?.session
      const cwd = s?.header?.cwd ?? await hostCwd(String(sessionId))
      await onSessionCreated({ id: String(sessionId), header: { ...(s?.header ?? {}), cwd, agentPreset: preset } }, 'preset-selected')
    })().catch(e => warn('开张失败：%s', String(e?.stack ?? e)))
  })

  // ---- G5-E ⑤ 等你点：宿主的审批 / 选择题 waterfall，排在最前面记一笔、照常交给后面的应答者 ----
  ctx.on('approval/request', (req: any, next: () => Promise<any>) => track(waiting, req?.agent?.id, 'approval', req?.toolName, next, req?.callId ? { callId: String(req.callId) } : {}), { prepend: true })
  ctx.on('user-questions/request', (req: any, next: () => Promise<any>) => track(waiting, req?.agent?.id, 'question', req?.questions?.[0]?.question, next, req?.wait?.callId ? { ref: String(req.wait.callId), callId: String(req.wait.callId) } : {}), { prepend: true })
  // G5-F ② 补扫：插件启动时，宿主说还在跑（running）的会话里「问了还没结果」的审批 / 选择题补进来。
  // 宿主正常停机会把挂着的写成 cancelled / ASK_ABORTED；被强杀的会话 running=false（再打开时宿主自己修），都不补。
  const rescanWaiting = async () => {
    const list: any = await (ctx as any).sessionController.list({}, AbortSignal.timeout(15_000))
    const items: any[] = list?.items ?? []
    let checked = 0, added = 0, skipped = 0
    for (const it of items) {
      const pend = (it.running ? await ports.pendingWaits(String(it.sessionId)).catch(() => []) : [])
      if (!it.running) { skipped++; continue }
      checked++
      for (const x of pend) { waiting.start(String(it.sessionId), x.kind, x.label, { since: x.since || systemClock(), ref: x.ref, callId: x.callId, backfilled: true }); added++ }
    }
    legacy.store.addEvent({ at: bjtIso(systemClock()), type: 'waiting/rescan', data: { sessions: items.length, running: checked, notRunning: skipped, added } })
    return { sessions: items.length, running: checked, notRunning: skipped, added }
  }
  const rescanTimer = setTimeout(() => { rescanWaiting().catch(e => warn('waiting rescan: %s', String(e))) }, pc.rescanMs ?? 3000)
  rescanTimer.unref?.()

  // ---- 自动推送回忆：已推过的（会话 → slug）不再推（按单元各记各的）----
  const fresh = (u: Unit, sid: string, slugs: string[]) => { const s = u.pushed.get(sid) ?? new Set<string>(); u.pushed.set(sid, s); return slugs.filter(x => !s.has(x)) }
  const markPushed = (u: Unit, sid: string, slugs: string[]) => { const s = u.pushed.get(sid) ?? new Set<string>(); u.pushed.set(sid, s); for (const x of slugs) s.add(x) }
  let pushSeq = 0

  // ---- 守卫 + 按文件推送前情（写之前）----
  ctx.on('tools/pre-execute', async (exec: any, next: () => Promise<unknown>) => {
    const callerId: string | undefined = exec?.agent?.id
    const u = unitOf(callerId)
    const role = callerId && u ? u.core.roleOf(callerId) : undefined
    // G11-2 状态栏「正在：」只记总管的、只记工具名 + description（status-bar.ts），命令全文不记
    if (role === 'master' && callerId) masterNow.record(callerId, exec?.name, exec?.arguments, systemClock())
    if (role === 'master' && callerId) { try { unitOf(callerId)?.core.noteToolCall(callerId, exec?.name) } catch { /* 统计失败不影响工具 */ } } // G14 ⑧
    const cwd = exec?.agent ? cwdOf(exec.agent) : undefined
    const call = { name: exec?.name, args: exec?.arguments, role, cwd }
    // G6-4：项目成员（工作目录是项目根，不是临时 worktree）不许动 git 暂存区 / 提交 / 分支
    const noGit = !!(u?.project && role === 'exec' && callerId && !u.store.getMeta(`worktree:${callerId}`))
    // writes = 这次要写哪些文件（命令的工作目录以工具参数 workdir 优先，G16；补丁里每个文件都算，G33-1）
    const { reason, writes, crashed } = checkCall(call, { protectedPaths: protectedPaths(), allowPaths: allowPaths(), env, noGit, secretPaths, credentialPaths, allowProgramTools: config.allowProgramTools === true, ownTools }, env)
    if (reason) {
      ;(u ?? legacy).store.addEvent({ at: bjtIso(systemClock()), session: callerId ?? null, type: crashed ? 'guard/error' : 'guard/deny', data: { tool: exec?.name, reason, ...(crashed ? { error: crashed } : {}) } })
      if (crashed) warn('守卫出错（%s）：%s', String(exec?.name), crashed)
      for (const t of u && callerId && reason.includes('不提交') ? activeTasksOf(u, callerId) : []) u!.store.addEvent({ at: bjtIso(systemClock()), task: t, session: callerId!, type: 'guard/git-deny', data: { command: String(exec?.arguments?.command ?? '').slice(0, 200) } })
      return { kind: 'deny', reason }
    }
    // G6-4 软认领：成员写别人认领的文件（write / edit / apply_patch，命令里能看出来的写目标）⇒ 拦下
    if (u?.project && role === 'exec' && callerId) {
      for (const target of writes) {
        const hit = u.core.claimHitFor(callerId, target)
        if (!hit) continue
        const why = denyText(target, hit, u.project.root)
        const at = bjtIso(systemClock())
        for (const t of new Set([hit.claim.task, ...activeTasksOf(u, callerId)])) u.store.addEvent({ at, task: t, session: callerId, type: 'claims/deny', data: { tool: exec?.name, file: relPath(u.project.root, target), claimTask: hit.claim.task, claimOwner: hit.claim.owner, claimPath: relPath(u.project.root, hit.path) } })
        return { kind: 'deny', reason: why }
      }
    }
    if (u && role && callerId && config.autoRecall?.byFile !== false) {
      const push = writes.length ? u.filePush.decide(callerId, writes) : undefined
      if (push) {
        u.store.addEvent({ at: bjtIso(systemClock()), session: callerId, type: 'recall/push-file', data: { targets: push.files, slugs: push.priors.map(p => p.slug) } })
        return { kind: 'deny', reason: `${PUSH_FILE}\n你要改的 ${push.files.join('、')} 以前碰过。先看下面的前情（过去的决策 / 坑），确认不会重蹈覆辙后，原样再调用一次即可执行（同一批前情对同一个文件不会再拦第二次）：\n${u.mem.formatPriors(push.priors)}\n写 devlog 时把相关条目放进 related。` }
      }
    }
    return next()
  })

  // ---- G6-4 乐观锁：宿主文件工具报冲突（FS_STALE_VERSION / FS_NOT_OBSERVED）⇒ 记进时间线、告诉成员先重读 ----
  ctx.on('tools/post-execute', async (exec: any, result: any, next: () => Promise<any>) => {
    const decision = await next()
    try {
      if (!result?.isError || !['write', 'edit', 'apply_patch'].includes(exec?.name)) return decision
      const callerId: string | undefined = exec?.agent?.id
      const u = unitOf(callerId)
      if (!u?.project || !callerId) return decision
      const content = decision?.content ?? result.content ?? []
      const text = (Array.isArray(content) ? content : []).map((c: any) => typeof c?.text === 'string' ? c.text : '').join('\n') + ' ' + String(result?.error?.message ?? '')
      const kind = fsConflict(text)
      if (!kind) return decision
      const file = fileToolTargets({ name: exec.name, args: exec.arguments, cwd: cwdOf(exec.agent) }, env.HOME)[0]
      const at = bjtIso(systemClock())
      for (const t of activeTasksOf(u, callerId)) u.store.addEvent({ at, task: t, session: callerId, type: 'fs/conflict', data: { kind, tool: exec.name, file: file ? relPath(u.project.root, file) : null } })
      return { ...decision, kind: decision?.kind ?? 'accept', content: [...(Array.isArray(content) ? content : []), { type: 'text', text: CONFLICT_HINT[kind] }] }
    } catch (e) { warn('post-execute: %s', String(e)); return decision }
  })

  // ---- 按话题推送前情（每步开始前，插进这一步的消息里）----
  /** G7 ⑤：旧单元存档后，旧会话还以为自己是总管 / 成员（11-07 旧总管说「工具链断了，要重启吗」）。用户第一次跟它说话时，
   *  在这一步末尾加一条说明（同一轮里就看得到，不用多跑一轮）；每个会话只说一次（记在旧单元库的 meta 里，重启后也不重复）。 */
  const archivedNotice = (id: string, decision: any) => {
    const msgs: any[] = decision.messages ?? []
    if (!msgs.some(m => m?.role === 'user' && m?.source?.kind === 'user')) return decision
    const key = `archived-notice:${id}`
    if (legacy.store.getMeta(key)) return decision
    const at = bjtIso(systemClock())
    legacy.store.setMeta(key, at)
    const role = legacy.core.roleOf(id)
    const projects = registry.list()
    legacy.store.addEvent({ at, session: id, type: 'legacy/notice', data: { role, projects: projects.map(p => p.id) } })
    const since = legacy.store.getMeta('archived_at') ?? '部署 G6-5 时'
    const list = projects.length ? projects.map(p => `- 项目 ${p.id}（根目录 ${p.root}）：总管是会话 ${p.master}`).join('\n') : '- 现在还没有开张的项目。'
    const text = `[dsh-master 消息 · 旧单元已存档]
这个会话属于 dsh-master 的旧单元（旧的全局${role === 'master' ? '总管' : '执行会话'}）。旧单元已在 ${since} 存档（只读），以后只用「每个项目一个总管」：
- 你现在${role === 'master' ? '不是总管' : '不是任何总管的成员'}，没有 master_* 工具，插件也不再给你投递、提醒、定时巡检。这不是故障，重启实例也不会恢复，不要建议重启，也不要去翻插件源码或想办法绕过守卫。
- 现在的项目和总管：
${list}
- 请把这件事直接告诉用户：要派活，到对应项目的总管会话里说；某个目录还没有总管，就在那个工作区新建会话、在模式菜单里选「dsh-master 总管」，选好就开张（不用先发消息）。这个旧会话留着可以翻历史。`
    const msg = deepFreeze(structuredClone({ id: `${SOURCE_KIND}:archived-notice:${id}`, role: 'user', content: [{ type: 'text', text }],
      source: { kind: SOURCE_KIND, form: 'notice', summary: '旧单元已存档' } }))
    return { ...decision, messages: [...msgs, msg] }
  }
  ctx.on('agent/pre-step', async (payload: any, next: () => Promise<any>) => {
    let decision = await next()
    try {
      const agent = payload?.agent
      const u = unitOf(agent?.id)
      // G7 ⑤：存档后的旧单元会话（旧总管 / 旧成员）第一次收到用户消息时，在这一步里告诉它已经存档、新总管在哪（只说一次）
      if (!u && agent && decision?.kind === 'enter' && legacyArchived && legacy.core.roleOf(agent.id)) return archivedNotice(agent.id, decision)
      if (decision?.kind !== 'enter' || !agent || !u) return decision
      let msgs: any[] = decision.messages ?? []
      // 定时巡检保底到了：插件先自己跑一遍巡检（不调模型），没有发现就跳过这一步（无论有没有配模型都不会报失败）
      // G11-5：只认插件自己的保底投递；0.2.2 的「[SCHEDULE CHANGE]」改动通知 source 也是 schedule，不能当成保底（不然会把发现记成已见过）
      if (agent.id === u.core.masterId && msgs.some(m => isSafetyNetDelivery({ kind: m?.source?.kind, text: textOf(m) }))) {
        // G8：暂停中定时保底不该再来（暂停时删掉了）；万一来了（删之前已排上的）也不叫醒模型
        if (pausedInfo(u.store) && scheduleStep(msgs.map(m => ({ kind: m?.source?.kind, form: m?.source?.form, text: textOf(m) })), 0) === 'skip') {
          u.store.addEvent({ at: bjtIso(systemClock()), session: u.core.masterId, type: 'patrol/schedule-paused', data: { messages: msgs.length } })
          return { kind: 'reject' }
        }
        // G7 ⑧：只数总管还没见过的发现（和上次报过的一样就算 0）
        const unseen = u.patrol.unseenForSchedule()
        if (scheduleStep(msgs.map(m => ({ kind: m?.source?.kind, form: m?.source?.form, text: textOf(m) })), unseen.count) === 'skip') {
          u.store.addEvent({ at: bjtIso(systemClock()), session: u.core.masterId, type: 'patrol/schedule-quiet', data: { messages: msgs.length } })
          return { kind: 'reject' }
        }
        if (unseen.count) { u.patrol.markScheduleSeen(unseen.sig, unseen.keys); u.core.noteWake('schedule', unseen.keys) } // G14 ⑧
      }
      // G4c：@任务 / @执行会话 / 插件转来的消息 → 归属 + 附上库里的状态
      try {
        u.core.noteStep(agent.id, Number(payload?.step), msgs)
        const res = u.attrib.processStep(agent.id, Number(payload?.turn), msgs, Number(payload?.step) || 1)
        if (res.changed) { msgs = res.messages; decision = { ...decision, messages: msgs } }
      } catch (e) { warn('pre-step mentions: %s', String(e)) }
      if (config.autoRecall?.byTopic === false) return decision
      const text = msgs.filter((m: any) => !(m?.source?.kind === SOURCE_KIND && m?.source?.form === 'notice')).map(textOf).join('\n')
      // 这一步里已经点名的条目（比如回报里刚写的 devlog）不再原样推回去
      const priors = topicPriors(u.mem.relatedForText(text, 5, new Set(u.store.listSessions().map(x => x.id.toLowerCase()))), text).filter(p => fresh(u, agent.id, [p.slug]).length)
      if (!priors.length) return decision
      markPushed(u, agent.id, priors.map(p => p.slug))
      u.store.addEvent({ at: bjtIso(systemClock()), session: agent.id, type: 'recall/push-topic', data: { slugs: priors.map(p => p.slug), reasons: priors.map(p => p.reason) } })
      const msg = deepFreeze(structuredClone({ id: `${SOURCE_KIND}:push:${agent.id}:${Date.now()}:${++pushSeq}`, role: 'user',
        content: [{ type: 'text', text: `${PUSH_TOPIC}\n这一步提到的东西以前碰过（要动它们之前先看；需要更多用 devlog_recall）：\n${u.mem.formatPriors(priors)}` }],
        source: { kind: SOURCE_KIND, form: 'notice', summary: `相关前情 ${priors.length} 条` } }))
      return { ...decision, messages: [...decision.messages, msg] }
    } catch (e) { warn('pre-step push: %s', String(e)); return decision }
  })

  // ---- 心跳：投递、重活；巡检（每个单元各跑各的）----
  const timer = setInterval(() => {
    for (const u of liveUnits()) void u.delivery.pump().catch(e => warn('pump %s: %s', u.key, String(e)))
    try { heavy.tick() } catch (e) { warn('heavy: %s', String(e)) }
    // G28：看板上选好的答案到点发出（停着时先留着；还在补回留底时也等一下）
    for (const u of liveUnits()) if (!stoppedInfo(u.store) && !releasing.has(u.key)) void u.panel.answers.tick().catch(e => warn('answers %s: %s', u.key, String(e)))
    // G14 ⑤：到点提醒（暂停中不发，恢复后补投并写明晚了多久）
    for (const u of liveUnits()) { try { if (!isQuiet(u.store)) u.core.fireReminders() } catch (e) { warn('reminders %s: %s', u.key, String(e)) } }
    // G30：整理记忆（开着、满一天、有新东西才跑；平时只读一行开关）
    if (startup.ready) for (const u of liveUnits()) { try { void u.dream.tick() } catch (e) { warn('dream %s: %s', u.key, String(e)) } }
  }, config.pumpIntervalMs ?? 2000)
  ctx.effect(() => () => clearInterval(timer))
  const patrolTimer = setInterval(() => { for (const u of liveUnits()) { try { if (isQuiet(u.store)) u.patrol.backup(); else u.patrol.tick() } catch (e) { warn('patrol %s: %s', u.key, String(e)) } } }, pc.intervalMs ?? 600_000) // G8：暂停中只备份，不给总管发巡检消息
  ctx.effect(() => () => clearInterval(patrolTimer))
  // 启动后先做当天的备份（只备份、不巡检）：新装的实例、频繁重启的实例也不会一直没有备份
  const firstBackup = setTimeout(() => { for (const u of liveUnits()) { try { u.patrol.backup() } catch (e) { warn('backup %s: %s', u.key, String(e)) } } }, pc.firstBackupMs ?? 60_000)
  firstBackup.unref?.()
  ctx.effect(() => () => clearTimeout(firstBackup))

  // ---- 总管会话、已在内存里的会话（热替换后）、重启恢复、定时巡检保底 ----
  const masterCwd = path.resolve(config.masterCwd ?? path.join(stateDir, 'master-workspace'))
  /** 启动流程（总管会话、恢复、定时保底、旧单元存档）走完了没有（测试的就绪判据用）。 */
  const startup = { ready: false }
  const startedAt = Date.now()
  /** 宿主的定时服务：刚启动时可能还没注册好 ⇒ 等它（最多 60 秒），不再拿不到就悄悄跳过。 */
  let scheduleRef: any // G10：拿到过的定时服务（插件停用时 ctx 可能已经不能 get，用这份删定时保底）
  const scheduleService = () => waitService<any>(() => (config.fakeScheduleDelayMs && Date.now() - startedAt < config.fakeScheduleDelayMs) ? undefined : ctx.get?.('schedule'),
    { timeoutMs: config.fakeScheduleDelayMs ? config.fakeScheduleDelayMs + 30_000 : 60_000 }).then(x => { if (x) scheduleRef = x; return x })
  // ---- G10：卸载 / 取消选择 / 关掉这一行 ⇒ 删掉自己建的定时保底；重启、热重载（profile 还选着）⇒ 保留 ----
  // 不删的话，宿主的定时任务会在插件不在时照样把巡检消息发给总管会话（叫醒模型，却没有 master_patrol 工具）
  const profileDir: string | undefined = (() => { try { return ctx.profileContext?.dir ?? ctx.get?.('profileContext')?.dir } catch { return undefined } })()
  const ownName = (() => { try { return String(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name || 'dsh-master') } catch { return 'dsh-master' } })()
  ctx.effect(() => () => {
    disposed = true // 释放按注册倒序：这个 effect 比摘装饰、关库都先跑
    if (stillSelected(profileDir, ownName, 'dsh-master') !== false) return
    const sched = scheduleRef
    const masters = new Set(unitList().map(u => u.core.masterId))
    if (!sched) return
    log('插件被卸载或关闭：删掉定时保底（%s）', [...masters].join(','))
    // 返回 promise：宿主卸载时会等它删完，免得新实例在「旧的还没删」时查到它、跳过不建，随后旧的被删、一条不剩
    return (async () => {
      for (const c of await schedEntries(sched)) {
        if (!c.sessionId || !masters.has(c.sessionId) || !c.title.startsWith('dsh-master 定时巡检保底')) continue
        try { await schedDelete(sched, c) } catch (e) { warn('卸载时删定时保底 %s：%s', c.id, String(e)) }
      }
    })().catch(e => warn('卸载时删定时保底：%s', String(e)))
  })
  ;(!legacyLive ? Promise.resolve() : legacy.core.ensureMaster(masterCwd)).then(async () => {
    for (const u of unitList().filter(x => x.project)) { try { await u.core.ensureMaster(u.project!.root) } catch (e) { warn('项目 %s 的总管：%s', u.key, String(e)) } }
    decorateLive()
    heavy.recover()
    let n = 0
    for (const u of liveUnits()) { n += u.core.recover(); u.core.renderBoard(); await finishContinue(u).catch(e => warn('接着送停着时的消息 %s：%s', u.key, String(e))); await recoverAnswers(u).catch(e => warn('补发答案 %s：%s', u.key, String(e))); await ensureSchedule(u).catch(e => warn('schedule %s: %s', u.key, String(e))) }
    if (legacyArchived) await archiveLegacy().catch(e => warn('旧单元存档：%s', String(e)))
    startup.ready = true
    log('ready: stateDir=%s units=%s recovered=%d legacy=%s', stateDir, unitList().map(u => u.key).join(','), n, legacyMode)
  }).catch(e => { releasing.clear(); warn('ensureMaster 失败：%s', String(e?.stack ?? e)) }) // 启动没走完也别把投递一直按着

  /** G6-5：旧单元存档后删掉旧总管的定时保底（每次启动都看一遍，删过就没了）；记一条事件，只记一次。 */
  async function archiveLegacy(): Promise<void> {
    const { removed, sched } = await removeSchedule(legacy)
    const pending = legacy.store.deliveriesByState('pending').length
    if (removed.length || !legacy.store.getMeta('archived_at')) {
      const at = bjtIso(systemClock())
      if (!legacy.store.getMeta('archived_at')) legacy.store.setMeta('archived_at', at)
      legacy.store.addEvent({ at, type: 'legacy/archived', data: { scheduleRemoved: removed, pending, marker: fs.existsSync(archiveMarker), scheduleService: !!sched } })
    }
  }
  /** 删掉这个单元总管的定时保底（按会话 + 标题认，旧单元存档、G8 暂停共用）。 */
  async function removeSchedule(u: Unit): Promise<{ removed: string[]; sched: any }> {
    const sched = await scheduleService()
    const removed: string[] = []
    if (sched) {
      for (const c of await schedEntries(sched)) {
        if (c.sessionId !== u.core.masterId || !c.title.startsWith('dsh-master 定时巡检保底')) continue
        if (await schedDelete(sched, c)) removed.push(c.id)
      }
    }
    return { removed, sched }
  }
  /** G8：暂停信息给守则 / 看板看（时间换成北京时间的「YYYY-MM-DD HHMM」）。 */
  function pausedView(u: Unit): { at: string; by: string; reason?: string } | undefined {
    const p = pausedInfo(u.store)
    return p ? { at: bjtStamp(Date.parse(p.at)), by: p.by, ...(p.reason ? { reason: p.reason } : {}) } : undefined
  }
  /** G8：暂停项目总管。by = 'user'（看板）或总管会话 ID（master_pause）。 */
  async function pauseUnit(u: Unit, by: string, reason?: string): Promise<Record<string, unknown>> {
    if (!u.project) throw new PanelError('bad_state', '旧单元不能暂停')
    const had = pausedInfo(u.store)
    if (had) return { paused: true, already: true, at: had.at }
    const at = bjtIso(systemClock())
    setPaused(u.store, { at, by, ...(reason ? { reason } : {}) })
    u.dream.abort('项目暂停了')
    const { removed } = await removeSchedule(u)
    u.store.addEvent({ at, session: u.core.masterId, type: 'project/paused', data: { by, reason: reason ?? null, scheduleRemoved: removed } })
    try { u.core.renderBoard() } catch { /* 看板文件写不了不影响暂停 */ }
    log('暂停项目 %s（%s）', u.key, by)
    return { paused: true, at, scheduleRemoved: removed }
  }
  /** G8：恢复：清掉暂停、重建定时保底（已有就不重复建）。 */
  async function resumeUnit(u: Unit, by: string): Promise<Record<string, unknown>> {
    if (!u.project) throw new PanelError('bad_state', '旧单元不能暂停 / 恢复')
    const had = pausedInfo(u.store)
    if (!had) return { resumed: false, notPaused: true }
    setPaused(u.store, undefined)
    const at = bjtIso(systemClock())
    u.store.addEvent({ at, session: u.core.masterId, type: 'project/resumed', data: { by, pausedAt: had.at } })
    await ensureSchedule(u).catch(e => warn('schedule %s: %s', u.key, String(e)))
    try { u.core.renderBoard() } catch { /* 同上 */ }
    log('恢复项目 %s（%s）', u.key, by)
    return { resumed: true, at }
  }
  // ---- G27：全部停下 / 继续 ----
  const stopWork = new Map<string, Promise<unknown>>() // 每个项目正在做的「停」（中断 + 删定时保底）；继续要等它做完
  const stopping = new Set<string>() // 正在等会话停下来的项目（看板写「正在停下…」）；删定时保底不算，别把没停下来的遮住
  const liveOf = (u: Unit): any[] => (ctx.agents.list() as any[]).filter(a => rosterOwner(a, id => !!u.store.getSession(id), id => ctx.agents.get(id)))
  const titleOf = (u: Unit, id: string): string => id === u.core.masterId ? '总管' : u.store.getSession(id)?.title ?? '子代理'
  /** 这个项目的会话里还在跑的后台命令条数（宿主的后台任务服务；拿不到就当 0）。停下不杀它们：不花模型额度，杀到一半反而留下半截文件。 */
  const backgroundJobs = (u: Unit): number => {
    try {
      const jobs = ctx.get?.('jobs'); const asking = new Set(waiting.list().map(w => w.callId).filter((x): x is string => !!x))
      return liveOf(u).reduce((n, a) => n + foreground.background(String(a.id), (jobs?.list?.(a.id) ?? []).filter((j: any) => j.status === 'running' && !/subagent/i.test(String(j.kind))).length, asking), 0)
    } catch { return 0 }
  }
  const heavyOf = (u: Unit, state: 'running' | 'queued') => heavy.jobs().filter(j => j.state === state && u.store.getSession(j.session)).length
  const inboxOf = (a: any): any[] => inboxRows(a ?? {}).filter(wakes).map(r => r.message)
  /** 还没投的，去掉留底里已经有的（刚投给宿主、没来得及记账就关了）：同一条只算一次。 */
  const pendingOf = (u: Unit) => u.store.deliveriesByState('pending').filter(d => !u.store.held(d.to_id).some(r => r.id === messageIdOf(d.key)))
  /** G28：用户选好了、还没发出的答案（停着时先留着）。 */
  const chosenOf = (u: Unit) => u.store.openAsks().filter(a => a.pending !== null)
  /** 点「全部停下」之前给用户看的。 */
  function stopPreview(u: Unit) {
    const running = liveOf(u).filter(a => a.status === 'running')
    return { running: running.map(a => ({ id: String(a.id), title: titleOf(u, String(a.id)) })), sessions: u.store.listSessions().filter(s => s.status === 'active').length,
      background: backgroundJobs(u) + heavyOf(u, 'running'), queued: u.store.deliveriesByState('pending').length, answers: chosenOf(u).length,
      // G28（补 G27）：开了不止一个项目时写明只停这一个
      project: u.project?.id ?? null, others: liveUnits().filter(x => x.project && x !== u && !stoppedInfo(x.store)).map(x => x.project!.id) }
  }
  /** 看板横幅：从几点起、排着几条、还有谁没停下来（现看宿主状态，不信当时的结果）。 */
  function stoppedView(u: Unit) {
    const s = stoppedInfo(u.store); if (!s) return undefined
    const live = liveOf(u)
    const why = new Map((s.failed ?? []).map(f => [f.id, f.why]))
    return { at: s.at ? bjtStamp(Date.parse(s.at)) : '', queued: pendingOf(u).length + u.store.heldCount(), background: backgroundJobs(u) + heavyOf(u, 'running'),
      stuck: stopping.has(u.key) ? [] : live.filter(a => a.status === 'running').map(a => ({ id: String(a.id), title: titleOf(u, String(a.id)), why: why.get(String(a.id)) ?? '这一轮还没结束' })), stopping: stopping.has(u.key) }
  }
  /** 点「继续」之前给用户看的：会接着做什么。成员没载入的话先载入（只读记录，停着时不会调模型）。 */
  async function continuePreview(u: Unit) {
    const s = stoppedInfo(u.store); if (!s) return { stopped: false }
    const waiting: Array<{ id: string; title: string; n: number; first: string }> = []
    for (const row of u.store.listSessions().filter(x => x.status === 'active')) {
      const a = await ports.agentOf(row.id).catch(() => undefined); if (a) restore(a, u.store.held(row.id)); const box = inboxOf(a)
      const due = pendingOf(u).filter(d => d.to_id === row.id)
      if (box.length + due.length) waiting.push({ id: row.id, title: titleOf(u, row.id), n: box.length + due.length, first: (box.length ? textOf(box[0]) : due[0]!.summary).replace(/^\[dsh-master 消息[^\n]*\n/, '').replace(/\s+/g, ' ').slice(0, 60) })
    }
    return { stopped: true, interrupted: s.interrupted.filter(id => u.store.getSession(id)?.status === 'active').map(id => ({ id, title: titleOf(u, id) })), waiting,
      answers: chosenOf(u).map(a => ({ code: a.code, answer: a.pending!.slice(0, 40) })),
      reminders: u.store.reminders('pending').filter(r => r.at_ms <= systemClock()).length, heavy: heavyOf(u, 'queued'), paused: !!pausedInfo(u.store) }
  }
  async function stopUnit(u: Unit): Promise<Record<string, unknown>> {
    if (!u.project) throw new PanelError('bad_state', '旧单元没有「全部停下」')
    const had = stoppedInfo(u.store)
    if (had) { await stopWork.get(u.key); return { stopped: true, already: true, at: had.at } }
    const at = bjtIso(systemClock())
    // 先落库再动手：从这一刻起两道闸就拦着，后面哪一步出错都不会再调模型
    setStopped(u.store, { at, interrupted: [] })
    u.dream.abort('项目全部停下了') // G30：它不在任何会话里，那两道闸管不着
    const running = liveOf(u).filter(a => a.status === 'running')
    const interrupted = running.map(a => String(a.id)).filter(id => u.store.getSession(id)?.status === 'active')
    setStopped(u.store, { at, interrupted })
    for (const a of liveOf(u)) if (u.store.getSession(a.id)) u.store.hold(a.id, inboxRows(a)) // 停之前就排着的也留底
    stopping.add(u.key)
    const cancelled = cancelAll(running, config.stopWaitMs ?? 8000).finally(() => stopping.delete(u.key))
    const work = Promise.all([cancelled, removeSchedule(u).catch(e => { warn('停下时删定时保底 %s：%s', u.key, String(e)) })]).finally(() => { if (stopWork.get(u.key) === work) stopWork.delete(u.key) })
    stopWork.set(u.key, work)
    const results = await cancelled
    for (const a of running) if (results.find(r => r.id === String(a.id))?.stopped && u.store.getSession(a.id)) { try { gate.reclaim(a) } catch (e) { warn('停下时放回取走的消息 %s：%s', a.id, String(e)) } }
    const failed = results.filter(r => !r.stopped).map(r => ({ id: r.id, why: r.why ?? '' }))
    if (failed.length && stoppedInfo(u.store)) setStopped(u.store, { at, interrupted, failed })
    u.store.addEvent({ at, session: u.core.masterId, type: 'project/stopped', data: { by: 'user', interrupted, subagents: running.length - interrupted.length, failed } })
    try { u.core.renderBoard() } catch { /* 看板文件写不了不影响停下 */ }
    log('全部停下 %s：中断 %d 个，没停下来 %d 个', u.key, running.length, failed.length)
    return { stopped: true, at, interrupted, failed }
  }
  /** 把停着时留底的消息补回会话的收件箱；alone = 没有别的消息会叫醒它，这里就叫醒。送出去以后删留底。 */
  async function releaseHeld(u: Unit, id: string, alone: boolean): Promise<boolean> {
    const a = await ports.agentOf(id); if (!a) return false
    if (u.store.held(id).length) { // 会话记录里已经处理过的不再送
      const done = await ports.messageIds(id)
      restore(a, u.store.held(id).filter(r => !done.has(r.id)))
    }
    const woke = alone && wake(a) > 0
    await ctx.sessionPersistence?.flush?.()
    // 刚投给宿主、没来得及记账就关了的：已经补回去了 ⇒ 投递表直接记成送到。不能留给投递去查重：刚叫醒时消息已经离开收件箱、还没进记录，两边都查不到，会再送一遍
    settleHeld(u.store, id, bjtIso(systemClock()))
    u.store.unhold(id)
    return woke
  }
  /** G28：发出去了、对方还没处理 DSH 就关了的答案（宿主关闭会清空收件箱）⇒ 开机补发。停着的话等「继续」（留底里有）。 */
  const recheck = new Set<ReturnType<typeof setTimeout>>(); ctx.effect(() => () => { for (const t of recheck) clearTimeout(t) })
  async function recoverAnswers(u: Unit, only?: ReadonlySet<number>, delay = 30_000): Promise<void> {
    if (stoppedInfo(u.store)) return
    const cache = new Map<string, Promise<{ ids: Set<string>; rpc: Set<string> }>>()
    const seen = (id: string) => { let p = cache.get(id); if (!p) { p = ports.received(id); cache.set(id, p) } return p }
    const { resent, errors } = await u.panel.answers.recover(seen, only)
    if (resent) log('补发 %d 条没送到的答案（%s）', resent, u.key)
    if (!errors.length) return
    // G29：有会话一时打不开 ⇒ 别的照补，这几条过会儿再核（30 秒起，越等越久，最多 5 分钟）
    warn('%d 条答案的会话打不开，%d 秒后再核（%s）：%s', errors.length, delay / 1000, u.key, String(errors[0]))
    const t = setTimeout(() => { recheck.delete(t); if (liveUnits().includes(u)) void recoverAnswers(u, new Set(u.panel.answers.unchecked), Math.min(delay * 2, 300_000)).catch(e => warn('再核答案 %s：%s', u.key, String(e))) }, delay)
    recheck.add(t)
  }
  /** 上次「继续」到一半 DSH 就没了：停下的标记已清、留底还在 ⇒ 开机时接着送完。会话记录里已经有的不再送。 */
  async function finishContinue(u: Unit): Promise<void> {
    if (stoppedInfo(u.store)) return
    try { for (const id of u.store.heldSessions()) await releaseHeld(u, id, true) } finally { releasing.delete(u.key) }
  }
  async function continueUnit(u: Unit): Promise<Record<string, unknown>> {
    if (!u.project) throw new PanelError('bad_state', '旧单元没有「继续」')
    await stopWork.get(u.key)
    const s = stoppedInfo(u.store)
    if (!s) return { continued: false, notStopped: true }
    releasing.add(u.key)
    setStopped(u.store, undefined)
    const at = bjtIso(systemClock())
    u.store.addEvent({ at, session: u.core.masterId, type: 'project/continued', data: { by: 'user', stoppedAt: s.at, interrupted: s.interrupted } })
    ensureSchedule(u).catch(e => warn('schedule %s: %s', u.key, String(e)))
    const told: string[] = []; const woke: string[] = []
    try {
      // 关掉的成员一般不动；停着时用户跟它说过话的，照样处理
      for (const row of u.store.listSessions().filter(x => x.status === 'active' || u.store.heldCount(x.id))) {
        const tell = row.status === 'active' && s.interrupted.includes(row.id)
        try { if (await releaseHeld(u, row.id, !tell)) woke.push(row.id) } catch (e) { warn('继续时补回消息 %s：%s', row.id, String(e)) }
        if (tell) { try { u.core.systemNotify({ key: `continue:${at}:${row.id}`, to: row.id, mode: 'followup', label: '继续', text: CONTINUE_TEXT }); told.push(row.id) } catch (e) { warn('继续通知 %s：%s', row.id, String(e)) } }
      }
    } finally { releasing.delete(u.key) }
    void u.delivery.pump().catch(e => warn('pump %s: %s', u.key, String(e)))
    try { heavy.tick() } catch (e) { warn('heavy: %s', String(e)) }
    u.core.recover() // 停着时被挡掉的空闲检查重新排上
    try { u.core.renderBoard() } catch { /* 同上 */ }
    log('继续 %s：接着做 %d 个，另叫醒 %d 个', u.key, told.length, woke.length)
    return { continued: true, at, told, woke }
  }
  async function ensureSchedule(u: Unit): Promise<void> {
    const every = config.scheduleEverySeconds ?? 21600
    if (!every) return
    if (isQuiet(u.store)) return // G8 / G27：暂停中、停着时不建（恢复 / 继续时再建）
    const sched = await scheduleService()
    if (disposed) return
    if (!sched) { u.store.addEvent({ at: bjtIso(systemClock()), session: u.core.masterId, type: 'schedule/unavailable', data: { every } }); return }
    const want = `dsh-master 定时巡检保底（每 ${every} 秒）`
    // G11-5：经 schedule-compat 走，DSH 0.2.1 / 0.2.2 两种定时服务接口都能用
    if ((await schedEntries(sched)).some(c => c.sessionId === u.core.masterId && c.title === want && c.active)) return
    if (disposed || isQuiet(u.store)) return // 旧实例停用时还卡在上面的 await 里：别跟新实例各建一条；等的时候又停下了也不建
    const id = await schedCreateEvery(sched, u.core.masterId, { title: want, everySeconds: every,
      prompt: '【这是 dsh-master 的定时巡检保底消息，不是用户说的】请调用 master_patrol 看一眼有没有停滞、投递失败、待用户定、带外改动；没有就直接结束本轮，不要回复用户。' })
    u.store.setMeta('schedule_id', String(id ?? ''))
    u.store.addEvent({ at: bjtIso(systemClock()), session: u.core.masterId, type: 'schedule/created', data: { id, every } })
  }

  // ---- 面板接口：只挂 connection.fetch（/api，DSH owner 认证；手机经 dsh-pocket 也是 owner），不放进无鉴权的 webServer ----
  // G6-2：带 ?project=<ID> 就看那个项目，不带就是旧单元（看板按项目显示在 G6-3）
  const reply = (code: number, v: unknown) => new Response(JSON.stringify(v), { status: code, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
  const failed = (e: unknown) => e instanceof PanelError ? reply(e.code === 'not_found' ? 404 : 400, { error: e.message, code: e.code }) : reply(500, { error: String((e as Error)?.message ?? e) })
  const unitByQuery = (q: URLSearchParams): Unit => { const p = q.get('project'); if (!p) return legacy; const u = units.get(p); if (!u || !u.project) throw new PanelError('not_found', `没有项目 ${p}`); return u }
  // G6-3：看板按「当前会话」选单元：花名册里的 ⇒ 它的单元；不在花名册里（未入编）⇒ 按它的 cwd 找项目；都不是 ⇒ 旧单元
  let hostCwds = { at: 0, map: new Map<string, string>() }
  const hostCwd = async (sid: string): Promise<string | undefined> => {
    if (Date.now() - hostCwds.at > 5000 || !hostCwds.map.has(sid)) {
      try { const res: any = await (ctx as any).sessionController.list({}, AbortSignal.timeout(5_000)); hostCwds = { at: Date.now(), map: new Map((res?.items ?? []).map((x: any) => [String(x.sessionId), String(x.cwd ?? '')])) } } catch { /* 拿不到就当不在项目里 */ }
    }
    return hostCwds.map.get(sid) || undefined
  }
  const unitForSession = async (sid: string): Promise<Unit> => {
    const u = unitOf(sid); if (u) return u
    const cwd = await hostCwd(sid)
    if (cwd) { try { const p = registry.find(cwd); const pu = p ? units.get(p.id) : undefined; if (pu) return pu } catch { /* 目录没了 */ } }
    return legacy
  }
  const unitFor = async (q: URLSearchParams): Promise<Unit> => q.get('project') ? unitByQuery(q) : q.get('session') ? unitForSession(q.get('session')!) : legacy
  const projectList = () => unitList().filter(u => u.project).map(u => ({ id: u.project!.id, root: u.project!.root, master: u.project!.master }))
  const getRoute = (p: string, fn: (q: URLSearchParams) => Promise<unknown> | unknown) => ctx.effect(() => ctx.connection.fetch.register({ path: p, methods: ['GET'], requestBody: 'buffered',
    fetch: async (req: Request) => { try { return reply(200, await fn(new URL(req.url).searchParams)) } catch (e) { return failed(e) } } }))
  /** G11-2：这个单元总管的下一次定时保底（宿主定时服务的 scheduledAt；暂停中 / 拿不到 ⇒ null）。 */
  const nextScheduleOf = async (u: Unit): Promise<string | null> => {
    if (isQuiet(u.store)) return null
    const sched = scheduleRef ?? (() => { try { return ctx.get?.('schedule') } catch { return undefined } })()
    if (!sched) return null
    try {
      const at = (await schedEntries(sched)).filter(c => c.sessionId === u.core.masterId && c.active && c.title.startsWith('dsh-master 定时巡检保底'))
        .map(c => c.scheduledAt ?? '').filter(Boolean).sort()
      return at[0] ?? null
    } catch { return null }
  }
  const waitingView = async (u: Unit) => {
    const list = waiting.list().filter(w => { const o = unitOf(w.session); return u.project ? o === u : (!o || o === u) })
    // 不在花名册里的会话才去问宿主要标题（宿主列表里有 projections.values.title）
    let host = new Map<string, string>()
    if (list.some(w => !u.store.getSession(w.session))) {
      try { const res: any = await (ctx as any).sessionController.list({}, AbortSignal.timeout(5_000)); host = new Map((res?.items ?? []).map((x: any) => [String(x.sessionId), String(x.projections?.values?.title ?? '')])) } catch { /* 拿不到就用兜底名字 */ }
    }
    return list.map(w => ({ session: w.session, title: waitTitle(w.session, u.store.getSession(w.session)?.title, host.get(w.session)), kind: w.kind, label: w.label, since: bjtStamp(w.since), minutes: Math.floor((systemClock() - w.since) / 60_000), ...(w.backfilled ? { backfilled: true } : {}) }))
  }
  getRoute('/api/dsh-master/state', async q => {
    const u = await unitFor(q); const sid = q.get('session')
    // 这个会话不在任何项目、也不在旧花名册里，而且已经有项目开张了 ⇒ 告诉用户这里还没开张（只有旧单元时不提示，和以前一样）
    const notOpened = !!sid && !u.project && !legacy.core.roleOf(sid) && projectList().length > 0
    const waitingList = await waitingView(u)
    const statusBar = u.panel.statusBar({ doing: masterNow.get(u.core.masterId), waitingCount: waitingList.length, nextSchedule: await nextScheduleOf(u) })
    return { waiting: waitingList, statusBar, ...(u.panel.state({ view: q.get('view') ?? undefined, from: q.get('from') ?? undefined, to: q.get('to') ?? undefined })), sessions: u.panel.sessionsView(),
      master: u.core.masterId, ...(u.project ? { project: { id: u.project.id, root: u.project.root, master: u.project.master } } : {}),
      unenrolled: u.project ? u.panel.unenrolled() : [], gateIndex: u.panel.gateIndex(), askIndex: u.panel.askIndex(), notOpened, projects: notOpened ? projectList() : [],
      ...(u.project && pausedInfo(u.store) ? { paused: pausedView(u) } : {}),
      ...(u.project && stoppedInfo(u.store) ? { stopped: stoppedView(u) } : {}), // G27
      ...(u === legacy && legacyArchived ? { archived: { at: (x => x ? bjtStamp(Date.parse(x)) : null)(legacy.store.getMeta('archived_at')) } } : {}) }
  })
  // G29：所有项目里等用户处理的（通知、左侧件数用）。几个网页都在查，2 秒内的用同一份
  let attentionCache: { at: number; v: Promise<unknown> } | undefined
  const attention = async () => {
    if (!startup.ready) return { ready: false, items: [], failed: [] }
    const items: unknown[] = []; const failed: string[] = []
    for (const u of liveUnits()) {
      const project = u.project?.id ?? '旧总管'
      try {
        const base = { project, master: u.core.masterId }
        const waits = (await waitingView(u)).map(w => ({ ...base, key: `${project}|wait:${w.session}:${w.since}:${w.label.slice(0, 40)}`, kind: 'wait', text: `⏳ ${w.title} 等你${w.kind === 'approval' ? '批准' : '回答'}：${w.label}`, session: w.session }))
        items.push(...u.panel.attention().map(x => ({ ...base, ...x, key: `${project}|${x.key}` })), ...waits)
      } catch (e) { failed.push(project); warn('attention %s: %s', project, String(e)) }
    }
    return { ready: true, items, failed }
  }
  getRoute('/api/dsh-master/attention', () => { if (!attentionCache || Date.now() - attentionCache.at > 2000) attentionCache = { at: Date.now(), v: attention() }; return attentionCache.v })
  getRoute('/api/dsh-master/thread', async q => (await unitFor(q)).panel.thread(q.get('task') || null))
  getRoute('/api/dsh-master/sessions', async q => (await unitFor(q)).panel.sessionsView())
  // G20：看板「会话」页模型下拉（宿主目录里现在能用的 + 哪些在授权清单里 + 宿主支不支持单独换）
  getRoute('/api/dsh-master/models', async q => (await unitFor(q)).panel.modelsView())
  getRoute('/api/dsh-master/usage', async q => (await unitFor(q)).panel.usageView())
  getRoute('/api/dsh-master/projects', () => ({ projects: projectList(), legacyMaster: legacyMode === 'off' ? null : legacy.core.masterId }))
  // 会话标题栏按钮 / 左侧入口用：这个会话是谁、归哪个总管
  getRoute('/api/dsh-master/whoami', async q => { const sid = q.get('session') ?? ''; const u = await unitForSession(sid); return { role: u.core.roleOf(sid) ?? null, master: u.core.masterId, project: u.project?.id ?? null, stopped: !!(u.project && stoppedInfo(u.store)) } })
  getRoute('/api/dsh-master/dream', async q => { const u = await unitFor(q); const v = u.dream.view(); const p = v.last?.model ? u.core.priceByKey(v.last.model) : undefined
    return { ...v, currency: ports.currency(), last: v.last && p && v.last.usage ? { ...v.last, cost: costOf(v.last.usage, p) } : v.last } })
  // G27：两个确认框里要列的东西
  getRoute('/api/dsh-master/stop-preview', async q => stopPreview(await unitFor(q)))
  getRoute('/api/dsh-master/continue-preview', async q => continuePreview(await unitFor(q)))
  // 用户消息里的 G / Q 标签用：只给编号表（闸门标题 / 状态 / 产物、Q 问题），不给正文
  getRoute('/api/dsh-master/refs', async q => { const u = await unitFor(q); return { master: u.core.masterId, project: u.project?.id ?? null, gateIndex: u.panel.gateIndex(), askIndex: u.panel.askIndex() } })
  // @ 菜单候选（按会话：总管列全部未结 + 近 7 天，执行会话只列派给它的，不在花名册的不列）与每轮末尾小标签 —— 按会话所属的单元
  getRoute('/api/dsh-master/candidates', q => { const s = q.get('session') ?? ''; const u = unitOf(s); return { tasks: u ? u.attrib.candidatesFor(s) : [] } })
  getRoute('/api/dsh-master/turn', q => { const s = q.get('session') ?? ''; return (unitOf(s) ?? legacy).panel.turnFull(s, Number(q.get('turn'))) })
  getRoute('/api/dsh-master/turns', q => { const s = q.get('session') ?? ''; const u = unitOf(s); return { turns: u ? u.attrib.turnsOf(s) : [] } })
  ctx.effect(() => ctx.connection.fetch.register({ path: '/api/dsh-master/action', methods: ['POST'], requestBody: 'buffered', fetch: async (req: Request) => {
    const bad = checkPost(req); if (bad) { await drain(req, PANEL_LIMITS.actionBytes); return reply(403, { error: bad, code: 'forbidden' }) }
    const raw = await readLimited(req, PANEL_LIMITS.actionBytes); if (raw === 'too_large') return reply(413, { error: '请求体太大', code: 'too_large' })
    let body: unknown; try { body = JSON.parse(raw.toString('utf8')) } catch { return reply(400, { error: '不是合法 JSON', code: 'bad_json' }) }
    const a = validateAction(body); if ('error' in a) return reply(400, { error: a.error, code: 'bad_action' })
    try {
      const u = await unitFor(new URL(req.url).searchParams)
      if (u === legacy && legacyArchived) return reply(409, { error: '旧单元已存档（只读），不能再改', code: 'archived' })
      if (u === legacy && legacyMode === 'off') return reply(409, { error: '没有启用旧单元：先用「dsh-master 总管」预设新建会话开张一个项目', code: 'legacy-off' })
      if (a.action === 'pause') return reply(200, { ok: true, ...await pauseUnit(u, 'user', a.reason) })
      if (a.action === 'resume') return reply(200, { ok: true, ...await resumeUnit(u, 'user') })
      if (a.action === 'stop-all') return reply(200, { ok: true, ...await stopUnit(u) })
      if (a.action === 'continue-all') return reply(200, { ok: true, ...await continueUnit(u) })
      return reply(200, await u.panel.act(a))
    } catch (e) { return failed(e) }
  } }))

  if (config.debugControl) registerDebug(ctx, { units, legacy, unitOf, ports, heavy, registry, waiting, rescanWaiting, onSessionCreated, startup, openLog })
}

/** 调试接口：读宿主里一个会话的记录（用户消息、助手消息、工具调用 / 结果）。 */
async function hostHistory(ctx: any, sid: string): Promise<unknown[]> {
  const out: unknown[] = []
  await ctx.sessionPersistence.flush()
  const h = await ctx.sessionPersistence.open(sid, 'read')
  try {
    for (let o = 0; ;) { const { events } = await h.read(o, 512); if (!events.length) break
      for (const e of events) {
        if (e.type === 'user/message') out.push({ type: e.type, id: e.data?.id, source: e.data?.source?.kind, text: (e.data?.content ?? []).map((c: any) => c.text ?? '').join('') })
        else if (e.type === 'assistant/message') out.push({ type: e.type, text: (e.data?.message?.content ?? []).map((c: any) => c.text ?? '').join('') })
        else if (e.type === 'tool/call' || e.type === 'tool/result') out.push({ type: e.type, data: JSON.stringify(e.data).slice(0, e.type === 'tool/result' ? 8000 : 600) }) // G23：master_sessions 带用量后结果常超 600 字（仅调试接口）
      }
      o += events.length }
  } finally { if (typeof h[Symbol.asyncDispose] === 'function') await h[Symbol.asyncDispose](); else await h.close?.() }
  return out
}

/** G21：降级模式下的测试驱动接口（配置里显式打开才有）：就绪（带 locked）、给会话发消息、读会话记录。 */
function registerLockedDebug(ctx: any): void {
  const json = (res: ServerResponse, code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(v)) }
  const body = (req: IncomingMessage) => new Promise<any>((ok, bad) => { let s = ''; req.on('data', c => { s += c; if (s.length > 131072) bad(new Error('too big')) }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}) } catch (e) { bad(e) } }) })
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/dsh-master-debug', auth: 'anonymous', handler: async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '')
      if (host !== '127.0.0.1' && host !== 'localhost') return json(res, 403, { error: 'loopback only' })
      const url = new URL(req.url ?? '/', 'http://x'); const p = url.pathname.slice('/dsh-master-debug'.length)
      if (p === '/ready') return json(res, 200, { ready: true, locked: true })
      if (p === '/history') return json(res, 200, await hostHistory(ctx, url.searchParams.get('sessionId') ?? MASTER_ID))
      if (p === '/prompt') {
        const b = await body(req)
        return json(res, 200, await ctx.sessionController.prompt({ requestId: b.requestId ?? `dbg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, sessionId: b.sessionId, mode: b.mode ?? 'queue', content: [{ type: 'text', text: b.text }] }, AbortSignal.timeout(30_000)))
      }
      return json(res, 503, { error: 'dsh-master 在降级模式（状态目录被占着）', locked: true })
    } catch (e: any) { return json(res, 500, { error: String(e?.message ?? e) }) }
  } }))
}

/** 测试驱动接口：只认 127.0.0.1 / localhost，配置里显式打开才有。?project=<ID> 选项目单元，不带就是旧单元。 */
function registerDebug(ctx: any, d: { units: Map<string, Unit>; legacy: Unit; unitOf: (s?: string) => Unit | undefined; ports: DshPorts; heavy: HeavyQueue; registry: ProjectRegistry; waiting: WaitingTracker; rescanWaiting: () => Promise<unknown>; onSessionCreated: (s: any) => Promise<unknown>; startup: { ready: boolean }; openLog: unknown[] }): void {
  const { waiting, rescanWaiting, ports } = d
  const json = (res: ServerResponse, code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(v)) }
  const body = (req: IncomingMessage) => new Promise<any>((ok, bad) => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 131072) bad(new Error('too big')) }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}) } catch (e) { bad(e) } })
  })
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/dsh-master-debug', auth: 'anonymous', handler: async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '')
      if (host !== '127.0.0.1' && host !== 'localhost') return json(res, 403, { error: 'loopback only' })
      const url = new URL(req.url ?? '/', 'http://x'); const p = url.pathname.slice('/dsh-master-debug'.length)
      const pj = url.searchParams.get('project')
      const u = pj ? d.units.get(pj) : d.legacy
      if (!u) return json(res, 404, { error: `没有项目 ${pj}` })
      const { core, store, mem, patrol } = u
      if (p === '/state') return json(res, 200, core.snapshot())
      if (p === '/ready') return json(res, 200, { ready: d.startup.ready })
      if (p === '/open-log') return json(res, 200, d.openLog)
      if (p === '/projects') return json(res, 200, { registry: d.registry.list(), units: [...d.units.keys()] })
      if (p === '/patrol') return json(res, 200, { result: patrol.tick(), findings: patrol.findings() })
      // G11-5：两版条目形状不同（0.2.2 的会话在 target 里、status 多了 paused / ended）⇒ 调试接口统一补上 sessionId、把非 active 写成 inactive，原值放 rawStatus
      if (p === '/schedules') { const sc = ctx.get?.('schedule'); return json(res, 200, sc ? (await sc.catalog()).map((c: any) => { const e = normEntry(c); return { ...c, sessionId: e.sessionId, status: e.active ? 'active' : 'inactive', rawStatus: c.status } }) : null) }
      if (p === '/mem') return json(res, 200, { devlog: mem.listDevlog().map(r => mem.indexLine(r)), memories: mem.listMemories(), check: mem.check(), docs: mem.docs.root })
      if (p === '/events') return json(res, 200, store.events({ type: url.searchParams.get('type') ?? undefined }).map(e => ({ ...e, data: JSON.parse(e.data) })))
      if (p === '/heavy') return json(res, 200, d.legacy.store.heavyJobs())
      if (p === '/waiting') return json(res, 200, waiting.list())
      if (p === '/waiting-rescan') { for (const w of waiting.list()) if (w.backfilled) waiting.end(w.key); return json(res, 200, { result: await rescanWaiting(), waiting: waiting.list() }) }
      if (p === '/waiting-forget') { for (const w of waiting.list()) waiting.end(w.key); return json(res, 200, { ok: true }) } // 模拟插件刚启动、记录器是空的
      if (p === '/model') { // G20：宿主里某个会话实际的模型、全局默认模型、宿主支不支持单独选（只读）
        const sid = url.searchParams.get('sessionId') ?? ''
        const pick = (v: any) => v && typeof v.provider === 'string' && typeof v.model === 'string' ? { provider: v.provider, model: v.model } : null
        let current = null
        if (sid) { const r = await (ctx as any).sessionController.resolveAgent(sid); if (!('error' in r)) { try { current = pick(r.agent.model?.current?.()) } catch { /* 0.2.1 */ } } }
        let def = null; try { def = pick(await ctx.get?.('agentDefaultModel')?.currentSelection?.()) } catch { /* 拿不到 */ }
        return json(res, 200, { supported: await ports.modelSupported(sid || 'master'), current, default: def })
      }
      if (p === '/host-sessions') return json(res, 200, await (ctx as any).sessionController.list({}, AbortSignal.timeout(10_000)))
      if (p === '/status') return json(res, 200, { [core.masterId]: ports.status(core.masterId), ...Object.fromEntries(store.listSessions().map(s => [s.id, ports.status(s.id)])) })
      if (p === '/history') return json(res, 200, await hostHistory(ctx, url.searchParams.get('sessionId') ?? core.masterId))
      if (req.method !== 'POST') return json(res, 405, {})
      if (p === '/redeliver') { // 绕过库直接再投一次已投过的消息：验证 DSH 侧按消息 ID 去重
        const b = await body(req)
        const dl = store.getDelivery(b.key)
        if (!dl) return json(res, 404, { error: 'no such delivery' })
        return json(res, 200, { result: await ports.deliver({ to: dl.to_id, messageId: `dsh-master:${dl.key}`, text: dl.text, mode: dl.mode, summary: dl.summary }) })
      }
      if (p === '/create') { // 建一个会话（不在花名册里）。带 preset 时用那个预设（dsh-master-master ⇒ 开张）
        const b = await body(req)
        const ws = await ctx.workspaceRegistry.create(b.cwd)
        const v = await ctx.sessionController.create({ sessionId: b.id, workspaceId: ws.id, ...(b.preset ? { agentPreset: b.preset } : {}) })
        return json(res, 200, v)
      }
      if (p === '/select-preset') { // 照界面的做法：在还没开始第一轮的会话上切预设（宿主记一条 agent-preset/selected）
        const b = await body(req)
        const r = await ctx.sessionController.resolveAgent(b.sessionId)
        if ('error' in r) return json(res, 404, { error: r.error?.code })
        const presets = ctx.get?.('agentPresets')
        if (!presets?.select) return json(res, 500, { error: 'agentPresets 服务不在' })
        return json(res, 200, { selected: await presets.select(r.agent, b.preset) })
      }
      if (p === '/prompt') {
        const b = await body(req)
        const v = await ctx.sessionController.prompt({ requestId: b.requestId ?? `dbg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, sessionId: b.sessionId, mode: b.mode ?? 'queue', content: [{ type: 'text', text: b.text }] }, AbortSignal.timeout(30_000))
        return json(res, 200, v)
      }
      return json(res, 404, { p })
    } catch (e: any) { return json(res, 500, { error: String(e?.message ?? e) }) }
  } }))
}
