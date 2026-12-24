/**
 * G29 通知的常驻部分：网页开着就一直在，不跟看板走（切到别的标签、整页，看板会被卸载）。
 * - 一次看所有项目（/api/dsh-master/attention），开关一处管全部，默认关。
 * - 「提醒过哪些」记在浏览器里（localStorage）：切走再回来、刷新网页、重启 DSH 都不漏、不重弹；事情了结了就从记录里去掉。
 * - 开着几个网页时只由一个发：Web Locks 排队拿锁，拿着的关了下一个自动接上；切到前台的那个抢过来（后台标签页会被浏览器降速）。
 */
export interface AttentionItem { key: string; project: string; master: string; kind: 'ask' | 'task' | 'wait'; text: string; task?: string; ask?: number; code?: string; session?: string
  /** 已经选了、在等 10 秒发出的：不提醒，也不算件数；撤回以后也不当新的。 */
  quiet?: boolean }
export interface Attention { ready: boolean; items: AttentionItem[]; /** 这次没读出来的项目：它们提醒过的先留着，别当成了结了 */ failed: string[] }
export interface Seen { keys: string[]; sentAt: number }
export interface NotifyMsg { title: string; body: string; tag: string; items: AttentionItem[] }
export const NOTIFY_WINDOW_MS = 60_000
const MAX_LINES = 5

/** 看一遍该不该弹（纯函数）。seen 为空 ⇒ 刚打开开关：现有的都算看过，不弹。60 秒内的合并成一条；没到 60 秒的先不记，下次还在才弹。 */
export function notifyStep(seen: Seen | null, a: Attention, now: number, windowMs = NOTIFY_WINDOW_MS): { seen: Seen; msg?: NotifyMsg } {
  if (!seen) return { seen: { keys: a.items.map(x => x.key), sentAt: 0 } }
  const here = new Set(a.items.map(x => x.key)); const failed = new Set(a.failed)
  const keys = new Set(seen.keys.filter(k => here.has(k) || failed.has(k.slice(0, k.indexOf('|')))))
  for (const x of a.items) if (x.quiet) keys.add(x.key)
  const fresh = a.items.filter(x => !keys.has(x.key)); const since = now - seen.sentAt
  if (!fresh.length || (since >= 0 && since < windowMs)) return { seen: { keys: [...keys], sentAt: seen.sentAt } }
  for (const x of fresh) keys.add(x.key)
  const one = fresh.length === 1
  return { seen: { keys: [...keys], sentAt: now }, msg: {
    title: one ? `总管看板 · ${fresh[0]!.project}` : `总管看板：${fresh.length} 件事`,
    body: fresh.slice(0, MAX_LINES).map(x => one ? x.text : `[${x.project}] ${x.text}`).join('\n') + (fresh.length > MAX_LINES ? `\n……还有 ${fresh.length - MAX_LINES} 件` : ''),
    tag: `dsh-master:${fresh[0]!.key}`, items: fresh } }
}
export const attentionCount = (a: Attention | undefined): number => a?.items.filter(x => !x.quiet).length ?? 0

export interface NotifyEnv {
  fetch: () => Promise<Attention>
  now: () => number
  read: (key: string) => string | null
  write: (key: string, v: string | null) => void
  supported: boolean
  permission: () => string
  ask: () => Promise<string>
  /** 弹一条；弹不了就抛错（记录不动，下次再试）。 */
  show: (msg: NotifyMsg) => void
  visible: () => boolean
  onVisible: (fn: () => void) => () => void
  onStorage: (fn: () => void) => () => void
  every: (ms: number, fn: () => void) => () => void
  locks?: { request: (name: string, opts: any, fn: () => Promise<void>) => Promise<unknown> } | undefined
}
export const NOTIFY_PREF = 'dsh-master.notify'
export const NOTIFY_SEEN = 'dsh-master.notify.seen'
const LOCK = 'dsh-master.notify'
/** G33：浏览器拦了通知时怎么开。以前点了拒绝，按钮一直停在「通知：关」，再点也没反应，用户不知道为什么。 */
export const NOTIFY_BLOCKED = '浏览器拦了这个网站的通知（以前问的时候点了拒绝）。点地址栏左边的图标，打开「网站设置」，把「通知」改成「允许」。改好回到这里，按钮会自己恢复；要是写着「通知：关」，再点一次就开。'
export const notifyLabel = (v: { on: boolean; blocked: boolean }): string => v.on ? '通知：开' : v.blocked ? '通知：被浏览器拦了' : '通知：关'

export class Notifier {
  private subs = new Set<() => void>(); private offs: Array<() => void> = []
  private leader = false; private release: (() => void) | undefined; private queued: AbortController | undefined
  private busy = false; private skip = 0; private fails = 0; private gone = false
  /** 给界面用的快照：开关、支不支持、件数。换了才换对象。 */
  view: { on: boolean; supported: boolean; count: number; /** G33：浏览器里明确拒绝了 */ blocked: boolean }
  constructor(private readonly env: NotifyEnv, private readonly pollMs = 5000, private readonly timeoutMs = 15_000) {
    this.view = { on: this.isOn(), supported: env.supported, count: 0, blocked: this.isBlocked() }
  }
  private isOn(): boolean { return this.env.supported && this.env.read(NOTIFY_PREF) === '1' && this.env.permission() === 'granted' }
  private isBlocked(): boolean { return this.env.supported && this.env.permission() === 'denied' }
  private set(x: Partial<Notifier['view']>): void {
    const v = { ...this.view, ...x }; if (v.on === this.view.on && v.count === this.view.count && v.blocked === this.view.blocked) return
    this.view = v; for (const f of this.subs) f()
  }
  subscribe = (f: () => void) => { this.subs.add(f); return () => { this.subs.delete(f) } }
  snapshot = () => this.view
  get isLeader(): boolean { return this.leader }

  start(): () => void {
    this.offs = [
      this.env.every(this.pollMs, () => { void this.poll() }),
      this.env.onStorage(() => this.sync()),
      this.env.onVisible(() => { this.sync(); if (this.view.on && !this.leader) void this.contend(true); this.skip = 0; void this.poll() }),
    ]
    this.sync(); void this.poll()
    return () => { this.gone = true; for (const f of this.offs) f(); this.drop() }
  }
  /** 开关在别的网页里改了、权限变了，都在这里对齐。 */
  private sync(): void {
    const on = this.isOn(); this.set({ on, blocked: this.isBlocked() })
    if (on && !this.leader && !this.queued) void this.contend(false)
    if (!on) this.drop()
  }
  private drop(): void { this.leader = false; this.queued?.abort(); this.queued = undefined; this.release?.(); this.release = undefined }
  private async contend(steal: boolean): Promise<void> {
    if (this.gone || !this.isOn()) return
    if (!this.env.locks) { this.leader = true; return } // 老浏览器没有锁：各发各的，靠同一份记录和同一个 tag 压住重复
    this.queued?.abort(); const ctl = new AbortController(); this.queued = ctl
    try {
      await this.env.locks.request(LOCK, steal ? { steal: true } : { signal: ctl.signal }, () => {
        if (this.queued !== ctl || this.gone) return Promise.resolve()
        this.leader = true; return new Promise<void>(r => { this.release = r })
      })
    } catch { /* 被别的网页抢走，或者自己不排了 */ }
    if (this.queued !== ctl) return // 已经换了一轮
    this.queued = undefined; this.leader = false; this.release = undefined
    if (!this.gone && this.isOn()) void this.contend(false)
  }

  /** G30：接口可能一直不返回（网络卡死）。不设时限的话 busy 一直是 true，以后每轮都跳过，通知就停了。 */
  private async load(): Promise<Attention> {
    let t: ReturnType<typeof setTimeout> | undefined
    try { return await Promise.race([this.env.fetch(), new Promise<never>((_, bad) => { t = setTimeout(() => bad(new Error('接口太久没返回')), this.timeoutMs) })]) } finally { clearTimeout(t) }
  }
  async poll(): Promise<void> {
    if (this.busy || this.gone) return
    if (this.skip > 0) { this.skip--; return }
    this.sync()
    if (!this.leader && !this.env.visible()) return // 后台、又不归它发的网页不用查
    this.busy = true
    try {
      const a = await this.load(); this.fails = 0
      if (this.gone || !a.ready) return // DSH 刚启动、项目还没读全：不看，免得把没读到的当成了结了
      this.set({ count: attentionCount(a) })
      if (!this.leader || !this.isOn()) return
      const r = notifyStep(this.seen(), a, this.env.now())
      if (r.msg) this.env.show(r.msg)
      this.save(r.seen)
    } catch { this.fails++; this.skip = Math.min(2 ** this.fails, 12) - 1 } finally { this.busy = false }
  }
  private seen(): Seen | null {
    try { const v = JSON.parse(this.env.read(NOTIFY_SEEN) ?? 'null'); return v && Array.isArray(v.keys) ? { keys: v.keys.map(String), sentAt: Number(v.sentAt) || 0 } : null } catch { return null }
  }
  private save(s: Seen): void { const v = JSON.stringify(s); if (v !== this.env.read(NOTIFY_SEEN)) this.env.write(NOTIFY_SEEN, v) }

  /** 看板上的开关。打开时先把现有的都记成看过。 */
  async toggle(): Promise<void> {
    if (!this.env.supported) return
    if (this.view.on) { this.env.write(NOTIFY_PREF, null); this.env.write(NOTIFY_SEEN, null); this.sync(); return }
    if (await this.env.ask().catch(() => 'denied') !== 'granted') { this.sync(); return }
    const a = await this.load().catch(() => undefined)
    if (a?.ready) this.save(notifyStep(null, a, this.env.now()).seen); else this.env.write(NOTIFY_SEEN, null)
    this.env.write(NOTIFY_PREF, '1'); this.sync()
    if (!this.leader) void this.contend(true) // 正看着的这个网页来发
  }
}

/** 真浏览器里的那一份。 */
export function browserEnv(fetchAttention: () => Promise<Attention>, onClick: (msg: NotifyMsg) => void): NotifyEnv {
  const w = window as any
  return {
    fetch: fetchAttention, now: () => Date.now(), supported: 'Notification' in w && w.isSecureContext !== false,
    read: k => { try { return localStorage.getItem(k) } catch { return null } },
    write: (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v) } catch { /* 隐私模式等 */ } },
    permission: () => w.Notification?.permission ?? 'denied', ask: () => w.Notification.requestPermission(),
    show: msg => { const n = new w.Notification(msg.title, { body: msg.body, tag: msg.tag }); n.onclick = () => { try { w.focus() } catch {} ; try { n.close() } catch {} ; onClick(msg) } },
    visible: () => document.visibilityState !== 'hidden',
    onVisible: fn => { const f = () => { if (document.visibilityState !== 'hidden') fn() }; document.addEventListener('visibilitychange', f); return () => document.removeEventListener('visibilitychange', f) },
    onStorage: fn => { const f = (e: StorageEvent) => { if (e.key === null || e.key === NOTIFY_PREF) fn() }; w.addEventListener('storage', f); return () => w.removeEventListener('storage', f) },
    every: (ms, fn) => { const t = setInterval(fn, ms); return () => clearInterval(t) },
    locks: w.navigator?.locks,
  }
}
