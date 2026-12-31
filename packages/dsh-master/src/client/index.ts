/**
 * dsh-master 看板（浏览器端，G4c）：原生对话为主，看板退成右侧栏。
 * - 右侧栏标签「总管看板」：任务列表 / 任务时间线 / 会话；没有聊天输入框（说话一律回原生对话）。
 * - 只靠侧栏就能读完一件任务：时间线每条可就地展开全文（回报、验收、等你定、转交的消息、归到它的对话轮次）；
 *   顶部固定「产物」列表（宿主预览）和「打开执行会话 ↗」。
 * - @ 菜单多一组「任务」；发出的 @任务 在历史消息里显示成小标签；每轮末尾显示「归到 T005 · 依据」。
 * - 宿主提供 React 和 primitives（MarkdownText）；时间全用服务端给的北京时间。
 */
import * as React from 'react'
import { findPaths } from '../paths.ts'
import { NEEDS_YOU, needsYou, needYouCount, stateLabel, listGroups, orphanAsks, matchTasks, filterOptions } from '../board-groups.ts'
import { HOST_MODEL_SELECTION_PATH } from '../model-hints.ts'
import { money, tokens, usageText } from '../cost.ts'
import { Notifier, browserEnv, notifyLabel, NOTIFY_BLOCKED, type AttentionItem } from './notify.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
const h = React.createElement
declare const require: (id: string) => any
type Ctx = any

export { findPaths }
export const BOARD_KIND = 'dsh-master-board'
const TAB_ID = 'dsh-master-board'
/** 旧单元的总管 ID；项目单元的总管从 state 里来（BoardCtx）。只在拿不到上下文时兜底。 */
const LEGACY_MASTER = 'master'
/** G6-3 看板上下文：当前会话、这个单元的总管、闸门 / Q 编号表。看板组件树里都用它，不再写死 master。 */
export interface BoardContext { sid?: string; master: string; project?: { id: string; root: string } | null; gateIndex: Record<string, any>; askIndex: Record<string, any>; readonly?: boolean; stopped?: boolean }
const BoardCtx = React.createContext<BoardContext>({ master: LEGACY_MASTER, gateIndex: {}, askIndex: {} })
const useBoard = () => React.useContext(BoardCtx)
/** 看板接口都带上当前会话（服务端按它选单元：项目 / 旧单元）。 */
export const withSession = (url: string, sid?: string) => sid ? `${url}${url.includes('?') ? '&' : '?'}session=${encodeURIComponent(sid)}` : url

// ---------------- 数据 ----------------
// G21：插件进了降级模式（状态目录被占着）时接口回 503 + code=state-locked，错误上带着锁的信息给横幅用
const getJson = async (p: string) => { const r = await fetch(p, { credentials: 'same-origin', headers: { accept: 'application/json' } }); const v = await r.json(); if (!r.ok) { const e: any = new Error(v.error ?? `HTTP ${r.status}`); if (v.code === 'state-locked') e.locked = v; throw e } return v }
const postJson = async (p: string, body: unknown) => {
  const r = await fetch(p, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-dsh-master': '1' }, body: JSON.stringify(body) })
  const v = await r.json().catch(() => ({})); if (!r.ok) throw new Error(v.error ?? `HTTP ${r.status}`); return v
}

/** 'YYYY-MM-DD HHMM'（北京时间）→ 'MM-DD HH:MM'；和 today 同一天的只留 'HH:MM' */
export const showTime = (s?: string, today?: string) => {
  if (!s || !/^\d{4}-\d\d-\d\d \d{4}$/.test(s)) return s ?? ''
  const hm = `${s.slice(11, 13)}:${s.slice(13, 15)}`
  return today && s.slice(0, 10) === today.slice(0, 10) ? hm : `${s.slice(5, 10)} ${hm}`
}
const stateTone = (st: string) => st === '完成' ? 'ok' : st === '取消' ? 'mute' : ['受阻', '失败'].includes(st) ? 'bad' : NEEDS_YOU.has(st) ? 'wait' : 'run'
const who = (id: string, master: string) => id === master ? '总管' : id === 'user' ? '你' : id

// ---------------- 文件预览 ----------------
const enc = (seg: string) => encodeURIComponent(seg).replace(/%3A/gi, ':')
/** 宿主预览的文件地址，一律写绝对路径：DSH 0.4.0 起相对路径打不开（右侧空着、不报错），旧版绝对路径也认（G37）。 */
export function fileAddress(sessionId: string, cwd: string | undefined, p: string): string {
  const slash = (x: string) => /^([A-Za-z]:|\\\\)/.test(cwd ?? '') || /^([A-Za-z]:|\\\\)/.test(x) ? x.replace(/\\/g, '/') : x // Windows 才换；别的系统上 \ 是合法文件名
  const f = slash(p), root = slash(cwd ?? '').replace(/\/+$/, '')
  const abs = !root || f.startsWith('/') || /^[A-Za-z]:\//.test(f) ? f : `${root}/${f.replace(/^(\.\/)+/, '')}`
  return `dsh-resource://file/session/${enc(sessionId)}/${abs.split('/').map(enc).join('/')}`
}
/** 显示时去掉插件消息头（库里的原文不动）。 */
export function stripHeader(text: string): string {
  return text.replace(/^\[dsh-master 消息 ·[^\]\n]*\]（消息键 [^）\n]*）\s*/, '')
}

// ---------------- Markdown 预处理（G5-E）----------------
/** 按代码段切开：奇数段是代码（``` 围栏或 `行内`），预处理只动非代码段。 */
function splitCode(text: string): string[] { return text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/) }
const mapProse = (text: string, f: (s: string) => string) => splitCode(text).map((seg, i) => (i % 2 ? seg : f(seg))).join('')
/**
 * 单星号：宿主 MarkdownText 把 `5*3*2` 渲染成「5 斜体3 2」（实测）。字母 / 数字中间的 * 先转义成 \*，
 * `*x*`（前后有空格或标点）照样是斜体；代码里的不动。
 */
export function escapeIntrawordStars(text: string): string {
  return mapProse(text, seg => seg.replace(/(?<=[0-9A-Za-z])\*(?=[0-9A-Za-z])/g, '\\*'))
}
/** 正文里的 #编号（属于当前时间线的）变成宿主能点的相对链接 dshm-item/编号；「等你定 #N」这类问题编号、代码里的不动。 */
const NO_RE = /(?<![\w#/&\[(])(?<!等你定\s?)#(\d{1,9})(?![\w-])/g
export function linkItemNos(text: string, nos: ReadonlySet<number>): string {
  return mapProse(text, seg => seg.replace(NO_RE, (m, d) => (nos.has(Number(d)) ? `[#${d}](dshm-item/${d})` : m)))
}
/** 一行摘要用：拆成文字片段和可点的编号片段。 */
export function inlineNoParts(text: string, nos: ReadonlySet<number>): Array<string | { no: number }> {
  const out: Array<string | { no: number }> = []; let last = 0
  for (const m of text.matchAll(NO_RE)) {
    const n = Number(m[1]); if (!nos.has(n)) continue
    if (m.index! > last) out.push(text.slice(last, m.index)); out.push({ no: n }); last = m.index! + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}
/**
 * 宿主把 [文字](路径) 渲染成按钮，点了把原样路径交给 openFile（实测：相对、绝对、隐藏路径、../ 都会交过来）。
 * 这里决定能不能打开：只放行花名册会话工作目录和插件 docs 目录里面的文件；含 ..、含以 . 开头的段（相对根目录之后）、带协议的一律拒绝。
 * 相对路径按 base（消息作者的工作目录）解析。
 */
export function checkPath(p: string, roots: string[], base?: string): { ok: true; abs: string } | { ok: false; why: string } {
  const raw = p.trim()
  if (!raw) return { ok: false, why: '空路径' }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return { ok: false, why: '不是文件路径' }
  if (raw.split('/').some(x => x === '..')) return { ok: false, why: '含 ..' }
  const abs = raw.startsWith('/') ? raw : base ? `${base.replace(/\/+$/, '')}/${raw.replace(/^\.\//, '')}` : ''
  if (!abs) return { ok: false, why: '相对路径找不到基准目录' }
  const clean = abs.replace(/\/\.\//g, '/').replace(/\/{2,}/g, '/')
  const root = roots.map(r => r.replace(/\/+$/, '')).filter(Boolean).sort((a, b) => b.length - a.length).find(r => clean.startsWith(r + '/'))
  if (!root) return { ok: false, why: '不在允许的目录里（会话工作目录或插件 docs 目录）' }
  if (clean.slice(root.length + 1).split('/').some(x => x.startsWith('.'))) return { ok: false, why: '含隐藏目录或隐藏文件' }
  return { ok: true, abs: clean }
}

// ---------------- G6-3 闸门 / 等你定编号：标签和卡片 ----------------
const GATE_SRC = String.raw`G\d+(?:[a-z]|-\d+)?`
const TASK_SRC = String.raw`T\d{3,}|L\d{4}-\d+`
/**
 * 认三种写法：跨任务 `T013·G14` / `T013 G14` / `T013-G14`、待定问题 `Q1105-2`、本任务里光写的 `G14`。
 * 前后都卡边界：前面不能是字母数字 . / * · -（文件名、路径、粗体、别的编号里的不认），后面不能是字母数字、*，也不能是 . 或 - 再接字母数字（G14.html、G5_report.md）。
 */
export const REF_RE = new RegExp(String.raw`(?<![\w./*·-])(?:(${TASK_SRC})[·\s-](${GATE_SRC})|(Q\d{4}-\d{1,3})|(${GATE_SRC}))(?![\w*]|[.-][A-Za-z0-9])`, 'g')
export type Ref = { kind: 'gate'; task: string; gate: string } | { kind: 'q'; code: string }
/** 只认能在编号表里查到的；光写的 Gn 只在有「本任务」时认。返回文字片段和编号片段。 */
export function refParts(text: string, idx: { gateIndex: Record<string, any>; askIndex: Record<string, any> }, curTask?: string): Array<string | { ref: Ref; text: string }> {
  const out: Array<string | { ref: Ref; text: string }> = []; let last = 0
  for (const m of text.matchAll(REF_RE)) {
    let ref: Ref | undefined
    if (m[1] && m[2] && idx.gateIndex[m[1]]?.gates?.[m[2]]) ref = { kind: 'gate', task: m[1], gate: m[2] }
    else if (m[3] && idx.askIndex[m[3]]) ref = { kind: 'q', code: m[3] }
    else if (m[4] && curTask && idx.gateIndex[curTask]?.gates?.[m[4]]) ref = { kind: 'gate', task: curTask, gate: m[4] }
    if (!ref) continue
    if (m.index! > last) out.push(text.slice(last, m.index)); out.push({ ref, text: m[0] }); last = m.index! + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}
/** 全文（Markdown）用：认出的编号变成宿主能点的相对链接 dshm-gate/<任务>/<闸门>、dshm-q/<编号>；代码里的不动。 */
export function linkRefs(text: string, idx: { gateIndex: Record<string, any>; askIndex: Record<string, any> }, curTask?: string): string {
  return mapProse(text, seg => refParts(seg, idx, curTask).map(p => typeof p === 'string' ? p
    : p.ref.kind === 'gate' ? `[${p.text}](dshm-gate/${p.ref.task}/${p.ref.gate})` : `[${p.text}](dshm-q/${p.ref.code})`).join(''))
}
export function refTitle(ref: Ref, idx: { gateIndex: Record<string, any>; askIndex: Record<string, any> }): string {
  if (ref.kind === 'gate') { const g = idx.gateIndex[ref.task]?.gates?.[ref.gate]; return g ? `${ref.task}·${ref.gate} · ${g.title}（${g.status}）` : `${ref.task}·${ref.gate}` }
  const a = idx.askIndex[ref.code]; return a ? `${ref.code} · ${a.question}（${a.state === 'answered' ? askOutcome(a) : '待定'}）` : ref.code
}
/** 卡片位置：按被点的那个标签定位（键盘触发、脚本触发的点击没有鼠标坐标）。 */
const at = (e: any) => { const r = e?.currentTarget?.getBoundingClientRect?.(); return r ? { x: r.left + 8, y: r.bottom - 6 } : { x: e?.clientX ?? 40, y: e?.clientY ?? 120 } }
/** 卡片（全局一张）：点了标签打开，Esc / 点外面 / 滚动 / 切换视图就关。 */
let card: { ref: Ref; x: number; y: number; at: number } | null = null
const cardSubs = new Set<() => void>()
const setCard = (c: typeof card) => { card = c; cardSubs.forEach(f => f()) }
function useCard() { return React.useSyncExternalStore(cb => { cardSubs.add(cb); return () => { cardSubs.delete(cb) } }, () => card) }
/** 用户消息里的标签点了：打开看板（定位到那个任务）再弹卡片。 */
export function openRefCard(ref: Ref, x = 40, y = 120) {
  if (ref.kind === 'gate') openBoard(ref.task); else openBoard()
  setCard({ ref, x, y, at: Date.now() })
}
/** 一行文字里的 #编号和 G / Q 编号都变成按钮。每个按钮把自己的值存进自己的 const（别引用循环变量）。 */
function RefText({ text, nos, onNo, curTask }: { text: string; nos?: ReadonlySet<number>; onNo?: (n: number) => void; curTask?: string }) {
  const b = useBoard()
  return h(React.Fragment, null, ...refParts(text, b, curTask).flatMap((part, i): any[] => {
    if (typeof part !== 'string') {
      const ref = part.ref
      return [h('button', { key: `ref-${i}`, className: 'dshm-ref', 'data-ref': ref.kind === 'gate' ? `${ref.task}/${ref.gate}` : ref.code, title: refTitle(ref, b),
        onClick: (e: any) => { e.stopPropagation(); setCard({ ref, ...at(e), at: Date.now() }) } }, part.text)]
    }
    if (!nos || !onNo) return [part]
    return inlineNoParts(part, nos).map((q, j) => {
      if (typeof q === 'string') return q
      const n = q.no
      return h('button', { key: `no-${i}-${j}-${n}`, className: 'dshm-nolink', 'data-jump-no': n, onClick: () => onNo(n), title: `跳到 #${n}` }, `#${n}`)
    })
  }))
}
function RefCard({ sessions }: { sessions: any[] }) {
  const c = useCard(); const b = useBoard()
  React.useEffect(() => {
    if (!c) return
    const close = () => setCard(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    const onDown = (e: MouseEvent) => { if (!(e.target as HTMLElement)?.closest?.('[data-testid=dshm-ref-card],.dshm-ref')) close() }
    document.addEventListener('keydown', onKey); document.addEventListener('mousedown', onDown, true); window.addEventListener('scroll', close, true)
    const offNav = (() => { const f = () => close(); navSubs.add(f); return () => { navSubs.delete(f) } })()
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown, true); window.removeEventListener('scroll', close, true); offNav() }
  }, [c?.at])
  if (!c) return null
  const vw = typeof window !== 'undefined' ? window.innerWidth : 400
  const style = { left: Math.max(8, Math.min(c.x - 20, vw - 308)), top: Math.max(8, c.y + 14) }
  if (c.ref.kind === 'gate') {
    const ref = c.ref; const t = b.gateIndex[ref.task]; const g = t?.gates?.[ref.gate]
    if (!g) return null
    const spec = t.spec as string | null
    return h('div', { className: 'dshm-card', 'data-testid': 'dshm-ref-card', role: 'dialog', style },
      h('div', { className: 'dshm-card-h' }, h('b', null, `${ref.task}·${ref.gate}`), ' ', g.title),
      h('div', { className: 'dshm-meta' }, `${t.title}`),
      h('div', { style: { margin: '4px 0' } }, h('span', { className: `dshm-chip ${g.status === '已验收' ? 'ok' : g.status === '打回' ? 'bad' : g.status === '进行中' ? 'wait' : 'mute'}` }, g.status)),
      h('div', { className: 'dshm-meta' }, `产物：${g.produces || '（验收时补）'}`),
      (g.outputs ?? []).length > 0 && h('div', { className: 'dshm-prod' }, ...g.outputs.map((p: string) => h('button', { key: p, className: 'dshm-link', 'data-open-path': p, title: p, onClick: () => openPath(p, sessions, undefined, b.master) }, `${p.split('/').pop()} ↗`))),
      spec && h('div', { style: { marginTop: 6 } }, h('button', { className: 'dshm-link', 'data-card-spec': '1', onClick: () => openPath(spec, sessions, b.master, b.master), title: '宿主的预览不支持跳到某一节（G6-1 实测），这里只打开任务书' }, '看任务书 ↗')))
  }
  const ref = c.ref; const a = b.askIndex[ref.code]
  if (!a) return null
  return h('div', { className: 'dshm-card', 'data-testid': 'dshm-ref-card', role: 'dialog', style },
    h('div', { className: 'dshm-card-h' }, h('b', null, ref.code), ' ', a.question),
    h('div', { className: 'dshm-meta' }, `任务 ${a.task} · 提出于 ${showTime(a.at)}`),
    h('div', { style: { marginTop: 4 } }, a.state === 'answered' ? h('span', null, h('span', { className: `dshm-chip ${['withdrawn', 'replaced'].includes(a.closedBy) ? 'mute' : 'ok'}` }, a.closedBy === 'withdrawn' ? '撤回' : a.closedBy === 'replaced' ? '作废' : '已定'), ` ${askOutcome(a)}`) : h('span', { className: 'dshm-chip wait' }, '待定')),
    h('div', { style: { marginTop: 6 } }, h('button', { className: 'dshm-link', onClick: () => { setCard(null); setNav({ view: 'task', task: a.task }) } }, `看任务 ${a.task} ↗`)))
}

// ---------------- 看板导航（模块内共享：@任务 小标签、每轮末尾标签都能让看板跳到某任务）----------------
type Nav = { view: 'list' } | { view: 'task'; task: string } | { view: 'sessions' } | { view: 'dream' }
let nav: Nav = { view: 'list' }
const navSubs = new Set<() => void>()
const setNav = (n: Nav) => { nav = n; navSubs.forEach(f => f()) }
function useNav(): Nav { return React.useSyncExternalStore(cb => { navSubs.add(cb); return () => { navSubs.delete(cb) } }, () => nav) }
let rootCtx: Ctx
/** 打开右侧栏看板（可直接定位到某任务）。 */
export function openBoard(task?: string) {
  // 不带任务号时只打开标签、不动当前视图：自动打开（总管会话 / 左侧入口的延时）不能把用户刚点开的任务弹回列表
  if (task) setNav({ view: 'task', task })
  try { rootCtx?.sidebarRight?.openTab(BOARD_KIND) } catch (e) { console.warn('[dsh-master] 打开看板失败', e) }
}
/** 打开某个会话，并（可选）往它的输入框末尾预填一段文字。 */
function openSessionWith(sessionId: string, prompt?: string) {
  const fill = () => {
    const binding = rootCtx?.sessions?.binding?.(sessionId)
    if (!binding) return false
    try { rootCtx.get('conversation').input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' }) } catch (e) { console.warn('[dsh-master] 预填失败', e) }
    return true
  }
  if (prompt && !fill()) setTimeout(fill, 800)
  try { rootCtx?.uiWorkspace?.openSession(sessionId) } catch (e) { console.warn('[dsh-master] 打开会话失败', e) }
}
/** 看板里的一行提示（路径被拒等）；4 秒后消失。 */
let notice: { text: string; at: number } | null = null
const noticeSubs = new Set<() => void>()
const showNotice = (text: string) => { const at = Date.now(); notice = { text, at }; noticeSubs.forEach(f => f()); setTimeout(() => { if (notice?.at === at) { notice = null; noticeSubs.forEach(f => f()) } }, 4000) }
/** G14 ⑨：收起 / 归档后 5 秒内可撤销（只撤最近一次） */
let undoBox: { text: string; undo: { action: string; task: string }; sid?: string | undefined; at: number } | null = null
const undoSubs = new Set<() => void>()
const showUndo = (text: string, undo: { action: string; task: string }, sid?: string) => { const at = Date.now(); undoBox = { text, undo, sid, at }; undoSubs.forEach(f => f()); setTimeout(() => { if (undoBox?.at === at) { undoBox = null; undoSubs.forEach(f => f()) } }, 5000) }
const clearUndo = () => { undoBox = null; undoSubs.forEach(f => f()) }
function useUndo() { return React.useSyncExternalStore(cb => { undoSubs.add(cb); return () => { undoSubs.delete(cb) } }, () => undoBox) }
const VIEW_ACT_TEXT: Record<string, string> = { hide: '已收起', unhide: '已取消收起', archive: '已归档', restore: '已恢复' }
function useNotice() { return React.useSyncExternalStore(cb => { noticeSubs.add(cb); return () => { noticeSubs.delete(cb) } }, () => notice) }
let docsRoot: string | null = null
/** Markdown 里点了文件链接：先过白名单再打开。 */
function openChecked(p: string, sessions: any[], prefer?: string, master = LEGACY_MASTER) {
  const base = (sessions.find(s => s.id === prefer) ?? sessions.find(s => s.id === master))?.cwd
  const r = checkPath(p, [...sessions.map(s => String(s.cwd ?? '')), ...(docsRoot ? [docsRoot] : [])], base)
  if (!r.ok) { showNotice(`没有打开「${p}」：${r.why}`); return }
  openPath(r.abs, sessions, prefer, master)
}
function openPath(p: string, sessions: any[], prefer?: string, master = LEGACY_MASTER) {
  const under = (s: any) => p.startsWith(String(s.cwd ?? '').replace(/\/+$/, '') + '/')
  const owner = sessions.find(s => s.id === prefer && under(s)) ?? sessions.find(under) ?? sessions.find(s => s.id === master)
  if (!owner) return
  try { rootCtx.get('uiWorkspace')?.openSession(owner.id) } catch {}
  setTimeout(() => { try { rootCtx.get('sidebarRight')?.openResource(fileAddress(owner.id, owner.cwd, p)) } catch (e) { console.warn('[dsh-master] 打开预览失败', e) } }, 700)
}

// ---------------- 样式（DSH 主题变量 + Claude 侧看板的状态色）----------------
const CSS = `
.dshm{--dshm-run:#3b82f6;--dshm-wait:#d29922;--dshm-ok:#2da44e;--dshm-bad:#e5534b;--dshm-line:var(--dsw-alias-border-l3,#8883);--dshm-mute:var(--dsw-alias-label-secondary,#8b8b93);
  height:100%;display:flex;flex-direction:column;box-sizing:border-box;color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:1.5;min-width:0;overflow:hidden}
.dshm *{box-sizing:border-box}
.dshm-hd{padding:10px 14px 6px;border-bottom:1px solid var(--dshm-line)}
.dshm-hd h2{font-size:15px;margin:0;font-weight:650;overflow-wrap:anywhere}
.dshm-meta{font-size:11px;color:var(--dshm-mute)}
.dshm-tools{display:flex;flex-wrap:nowrap;gap:6px;padding:8px 14px;border-bottom:1px solid var(--dshm-line);overflow-x:auto;scrollbar-width:none}
.dshm-tools::-webkit-scrollbar{display:none}
.dshm-tools.wrap{flex-wrap:wrap;overflow-x:visible}
.dshm-btn{flex:none;font:inherit;font-size:12px;padding:3px 9px;min-height:28px;border:1px solid var(--dshm-line);border-radius:6px;background:transparent;color:inherit;cursor:pointer;white-space:nowrap}
.dshm-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#8882)}
.dshm-btn:disabled{opacity:.45;cursor:default}
.dshm-btn[aria-pressed=true]{background:var(--dshm-run);border-color:var(--dshm-run);color:#fff}
.dshm-member{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;max-width:100%}.dshm-member-model select{max-width:220px;text-overflow:ellipsis}
.dshm-btn.go{background:var(--dshm-ok);border-color:var(--dshm-ok);color:#fff}
.dshm-btn.no{border-color:var(--dshm-bad);color:var(--dshm-bad)}
.dshm-btn.primary{border-color:var(--dshm-run);color:var(--dsw-alias-label-link,#6ea8fe)}
.dshm-touch .dshm-btn{min-height:36px}
.dshm-body{flex:1;min-height:0;overflow:auto}
.dshm-grp{font-size:12px;font-weight:600;color:var(--dshm-mute);padding:10px 14px 4px}
.dshm-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:2px 8px;padding:8px 14px 8px 11px;border-left:3px solid transparent;cursor:pointer;width:100%;text-align:left;background:transparent;border-top:0;border-right:0;border-bottom:0;color:inherit;font:inherit}
.dshm-row:hover{background:var(--dsw-alias-interactive-bg-hover,#8882)}
.dshm-row.need{border-left-color:var(--dshm-wait)}
.dshm-rowwrap{display:flex;align-items:stretch;flex-wrap:wrap}.dshm-rowact{border:0;background:none;color:var(--dshm-mute);cursor:pointer;padding:0 6px;font-size:12px;white-space:nowrap}.dshm-rowact:hover{color:inherit}.dshm-rowwrap>.dshm-row{flex:1;min-width:0}.dshm-focus{border:0;background:none;color:var(--dshm-mute);cursor:pointer;padding:0 12px;font-size:16px}.dshm-focus.on{color:var(--dshm-wait)}.dshm-grp-btn{display:block;width:100%;text-align:left;border:0;background:none;cursor:pointer;font:inherit;color:inherit}
.dshm-sb{padding:6px 14px 8px;border-bottom:1px solid var(--dshm-line);display:flex;flex-direction:column;gap:4px}.dshm-sb [data-live=running]{border-color:var(--dshm-run)}.dshm-sb .cnt-on{border-color:var(--dshm-wait);color:var(--dshm-wait)}.dshm-sb .cnt-bad{border-color:var(--dshm-bad);color:var(--dshm-bad)}
.dshm-rid{font-weight:700;white-space:nowrap}.dshm-rt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshm-rm{grid-column:2/4;font-size:11px;color:var(--dshm-mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshm-chip{display:inline-block;padding:0 7px;border-radius:9px;font-size:11px;color:#fff;white-space:nowrap;line-height:18px}
.dshm-chip.run{background:var(--dshm-run)}.dshm-chip.wait{background:var(--dshm-wait)}.dshm-chip.ok{background:var(--dshm-ok)}.dshm-chip.bad{background:var(--dshm-bad)}.dshm-chip.mute{background:#8889}
.dshm-gate{display:inline-block;font-size:10px;border:1px solid var(--dshm-line);border-radius:4px;padding:0 4px;margin-right:3px;color:var(--dshm-mute)}
.dshm-gate.passed{color:var(--dshm-ok);border-color:var(--dshm-ok)}.dshm-gate.current{color:var(--dshm-wait);border-color:var(--dshm-wait)}.dshm-gate.rejected{color:var(--dshm-bad);border-color:var(--dshm-bad)}
.dshm-prod{display:flex;flex-wrap:wrap;gap:4px 6px;margin-top:6px;align-items:center}
.dshm-prod .dshm-link{font-size:12px}
.dshm-ask{margin:6px 14px;border:1px dashed var(--dshm-wait);border-radius:8px;padding:8px 10px}
.dshm-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.dshm-ev{display:grid;grid-template-columns:44px minmax(0,1fr);gap:8px;padding:7px 14px;border-bottom:1px solid var(--dshm-line)}
.dshm-ev .t{color:var(--dshm-mute);font-size:11px;padding-top:1px}
.dshm-ev .k{font-size:11px;color:var(--dshm-mute);margin-right:6px}
.dshm-why{font-size:10px;color:var(--dshm-mute);border:1px solid var(--dshm-line);border-radius:4px;padding:0 4px;margin-right:6px;white-space:nowrap}
.dshm-link{color:var(--dsw-alias-label-link,#6ea8fe);cursor:pointer;background:none;border:0;padding:0;font:inherit;font-size:11px;white-space:nowrap}
.dshm-txt{overflow-wrap:anywhere;min-width:0}
.dshm-no{color:var(--dshm-mute);font-size:11px;margin-left:4px}
.dshm-wait{padding:6px 14px;border-bottom:1px solid var(--dshm-line);background:color-mix(in srgb,#d29922 18%,transparent)}
.dshm-own{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center}.dshm-own input{flex:1 1 160px;min-width:0;cursor:text;white-space:normal}.dshm-touch .dshm-own input{font-size:16px}
.dshm-dream{display:flex;flex-direction:column;gap:8px;padding:12px 14px;overflow-wrap:anywhere}.dshm-dream .dshm-ask{margin:0}.dshm-dream .dshm-acts{display:flex;flex-wrap:wrap;gap:6px}.dshm-dream select{max-width:100%}
.dshm-dream-item{border-top:1px solid var(--dshm-line);padding:8px 0;margin-top:6px}.dshm-dream-item .dshm-link{margin-right:10px}.dshm-dream-text{white-space:pre-wrap;border-left:3px solid var(--dshm-line);padding:4px 8px;margin:6px 0}.dshm-dream-text.new{border-color:var(--dshm-ok)}
.dshm-ask.hit{outline:2px solid var(--dshm-run);outline-offset:2px}
.dshm-late{padding:8px 14px;border-bottom:1px solid var(--dshm-line);overflow-wrap:anywhere}
.dshm-count{display:inline-block;min-width:16px;padding:0 5px;border-radius:8px;background:#d29922;color:#fff;font-size:11px;line-height:16px;text-align:center}
.dshm-chosen{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin-top:6px;overflow-wrap:anywhere}
.dshm-btn.rec{border-color:var(--dshm-ok)}.dshm-rec{margin-left:6px;font-size:10px;color:#fff;background:var(--dshm-ok);border-radius:6px;padding:0 5px}
.dshm-stopped{padding:8px 14px;border-bottom:1px solid var(--dshm-line);background:color-mix(in srgb,#e5534b 20%,transparent)}.dshm-stopped.bad{background:color-mix(in srgb,#e5534b 38%,transparent)}
.dshm-hbtn.stopped{border-color:#e5534b;color:#e5534b}
.dshm-wait-row{display:block;width:100%;text-align:left;background:none;border:0;color:inherit;font:inherit;font-size:12px;padding:3px 0;cursor:pointer;overflow-wrap:anywhere}
.dshm-nolink{color:var(--dsw-alias-label-link,#6ea8fe);cursor:pointer;background:none;border:0;padding:0;font:inherit}
.dshm-ev.flash{animation:dshm-flash 1.6s ease-out}
@keyframes dshm-flash{0%{background:color-mix(in srgb,#d29922 40%,transparent)}100%{background:transparent}}
.dshm-full{margin-top:6px;border-left:2px solid var(--dshm-line);padding-left:10px;min-width:0;overflow-x:auto}
.dshm-part{margin:6px 0}
.dshm-part .who{font-size:11px;color:var(--dshm-mute)}
.dshm-foot{border-top:1px solid var(--dshm-line);padding:8px 14px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.dshm-err{color:var(--dshm-bad);font-size:12px;padding:4px 14px}
.dshm-pill{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary,#8b8b93);border:1px solid var(--dsw-alias-border-l3,#8883);border-radius:6px;padding:0 6px;margin-top:6px;cursor:pointer;background:transparent;font-family:inherit}
.dshm-pill b{color:var(--dsw-alias-label-link,#6ea8fe);font-weight:600}
.dshm-taskref{display:inline-block;background:color-mix(in srgb,#3b82f6 22%,transparent);color:var(--dsw-alias-label-link,#6ea8fe);border-radius:6px;padding:0 5px;cursor:pointer}
.dshm-ref{color:var(--dsw-alias-label-link,#6ea8fe);cursor:pointer;background:none;border:0;padding:0;font:inherit;text-decoration:underline dotted;text-underline-offset:2px}
button.dshm-gate.dshm-ref{text-decoration:none;font-size:11px;padding:1px 5px;margin-bottom:3px}
.dshm-card{position:fixed;z-index:50;width:300px;max-width:calc(100vw - 16px);background:var(--dsw-alias-bg-elevated,var(--dsw-alias-bg-l1,#1c1c1f));color:inherit;border:1px solid var(--dshm-line);border-radius:10px;padding:10px 12px;box-shadow:0 8px 24px #0006;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.dshm-card-h{margin-bottom:2px}
.dshm-hbtn{font:inherit;font-size:12px;padding:1px 8px;min-height:24px;border:1px solid var(--dsw-alias-border-l3,#8883);border-radius:6px;background:transparent;color:inherit;cursor:pointer;white-space:nowrap}
`
function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById('dsh-master-panel-css')) return
  const s = document.createElement('style'); s.id = 'dsh-master-panel-css'; s.textContent = CSS; document.head.appendChild(s)
}
function usePoll<T>(fn: () => Promise<T>, deps: unknown[], ms = 5000): { data: T | undefined; error: string | undefined; locked: any; reload: () => void } {
  const [data, setData] = React.useState<T>(); const [error, setError] = React.useState<string>(); const [locked, setLocked] = React.useState<any>(); const [tick, setTick] = React.useState(0)
  React.useEffect(() => {
    let alive = true
    const run = () => fn().then(v => { if (alive) { setData(v); setError(undefined); setLocked(undefined) } }).catch(e => { if (alive) { setError(String(e.message ?? e)); setLocked(e?.locked) } })
    run(); const t = setInterval(run, ms)
    return () => { alive = false; clearInterval(t) }
  }, [...deps, tick])
  return { data, error, locked, reload: () => setTick(x => x + 1) }
}

/** G21：状态目录被占着、插件没启动 ⇒ 说清楚谁占着，给一个要二次确认的「接管」。 */
function LockedBanner({ info, onDone }: { info: any; onDone: () => void }) {
  const [msg, setMsg] = React.useState<string>(); const [busy, setBusy] = React.useState(false)
  const takeover = async () => {
    if (!window.confirm(`确认没有别的 DSH 在用这个状态目录吗？\n\n接管会删掉 ${info.lockFile}，然后重新加载 dsh-master。两个 DSH 同时写同一个状态目录会弄坏数据。`)) return
    setBusy(true)
    try { const r = await postJson('/api/dsh-master/action', { action: 'takeover', confirm: true }); setMsg(r.message); setTimeout(onDone, 4000) }
    catch (e: any) { setMsg(String(e?.message ?? e)) } finally { setBusy(false) }
  }
  return h('div', { className: 'dshm-err', 'data-testid': 'dshm-locked', role: 'alert' },
    h('div', null, info.error),
    h('div', { style: { marginTop: 8 } }, h('button', { className: 'dshm-btn', 'data-testid': 'dshm-takeover', disabled: busy, onClick: takeover }, '接管')),
    msg && h('div', { 'data-testid': 'dshm-takeover-msg', style: { marginTop: 6 } }, msg))
}

// ---------------- Markdown（宿主组件；拿不到就纯文本）----------------
function Md({ text, sessions, prefer, nos, onNo, curTask }: { text: string; sessions: any[]; prefer?: string; nos?: ReadonlySet<number>; onNo?: (n: number) => void; curTask?: string }) {
  const b = useBoard()
  text = escapeIntrawordStars(linkRefs(nos?.size ? linkItemNos(text, nos) : text, b, curTask))
  let P: any
  try { P = require('@deepseek-ai/dsh-client-ui-primitives') } catch { P = undefined }
  if (!P?.MarkdownText) return h('div', { style: { whiteSpace: 'pre-wrap' } }, text)
  const body = h(P.MarkdownText, { text })
  if (!P.MarkdownDelegateProvider) return body
  return h(P.MarkdownDelegateProvider, {
    openFile: (x: any) => {
      const p = typeof x === 'string' ? x : x?.path ?? x?.target
      if (typeof p !== 'string') return
      const m = /^dshm-item\/(\d+)$/.exec(p)
      if (m) { const n = Number(m[1]); onNo?.(n); return } // 时间线编号：滚过去（n 是这次匹配自己的 const）
      const g = /^dshm-gate\/([^/]+)\/([^/]+)$/.exec(p)
      if (g) { const ref: Ref = { kind: 'gate', task: g[1]!, gate: g[2]! }; setCard({ ref, x: 60, y: 160, at: Date.now() }); return }
      const q = /^dshm-q\/(Q\d{4}-\d{1,3})$/.exec(p)
      if (q) { const ref: Ref = { kind: 'q', code: q[1]! }; setCard({ ref, x: 60, y: 160, at: Date.now() }); return }
      openChecked(p, sessions, prefer, b.master)
    },
    openExternalLink: (u: string) => { if (/^https:\/\//.test(u)) window.open(u, '_blank', 'noopener,noreferrer'); else showNotice(`只打开 https 链接：${u}`) },
    children: body,
  })
}

// ---------------- 通知（G29：常驻，见 notify.ts）----------------
let notifier: Notifier | undefined
const NO_NOTIFY = { on: false, supported: false, count: 0, blocked: false }
const useNotifier = () => React.useSyncExternalStore(cb => notifier?.subscribe(cb) ?? (() => {}), () => notifier?.view ?? NO_NOTIFY)
/** 点通知要看哪张卡片：看板拿到数据后滚过去、描边几秒；已经定了的写一句，不让人白找。 */
let target: { ask: number; code: string } | null = null
const targetSubs = new Set<() => void>()
const setTarget = (t: typeof target) => { target = t; targetSubs.forEach(f => f()) }
const useTarget = () => React.useSyncExternalStore(cb => { targetSubs.add(cb); return () => { targetSubs.delete(cb) } }, () => target)
/** 点了通知：等你点 ⇒ 那个会话；等你定 ⇒ 那个项目看板上的卡片；任务 ⇒ 任务详情。合并成一条的，去第一件。 */
export function openAttention(x: AttentionItem): void {
  if (x.kind === 'wait' && x.session) { openSessionWith(x.session); return }
  openSessionWith(x.master)
  if (x.kind === 'ask') { setNav({ view: 'list' }); setTarget({ ask: x.ask!, code: x.code ?? '' }) }
  setTimeout(() => openBoard(x.kind === 'task' ? x.task : undefined), 900)
}

// ---------------- G27 全部停下 / 继续 ----------------
/** 确认框里的一行字：会停谁 / 会接着做什么（纯函数，单测直接测）。 */
export function stopLines(p: any): string[] {
  const names = (l: any[]) => { const n = new Map<string, number>(); for (const x of l) n.set(x.title, (n.get(x.title) ?? 0) + 1); return [...n].map(([t, k]) => k > 1 ? `${t}（${k} 个）` : t).join('、') }
  return [
    p.running.length ? `现在有 ${p.running.length} 个会话在干活，会马上中断：${names(p.running)}。它们手上的命令也会停。` : '现在没有会话在干活。停下以后，谁都不会再自己开工。',
    '停着的时候一次模型都不调：总管和成员都不动，你发给它们的话也先留着。关掉 DSH 再打开还是停着，点「继续」才接着做。',
    ...(p.others?.length ? [`只停${p.project ? `「${p.project}」` : ''}这一个项目；${p.others.map((x: string) => `「${x}」`).join('、')}照常跑。`] : []),
    ...(p.answers ? [`你选好了、还没发出的 ${p.answers} 个答案先留着，继续以后再发；停着时也能撤回。`] : []),
    ...(p.background ? [`有 ${p.background} 条后台命令会自己跑完，停不掉，不花模型额度。`] : []),
    '只想让总管别自己醒过来、成员照常干，用「暂停总管」。',
  ]
}
export function continueLines(p: any): string[] {
  const out: string[] = []
  if (p.interrupted?.length) out.push(`接着做被中断的那一轮：${p.interrupted.map((x: any) => x.title).join('、')}。`)
  for (const w of p.waiting ?? []) out.push(`${w.title}：处理排着的 ${w.n} 条消息${w.first ? `，第一条「${w.first}」` : ''}。`)
  for (const a of p.answers ?? []) out.push(`发出你选好的答案：${a.code}「${a.answer}」。`)
  if (p.reminders) out.push(`补发 ${p.reminders} 个到点提醒，会叫醒总管。`)
  if (p.heavy) out.push(`开跑排着的 ${p.heavy} 件重活。`)
  if (!out.length) out.push('没有排着的事，继续以后谁都不会马上开工。')
  if (p.paused) out.push('「暂停总管」还开着：定时巡检和提醒照旧不发。')
  return out
}
function StopBox({ kind, sid, onClose, onDone }: { kind: 'stop' | 'continue'; sid?: string; onClose: () => void; onDone: () => void }) {
  const [p, setP] = React.useState<any>(); const [err, setErr] = React.useState<string>(); const [busy, setBusy] = React.useState(false)
  React.useEffect(() => { let alive = true; getJson(withSession(`/api/dsh-master/${kind}-preview`, sid)).then(v => alive && setP(v)).catch(e => alive && setErr(String(e.message ?? e))); return () => { alive = false } }, [kind, sid])
  const go = async () => { setBusy(true); setErr(undefined); try { await postJson(withSession('/api/dsh-master/action', sid), { action: `${kind}-all` }); onDone(); onClose() } catch (e: any) { setErr(e.message) } finally { setBusy(false) } }
  return h('div', { className: 'dshm-ask', 'data-testid': `dshm-${kind}-box`, role: 'dialog', 'aria-label': kind === 'stop' ? '全部停下' : '继续' },
    h('b', null, kind === 'stop' ? '全部停下？' : '继续以后会：'),
    p ? h('ul', { style: { margin: '6px 0 0', paddingLeft: 18 } }, ...(kind === 'stop' ? stopLines(p) : continueLines(p)).map((x, i) => h('li', { key: i }, x))) : !err && h('div', { className: 'dshm-meta' }, '读取中…'),
    h('div', { className: 'dshm-acts' },
      // 预览读不出来也能停：停下是止损用的，不能被一个读接口卡住；继续则要先看得到会做什么
      h('button', { className: `dshm-btn ${kind === 'stop' ? 'no' : 'go'}`, 'data-testid': `dshm-${kind}-go`, disabled: busy || (kind === 'continue' && !p), onClick: go }, busy ? (kind === 'stop' ? '正在停…' : '正在继续…') : kind === 'stop' ? '全部停下' : '继续'),
      h('button', { className: 'dshm-btn', onClick: onClose, disabled: busy }, '算了')),
    err && h('div', { className: 'dshm-err', style: { padding: '4px 0 0' } }, err))
}
/** 停着时的横幅：从几点起、排着几条；没停下来的写明是谁、为什么。 */
function StoppedBanner({ s, now, onContinue }: { s: any; now?: string; onContinue?: (() => void) | undefined }) {
  const stuck: any[] = s.stuck ?? []
  return h('div', { className: `dshm-stopped${stuck.length ? ' bad' : ''}`, 'data-testid': 'dshm-stopped', role: 'status' },
    h('div', null, h('b', null, s.stopping ? '正在停下…' : stuck.length ? `还有 ${stuck.length} 个没停下来` : '已全部停下'),
      s.at ? ` · ${showTime(s.at, now)} 起` : '', ` · 排着 ${s.queued} 条消息`, s.background ? ` · ${s.background} 条后台命令还在跑（不花模型额度）` : ''),
    ...stuck.map(x => h('div', { key: x.id, className: 'dshm-meta', 'data-stuck': x.id }, `${x.title}：${x.why}。不会再调模型。`)),
    onContinue && h('button', { className: 'dshm-btn go', 'data-testid': 'dshm-continue', style: { marginTop: 6 }, onClick: onContinue }, '继续…'))
}

// ---------------- 看板（右侧栏标签）----------------
function Board({ sessionId }: { sessionId?: string }) {
  ensureStyle()
  const n = useNav()
  const [archived, setArchived] = React.useState(false)
  const [hiddenView, setHiddenView] = React.useState(false) // G14 ⑨「已收起」视图
  const undo = useUndo()
  const [mine, setMine] = React.useState(false)
  // G14 ⑦：搜索 + 状态 / 负责筛选（只在前端，搜当前视图；切到「已归档」也能搜）
  const [q, setQ] = React.useState(''); const [fState, setFState] = React.useState(''); const [fOwner, setFOwner] = React.useState('')
  const viewName = archived ? 'archived' : hiddenView ? 'hidden' : 'active'
  const st = usePoll(() => getJson(withSession(`/api/dsh-master/state?view=${viewName}`, sessionId)), [viewName, sessionId])
  const notify = useNotifier()
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
  const sessions: any[] = st.data?.sessions ?? []
  if (st.data?.docsRoot) docsRoot = st.data.docsRoot
  const note = useNotice()
  // G28：还没建任务的提问也在「只看等我」里显示 ⇒ 也要数进来（以前状态栏写「等你定 1」，按钮写「只看等我（0）」）
  const needCount = needYouCount(st.data?.tasks ?? [], st.data?.asks ?? [])
  // G29：从通知点过来 ⇒ 退出筛选，滚到那张卡片
  const goal = useTarget(); const boardEl = React.useRef<any>(null)
  React.useEffect(() => {
    if (!goal || !st.data) return
    setArchived(false); setHiddenView(false); setMine(false); setQ(''); setFState(''); setFOwner('')
    const until = Date.now() + 6000; let done = false
    const look = () => {
      const el = boardEl.current?.querySelector?.(`[data-ask="${goal.ask}"]`)
      if (el) { done = true; el.scrollIntoView({ block: 'center' }); el.classList.add('hit'); setTimeout(() => el.classList.remove('hit'), 4000) }
      else if (Date.now() > until) { done = true; showNotice(`${goal.code} 已经定了，或者不在这里了`) }
      if (done) { clearInterval(t); if (target === goal) setTarget(null) }
    }
    const t = setInterval(look, 200); look(); return () => clearInterval(t)
  }, [goal, !!st.data])
  // G8：暂停 / 恢复项目总管（只有项目单元有；旧单元存档只读时不显示）
  const [pauseErr, setPauseErr] = React.useState<string | undefined>()
  const togglePause = async () => { setPauseErr(undefined); try { await postJson(withSession('/api/dsh-master/action', sessionId), { action: st.data?.paused ? 'resume' : 'pause' }); st.reload() } catch (e: any) { setPauseErr(e.message) } }
  const [notifyHelp, setNotifyHelp] = React.useState(false) // G33：浏览器拦了通知，写明去哪里开
  const [stopBox, setStopBox] = React.useState<'stop' | 'continue' | null>(null) // G27
  const master: string = st.data?.master ?? LEGACY_MASTER
  const bctx = React.useMemo<BoardContext>(() => ({ sid: sessionId, master, project: st.data?.project ?? null, gateIndex: st.data?.gateIndex ?? {}, askIndex: st.data?.askIndex ?? {}, readonly: !!st.data?.archived, stopped: !!st.data?.stopped }), [sessionId, st.data])
  if (st.data) lastRefs = { gateIndex: bctx.gateIndex, askIndex: bctx.askIndex }
  // 看板换了单元（切到别的项目 / 旧总管的会话）：导航是模块里共用的，停在上一个项目的任务上会显示「没有任务」⇒ 回到列表、关掉卡片
  const unitKey = st.data ? (st.data.project?.id ?? '') : undefined
  React.useEffect(() => {
    if (unitKey === undefined) return
    if (lastUnitKey !== undefined && lastUnitKey !== unitKey) { setCard(null); if (nav.view === 'task') setNav({ view: 'list' }) }
    lastUnitKey = unitKey
  }, [unitKey])
  return h(BoardCtx.Provider, { value: bctx }, h('div', { ref: boardEl, className: `dshm${touch ? ' dshm-touch' : ''}`, 'data-testid': 'dsh-master-board', ...(st.data?.project ? { 'data-project': st.data.project.id } : {}) },
    h(RefCard, { sessions }),
    // G6-3：这个工作区还没开张（已经有别的项目开张了才提示）
    st.data?.notOpened && h('div', { className: 'dshm-wait', 'data-testid': 'dshm-not-opened' },
      h('div', null, '这个工作区还没开张：在这个工作区新建会话，预设选「dsh-master 总管」，就会开张成一个项目。下面是旧的看板。'),
      (st.data.projects ?? []).length > 0 && h('div', { style: { marginTop: 4 } }, '已开张的项目：', ...st.data.projects.map((p: any) => { const m = p.master; return h('button', { key: p.id, className: 'dshm-link', style: { marginLeft: 6 }, onClick: () => openSessionWith(m) }, `${p.id} ↗`) }))),
    // G27：全部停下的横幅和两个确认框放最上面（看任务详情时也在）
    st.data?.stopped && h(StoppedBanner, { s: st.data.stopped, now: st.data.now, onContinue: stopBox ? undefined : () => setStopBox('continue') }),
    // G29：答案发过、还没送到的（对方会话打不开、发给总管失败）
    ...(st.data?.undelivered ?? []).map((x: any) => h('div', { key: `late-${x.id}`, className: 'dshm-late', 'data-testid': 'dshm-late', role: 'status' }, lateText(x, !!st.data?.stopped))),
    stopBox && h(StopBox, { key: stopBox, kind: stopBox, ...(sessionId ? { sid: sessionId } : {}), onClose: () => setStopBox(null), onDone: st.reload }),
    // G6-5：旧单元已存档 ⇒ 只读（看得到旧任务，改不了）
    st.data?.paused && h('div', { className: 'dshm-wait', 'data-testid': 'dshm-paused', role: 'status' }, `项目已暂停 · ${showTime(st.data.paused.at)}${st.data.paused.by === 'user' ? '' : ` · ${st.data.paused.by} 暂停的`}${st.data.paused.reason ? ` · ${st.data.paused.reason}` : ''}：不跑定时巡检，成员一轮结束没回报也不提醒总管；你直接找总管照常干活。要恢复点上面的「恢复」。`),
    pauseErr && h('div', { className: 'dshm-err', role: 'alert' }, pauseErr),
    st.data?.archived && h('div', { className: 'dshm-wait', 'data-testid': 'dshm-archived' }, `旧单元已存档（只读）${st.data.archived.at ? ` · ${showTime(st.data.archived.at)}` : ''}：这里的任务只能看，不再投递、不再提醒；新的工作在项目里做。`),
    note && h('div', { className: 'dshm-err', 'data-testid': 'dshm-notice', role: 'status' }, note.text),
    undo && h('div', { className: 'dshm-wait', 'data-testid': 'dshm-undo', role: 'status' }, `${undo.text} `,
      h('button', { className: 'dshm-link', 'data-testid': 'dshm-undo-btn', onClick: async () => { const u = undo; clearUndo(); try { await postJson(withSession('/api/dsh-master/action', u.sid ?? sessionId), u.undo) } catch { /* 撤销失败：下一轮刷新看得到真实状态 */ } st.reload() } }, '撤销')),
    // 等你点：只提醒、点了跳到那个会话；这里没有任何「允许」按钮（批准只能在那个会话里点）
    (st.data?.waiting ?? []).length > 0 && h('div', { className: 'dshm-wait', 'data-testid': 'dshm-waiting', role: 'status' },
      ...(st.data.waiting as any[]).map((w: any) => {
        const sid = w.session
        return h('button', { key: `${sid}-${w.since}`, className: 'dshm-wait-row', 'data-wait-session': sid, onClick: () => openSessionWith(sid), title: '去那个会话里点' },
          `⏳ ${w.title} 等你${w.kind === 'approval' ? '批准' : '回答'} ${w.minutes} 分钟${w.label ? `：${w.label}` : ''} · 去处理 ↗`)
      })),
    n.view === 'task' ? h(TaskView, { task: n.task, sessions, now: st.data?.now, onChanged: st.reload })
      : h(React.Fragment, null,
        h('div', { className: 'dshm-hd' }, h('h2', null, '总管看板'),
          h('div', { className: 'dshm-meta', 'data-testid': 'dshm-board-meta' }, st.data ? `${st.data.project ? `项目 ${st.data.project.id} · ` : ''}总管 ${({ running: '忙', idle: '空闲', cold: '未加载' } as any)[sessions.find(s => s.id === master)?.live] ?? '—'} · 北京时间 ${showTime(st.data.now)} · ${sessions.filter(s => s.role === 'exec' && s.status !== 'closed').length} 个${st.data.project ? '成员' : '执行会话'}` : '加载中…')),
        // G11-2 总管状态栏（忙闲 + 正在什么、下次保底、三个可点的计数、执行会话块）
        st.data?.statusBar && h(StatusBar, { sb: st.data.statusBar, now: st.data.now, waiting: st.data.waiting ?? [], tasks: st.data.tasks ?? [], sessions, sid: sessionId, onChanged: st.reload,
          onAsks: () => setMine(true), onTask: (task: string) => setNav({ view: 'task', task }) }),
        // G5-F ⑧ 窄屏折行，最右的「会话（N）」「通知」不会被截掉（以前是横向滑、没提示）
        h('div', { className: 'dshm-tools wrap', 'data-testid': 'dshm-board-tools', role: 'toolbar' },
          !bctx.readonly && h('button', { className: 'dshm-btn go', onClick: () => openSessionWith(master, '新任务：'), title: '打开总管会话并预填「新任务：」，标题由总管起' }, '＋ 新任务'),
          !bctx.readonly && st.data?.project && h('button', { className: 'dshm-btn', 'data-testid': 'dshm-pause', 'aria-pressed': !!st.data?.paused, onClick: togglePause, title: st.data?.paused ? '恢复：重建定时巡检保底，提醒照常' : '暂停：删掉定时巡检保底、成员一轮结束不提醒总管；总管的工具和派活照常' }, st.data?.paused ? '恢复' : '暂停总管'),
          !bctx.readonly && st.data?.project && !st.data?.stopped && h('button', { className: 'dshm-btn no', 'data-testid': 'dshm-stop', onClick: () => setStopBox('stop'), title: '总管和所有成员马上停下，一次模型都不调，点「继续」才接着做' }, '全部停下'),
          h('button', { className: 'dshm-btn', 'aria-pressed': n.view === 'list' && !archived && !hiddenView, onClick: () => { setArchived(false); setHiddenView(false); setNav({ view: 'list' }) } }, '近 7 天'),
          h('button', { className: 'dshm-btn', 'aria-pressed': mine, onClick: () => setMine(x => !x) }, `只看等我（${needCount}）`),
          h('button', { className: 'dshm-btn', 'aria-pressed': archived, onClick: () => { setArchived(x => !x); setHiddenView(false); setNav({ view: 'list' }) } }, '已归档'),
          h('button', { className: 'dshm-btn', 'data-testid': 'dshm-view-hidden', 'aria-pressed': hiddenView, onClick: () => { setHiddenView(x => !x); setArchived(false); setNav({ view: 'list' }) } }, `已收起（${st.data?.hiddenCount ?? 0}）`),
          // G23：以前是开关（再点一下切回任务列表），名字也看不出模型在这页 ⇒ 改成和「近 7 天」一样的分页：点了就停在这页，回任务列表点「近 7 天」
          h('button', { className: 'dshm-btn', 'data-testid': 'dshm-view-sessions', 'aria-pressed': n.view === 'sessions', title: '每个会话的状态、手上的任务、在用的模型（可换）', onClick: () => setNav({ view: 'sessions' }) }, `会话与模型（${sessions.length}）`),
          // G30：开没开、有没有建议，在这个按钮上一眼看得到
          st.data?.dream && h('button', { className: `dshm-btn${n.view !== 'dream' && (st.data.dream.off || st.data.dream.open) ? ' no' : ''}`, 'data-testid': 'dshm-view-dream', 'aria-pressed': n.view === 'dream', title: '做梦：隔一天请模型看一遍记忆，建议合并、缩短、标过时；你点了才改', onClick: () => setNav({ view: 'dream' }) }, dreamButton(st.data.dream)),
          notify.supported && h('button', { className: 'dshm-btn', 'data-testid': 'dshm-notify', 'aria-pressed': notify.on, onClick: () => { setNotifyHelp(x => notify.blocked && !x); void notifier?.toggle().then(() => { if (!notify.blocked && notifier?.view.blocked) setNotifyHelp(true) }) }, title: notify.blocked ? '浏览器拦了通知，点一下看怎么开' : '有等你定、等你点或需要你处理的任务时提醒，所有项目一起管（60 秒内合并成一条）。看板关着也会弹；网页全关了不会弹' }, notifyLabel(notify))),
        notify.blocked && notifyHelp && h('div', { className: 'dshm-err', role: 'status', 'data-testid': 'dshm-notify-help' }, NOTIFY_BLOCKED),
        st.locked ? h(LockedBanner, { info: st.locked, onDone: st.reload }) : st.error && h('div', { className: 'dshm-err' }, st.error),
        h('div', { className: 'dshm-body' }, n.view === 'dream' ? h(DreamView, { now: st.data?.now, brief: st.data?.dream, onChanged: st.reload }) : n.view === 'sessions' ? h(SessionsList, { sessions, now: st.data?.now, unenrolled: st.data?.unenrolled ?? [], onChanged: st.reload })
          : h(React.Fragment, null, h(SearchBar, { tasks: st.data?.tasks ?? [], q, setQ, fState, setFState, fOwner, setFOwner }),
            h(TaskList, { data: st.data && (q || fState || fOwner) ? { ...st.data, tasks: matchTasks(st.data.tasks ?? [], q, { state: fState, owner: fOwner }) } : st.data, mine, archived, view: viewName, onChanged: st.reload }),
            h(Unenrolled, { list: st.data?.unenrolled ?? [], now: st.data?.now }))))))
}
/** G14 ⑦：搜索框 + 状态 / 负责两个下拉（选项按当前列表里实际出现的值）；有条件时显示「显示 n / m 个 · 清除」。 */
function SearchBar({ tasks, q, setQ, fState, setFState, fOwner, setFOwner }: any) {
  const opt = filterOptions(tasks)
  const shown = (q || fState || fOwner) ? matchTasks(tasks, q, { state: fState, owner: fOwner }).length : tasks.length
  const sel = (testid: string, label: string, v: string, set: (x: string) => void, list: string[]) => h('select', { className: 'dshm-btn', 'data-testid': testid, 'aria-label': label, value: v, onChange: (e: any) => set(e.target.value) },
    h('option', { value: '' }, `${label}：全部`), ...list.map(x => h('option', { key: x, value: x }, x)))
  return h('div', { className: 'dshm-tools wrap', 'data-testid': 'dshm-search', role: 'search' },
    h('input', { className: 'dshm-btn', 'data-testid': 'dshm-search-q', type: 'search', placeholder: '搜索：编号 / 标题 / 负责 / 回报', value: q, style: { minWidth: 160, flex: '1 1 160px' },
      onChange: (e: any) => setQ(e.target.value), onKeyDown: (e: any) => { if (e.key === 'Escape') setQ('') } }),
    sel('dshm-filter-state', '状态', fState, setFState, opt.states), sel('dshm-filter-owner', '负责', fOwner, setFOwner, opt.owners),
    (q || fState || fOwner) && h('span', { className: 'dshm-meta', 'data-testid': 'dshm-search-count' }, `显示 ${shown} / ${tasks.length} 个 `,
      h('button', { className: 'dshm-link', onClick: () => { setQ(''); setFState(''); setFOwner('') } }, '清除')))
}

/**
 * G11-2 总管状态栏。「正在」只有工具名 + 说明（服务端已裁好，见 status-bar.ts）；计数可点：
 * 等你定 ⇒ 只看等我；等你点 ⇒ 打开第一个在等你点的会话；受阻 ⇒ 打开第一件受阻的任务。成员块点了打开那个会话。
 */
function StatusBar({ sb, now, waiting, tasks, sessions, sid, onChanged, onAsks, onTask }: { sb: any; now?: string; waiting: any[]; tasks: any[]; sessions: any[]; sid?: string; onChanged?: () => void; onAsks: () => void; onTask: (task: string) => void }) {
  // G23：成员小卡旁直接显示在用的模型、能换（以前只在「会话」页里，Frank 在 3090 找不到）。没有成员就不拉模型目录
  const models = usePoll(() => sb.members.length ? getJson(withSession('/api/dsh-master/models', sid)) : Promise.resolve(undefined), [sid, sb.members.length > 0], 30_000)
  // G23（issue #4）：项目合计花了多少（配了单价才有金额，否则只写 token）
  const usage = usePoll(() => getJson(withSession('/api/dsh-master/usage', sid)), [sid], 30_000)
  const total = usage.data?.supported ? usage.data.total : undefined
  const live = (x: string) => (({ running: '忙', idle: '空闲', cold: '未加载' } as any)[x] ?? '—')
  const blocked = tasks.find((t: any) => t.state === '受阻')
  const count = (key: string, label: string, n: number, onClick?: () => void, bad = key === 'blocked', title?: string) => h('button', { key, className: `dshm-btn${n ? (bad ? ' cnt-bad' : ' cnt-on') : ''}`, 'data-count': key, 'data-n': n, ...(bad && n ? { 'data-overdue': '1' } : {}), ...(title ? { title } : {}), disabled: !n || !onClick, onClick }, `${label} ${n}`)
  return h('div', { className: 'dshm-sb', 'data-testid': 'dshm-status-bar', role: 'status' },
    h('div', { className: 'dshm-meta', 'data-testid': 'dshm-sb-master', 'data-live': sb.master.live },
      `总管 ${live(sb.master.live)}`,
      sb.master.doing ? ` · ${sb.master.live === 'running' ? '正在' : '上一步'}：${sb.master.doing}${sb.master.doingAt ? `（${showTime(sb.master.doingAt, now)}）` : ''}` : '',
      h('span', { 'data-testid': 'dshm-sb-next' }, ` · 下次保底 ${sb.nextSchedule ? showTime(sb.nextSchedule, now) : '—'}`),
      sb.nextReminder ? h('span', { 'data-testid': 'dshm-sb-reminder', title: sb.nextReminder.text }, ` · 下次提醒 ${showTime(sb.nextReminder.at, now)}`) : null,
      total?.calls ? h('span', { 'data-testid': 'dshm-sb-cost', title: `本项目合计：${usageText(total, usage.data.currency)}（明细在「会话与模型」页）` },
        total.cost !== undefined ? ` · 已花约 ${money(total.cost, usage.data.currency)}${total.unpriced?.length ? '（另有没配单价的）' : ''}` : ` · 已用 ${tokens(total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens + total.outputTokens)} token（没配单价）`) : null),
    h('div', { className: 'dshm-tools wrap', 'data-testid': 'dshm-sb-counts' },
      // G14 ③c：最早一件挂超过 2 小时 ⇒ 标红，悬停写挂了多久
      count('asks', '等你定', sb.counts.asks, onAsks, !!sb.counts.asksOverdue, sb.counts.asksOldestMin != null ? `最早一件已挂 ${sb.counts.asksOldestMin >= 120 ? `${Math.floor(sb.counts.asksOldestMin / 60)} 小时` : `${sb.counts.asksOldestMin} 分钟`}${sb.counts.asksOverdue ? '，超过 2 小时' : ''}` : undefined),
      count('waiting', '等你点', sb.counts.waiting, waiting[0] ? () => openSessionWith(waiting[0].session) : undefined),
      count('blocked', '受阻', sb.counts.blocked, blocked ? () => onTask(blocked.id) : undefined)),
    sb.members.length > 0 && h('div', { className: 'dshm-tools wrap', 'data-testid': 'dshm-sb-members' },
      ...sb.members.map((m: any) => {
        const s = sessions.find((x: any) => x.id === m.id)
        return h('span', { key: m.id, className: 'dshm-member', 'data-member-wrap': m.id },
          h('button', { className: 'dshm-btn', 'data-member': m.id, 'data-live': m.live, onClick: () => openSessionWith(m.id), title: m.title },
            `${m.id} ${live(m.live)}${m.tasks.length ? ` · ${m.tasks.map((t: any) => `${t.id}${t.gate ? `/${t.gate}` : ''}${t.state === '受阻' ? '（受阻）' : ''}`).join('、')}` : ' · 没活'}`),
          s ? h(ModelLine, { s, models: models.data, sid, compact: true, onChanged: () => { onChanged?.(); models.reload() } }) : null)
      })))
}

/** G6-3 未入编：项目工作区里用别的预设建的会话（看得到，但不归总管管）。 */
function Unenrolled({ list, now }: { list: any[]; now?: string }) {
  if (!list.length) return null
  return h('div', { 'data-testid': 'dshm-unenrolled' }, h('div', { className: 'dshm-grp' }, `未入编的会话 · ${list.length}`),
    ...list.map((u: any) => { const sid = u.session; return h('div', { key: sid, className: 'dshm-ev', 'data-unenrolled': sid, style: { gridTemplateColumns: 'minmax(0,1fr) auto' } },
      h('div', { className: 'dshm-txt' }, h('b', null, sid), h('div', { className: 'dshm-meta' }, `${showTime(u.at, now)} 在这个项目里新建 · 预设 ${u.preset ?? '—'} · 不归总管管（要它干活请总管用 master_spawn 建成员）`)),
      h('button', { className: 'dshm-btn', onClick: () => openSessionWith(sid) }, '打开 ↗')) }))
}
/** 上一次看板显示的是哪个单元（项目 ID；旧单元是空串）。 */
let lastUnitKey: string | undefined
/** 最近一次看板拉到的编号表（用户消息里的标签悬停时用；拿不到就只显示编号）。 */
let lastRefs: { gateIndex: Record<string, any>; askIndex: Record<string, any> } = { gateIndex: {}, askIndex: {} }

/** G11-3：组的折叠状态（只是显示偏好，存浏览器、每台设备各一份；Focus 本身存项目库）。读写失败就当没有。 */
const COLLAPSE_KEY = 'dshm.collapsed.v1'
const loadCollapsed = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? '{}') ?? {} } catch { return {} } }
const saveCollapsed = (v: Record<string, boolean>) => { try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(v)) } catch { /* 隐私模式等 */ } }

function TaskList({ data, mine, archived, onChanged, view }: any) {
  const goal = useTarget() // 从通知点过来时，收着的组先打开
  const tasks: any[] = data?.tasks ?? []
  const asks: any[] = data?.asks ?? []
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>(loadCollapsed)
  // G11-3：★ Focus → 等你处理 → 最近 5 天按日期 → 更早（默认折叠）；标题点了收起 / 展开
  const groups = listGroups(tasks, { mine, archived, today: String(data?.now ?? '').slice(0, 10) })
  const isClosed = (g: any) => goal ? false : collapsed[g.key] ?? g.collapsedByDefault
  const toggle = (g: any) => setCollapsed(c => { const v = { ...c, [g.key]: !isClosed(g) }; saveCollapsed(v); return v })
  // G12：所属任务不在这个列表里的等你定（先问后派 / 任务被筛掉）单独放最前面，不然看不到、答不了
  const orphans = archived ? [] : orphanAsks(asks, tasks)
  const og = { key: 'orphan-asks', collapsedByDefault: false }
  return h(React.Fragment, null,
    ...(orphans.length ? [h('button', { key: 'grp-orphan-asks', className: 'dshm-grp dshm-grp-btn', 'data-group': og.key, 'aria-expanded': !isClosed(og), onClick: () => toggle(og) },
      `${isClosed(og) ? '▸' : '▾'} 还没建任务的提问 · ${orphans.length}`),
      ...(isClosed(og) ? [] : orphans.map(a => h(AskCard, { key: `ask-${a.id}`, a, onChanged })))] : []),
    ...groups.flatMap(g => [h('button', { key: `grp-${g.key}`, className: 'dshm-grp dshm-grp-btn', 'data-group': g.key, 'aria-expanded': !isClosed(g), onClick: () => toggle(g) },
      `${isClosed(g) ? '▸' : '▾'} ${g.name} · ${g.list.length}`),
      ...(isClosed(g) ? [] : g.list.flatMap((t: any) => [
        h(TaskRow, { key: t.id, t, now: data?.now, onChanged, view }),
        ...asks.filter(a => a.task === t.id).map(a => h(AskCard, { key: `ask-${a.id}`, a, onChanged })),
      ]))]),
    tasks.length === 0 && orphans.length === 0 && h('div', { className: 'dshm-meta', style: { padding: '12px 14px' } }, view === 'hidden' ? '没有收起的任务' : archived ? '没有已归档的任务' : '这个视图里没有任务'))
}

function TaskRow({ t, now, onChanged, view }: any) {
  const b = useBoard()
  const need = needsYou(t)
  const label = stateLabel(t)
  const [err, setErr] = React.useState<string>()
  const [editing, setEditing] = React.useState(false); const [aliasDraft, setAliasDraft] = React.useState('') // G14 ⑩
  // G11-3：置顶 / 取消置顶（存项目库，手机电脑一致）
  const focus = async () => { setErr(undefined); try { await postJson(withSession('/api/dsh-master/action', b.sid), { action: 'focus', task: t.id, on: !t.focus }); onChanged?.() } catch (e: any) { setErr(e.message) } }
  return h('div', { className: 'dshm-rowwrap' },
    h('button', { className: `dshm-row${need ? ' need' : ''}`, 'data-task': t.id, onClick: () => setNav({ view: 'task', task: t.id }) },
      h('span', { className: 'dshm-rid' }, t.id), h('span', { className: 'dshm-rt', 'data-alias': t.alias ?? '' }, t.alias ? h(React.Fragment, null, t.alias, h('span', { className: 'dshm-meta', title: '原标题' }, ` · ${t.title}`)) : t.title), h('span', { className: `dshm-chip ${stateTone(t.openAsks ? '等你定' : t.state)}` }, label),
      h('span', { className: 'dshm-rm' }, `${t.gate ? `${t.gate} · ` : ''}${t.owner} · ${showTime(t.updated, now)}${t.openAsks ? ` · 等你定 ${t.openAsks}` : ''}`)),
    !b.readonly && h('button', { className: `dshm-focus${t.focus ? ' on' : ''}`, 'data-focus-task': t.id, 'aria-pressed': !!t.focus, onClick: focus, title: t.focus ? '取消置顶' : '置顶到 ★ Focus 区' }, t.focus ? '★' : '☆'),
    // G14 ⑨：收起 / 归档 / 恢复（归档只对已结束的；已归档视图里显示「恢复」）
    !b.readonly && (view === 'archived' ? h('button', { className: 'dshm-rowact', 'data-view-act': 'restore', 'data-view-task': t.id, onClick: () => viewAct('restore'), title: '回到列表' }, '恢复')
      : h(React.Fragment, null,
        h('button', { className: 'dshm-rowact', 'data-view-act': t.hidden ? 'unhide' : 'hide', 'data-view-task': t.id, onClick: () => viewAct(t.hidden ? 'unhide' : 'hide'), title: t.hidden ? '回到列表' : '只是列表里不显示，任务照常；有新回报或新的等你定会自动回来' }, t.hidden ? '取消收起' : '收起'),
        t.closed && !t.openAsks && h('button', { className: 'dshm-rowact', 'data-view-act': 'archive', 'data-view-task': t.id, onClick: () => viewAct('archive'), title: '马上进「已归档」，不等 7 天' }, '归档'))),
    // G14 ⑩：给任务起自己好记的叫法（总管和成员也会认）
    !b.readonly && h('button', { className: 'dshm-rowact', 'data-alias-edit': t.id, onClick: () => { setAliasDraft(t.alias ?? ''); setEditing(x => !x) }, title: '起一个你好记的叫法；总管和成员也会认' }, '叫法'),
    editing && h('div', { className: 'dshm-tools wrap', 'data-alias-form': t.id, style: { flexBasis: '100%' } },
      h('input', { className: 'dshm-btn', 'data-alias-input': t.id, value: aliasDraft, placeholder: '4–20 个字，空 = 恢复原标题', onChange: (e: any) => setAliasDraft(e.target.value), style: { minWidth: 180 } }),
      h('button', { className: 'dshm-btn go', 'data-alias-save': t.id, onClick: saveAlias }, '保存'),
      h('button', { className: 'dshm-btn', onClick: () => setEditing(false) }, '取消')),
    err && h('div', { className: 'dshm-err' }, err))
  async function saveAlias() {
    setErr(undefined)
    try { const r = await postJson(withSession('/api/dsh-master/action', b.sid), { action: 'alias', task: t.id, alias: aliasDraft }); setEditing(false); if (r?.undo) showUndo(r.alias ? `${t.id} 叫作「${r.alias}」` : `${t.id} 恢复原标题`, r.undo, b.sid); onChanged?.() } catch (e: any) { setErr(e.message) }
  }
  async function viewAct(action: string) {
    setErr(undefined)
    try { const r = await postJson(withSession('/api/dsh-master/action', b.sid), { action, task: t.id }); if (r?.undo) showUndo(`${VIEW_ACT_TEXT[action]} ${t.id}`, r.undo, b.sid); onChanged?.() } catch (e: any) { setErr(e.message) }
  }
}

/** G28：结了的提问怎么写（时间线、编号卡片共用；纯函数，单测直接测）。 */
export function askOutcome(a: { state: string; answer: string | null; closedBy?: string | null; replacedBy?: string | null; undelivered?: boolean }): string {
  if (a.state !== 'answered') return '还没答'
  if (a.closedBy === 'withdrawn') return `总管撤回了${a.answer ? `：${a.answer}` : ''}`
  if (a.closedBy === 'replaced') return `总管重新问了，看 ${a.replacedBy ?? '新的一条'}`
  const by = a.closedBy === 'master' ? '（总管照你在对话里说的结的）' : a.closedBy === 'user' ? '（你选的）' : '' // 没记的（降回旧版期间结的）不乱写
  return `${a.answer ?? ''}${by}${a.undelivered ? '，还没送到' : ''}`
}
/** G29：选了、发过、还没送到的，写清楚是哪件、为什么、什么时候再试（纯函数）。 */
export function lateText(x: { code: string; answer: string; to: string; why: string; inMs: number }, stopped = false): string {
  const s = Math.ceil(x.inMs / 1000)
  return `${x.code} 你选的「${x.answer}」还没送到 ${x.to}：${x.why.slice(0, 80)}。${stopped ? '项目停着，点「继续」以后再试' : s > 60 ? `约 ${Math.round(s / 60)} 分钟后再试` : s > 0 ? `${s} 秒后再试` : '正在再试'}，不用重选。`
}
/** 输入法还在选词时的回车不算发送：Safari 先结束选词再给回车，isComposing 已经是 false，要看 keyCode 229。 */
export const isSendKey = (e: { key: string; shiftKey?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): boolean =>
  e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing && (e.nativeEvent?.keyCode ?? e.keyCode) !== 229

function AskCard({ a, onChanged }: any) {
  const b = useBoard()
  const [err, setErr] = React.useState<string>(); const [busy, setBusy] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  // G28：倒数。服务端给的是「还剩多少毫秒」，用拿到它的时刻往下数，不比两边的钟
  const due = React.useMemo(() => a.pending ? Date.now() + a.pending.inMs : 0, [a.pending?.answer, a.pending?.inMs])
  const [, tick] = React.useReducer((x: number) => x + 1, 0)
  React.useEffect(() => { if (!a.pending) return; const t = setInterval(tick, 500); return () => clearInterval(t) }, [!!a.pending])
  const act = async (body: any) => { if (busy) return undefined; setBusy(true); setErr(undefined); try { const r = await postJson(withSession('/api/dsh-master/action', b.sid), body); onChanged(); return r } catch (e: any) { setErr(e.message); onChanged() } finally { setBusy(false) } return undefined }
  const answer = async (x: string) => { const v = x.trim(); if (v) await act({ action: 'answer', ask: a.id, answer: v }) }
  const undo = async () => { const r = await act({ action: 'answer-undo', ask: a.id }); if (r?.undone && !(a.options ?? []).includes(r.answer)) setDraft(r.answer) } // 自己写的退回输入框，接着改
  const left = Math.max(0, Math.ceil((due - Date.now()) / 1000))
  return h('div', { className: 'dshm-ask', 'data-ask': a.id },
    h('div', null, h('b', null, `等你定 ${a.code ?? `#${a.id}`}`), ' ', a.question),
    a.pending ? h('div', { className: 'dshm-chosen', 'data-testid': 'dshm-chosen', role: 'status' },
      h('span', null, '已选「', h('b', null, a.pending.answer), '」 · ', b.stopped ? '项目停着，点「继续」以后发出' : left > 0 ? `${left} 秒后发出` : '正在发出…'),
      !b.readonly && h('button', { className: 'dshm-btn', 'data-testid': 'dshm-ask-undo', disabled: busy, onClick: undo }, '撤回'))
      : !b.readonly && h(React.Fragment, null,
        h('div', { className: 'dshm-acts' }, ...(a.options ?? []).map((o: string, i: number) => h('button', { key: o, className: `dshm-btn${a.recommended === i ? ' rec' : ''}`, 'data-ask-option': i, disabled: busy, onClick: () => answer(o) }, o, a.recommended === i ? h('span', { className: 'dshm-rec' }, '推荐') : null))),
        h('div', { className: 'dshm-own' },
          h('input', { type: 'text', className: 'dshm-btn', 'data-testid': 'dshm-ask-own', 'aria-label': '自己写答案', placeholder: (a.options ?? []).length ? '都不合适？自己写一句' : '写你的答案', maxLength: 2000, value: draft, disabled: busy, onChange: (e: any) => setDraft(e.target.value), onKeyDown: (e: any) => { if (isSendKey(e)) { e.preventDefault(); void answer(draft) } } }),
          h('button', { className: 'dshm-btn', 'data-testid': 'dshm-ask-send', disabled: busy || !draft.trim(), onClick: () => answer(draft) }, '就这样答'),
          h('button', { className: 'dshm-link', onClick: () => openSessionWith(b.master, `@${a.task} `), title: '打开总管会话，预填 @任务，在对话里细说（发出去就到，不等 10 秒）' }, '去对话里说 ↗'))),
    err && h('div', { className: 'dshm-err', 'data-testid': 'dshm-ask-err', style: { padding: '4px 0 0' } }, err))
}

const EVENT_TEXT: Record<string, (d: any, it: any) => string> = {
  'task/dispatched': (d, it) => `派给 ${it.session}${d?.gate ? `（${d.gate}）` : ''}`,
  'task/report': d => d?.line ?? '回报',
  'task/late-report': d => `迟到回报（不改状态）：${d?.line ?? ''}`,
  'task/reviewed': d => `${d?.gate ?? ''} ${d?.verdict ?? ''}${d?.final ? '（任务完成）' : ''}${d?.notes ? `：${d.notes}` : ''}`,
  'task/user-done': d => `你在看板标为完成${d?.note ? `：${d.note}` : ''}`, 'task/user-cancel': d => `你在看板取消了${d?.note ? `：${d.note}` : ''}`,
  'spec/written': () => '写了任务书', 'spec/rewritten': () => '改了任务书',
  'task/linked': d => `【关联 @${d?.with ?? ''}】${d?.why ?? ''}`,
  'claims/deny': (d, it) => `${it.session} 想改 ${d?.file ?? ''}，被拦下：在 ${d?.claimTask ?? ''}（${d?.claimOwner ?? ''}）认领的 ${d?.claimPath ?? ''} 里`,
  'claims/overlap': d => `认领重叠：${d?.task ?? ''} 的 ${d?.path ?? ''} 和 ${d?.with ?? ''} 的 ${d?.other ?? ''}${d?.reason ? `（理由：${d.reason}）` : ''}`,
  'fs/conflict': (d, it) => d?.kind === 'stale' ? `${it.session} 改 ${d?.file ?? ''} 被宿主拦下：读过以后别人改过（乐观锁），要重读再改` : `${it.session} 改 ${d?.file ?? ''} 被宿主拦下：没读过就改，要先读`,
  'guard/git-deny': (d, it) => `${it.session} 想动 git，被拦下（成员不提交）：${d?.command ?? ''}`,
}
const EVENT_KIND: Record<string, string> = { 'task/dispatched': '派活', 'task/report': '回报', 'task/late-report': '回报', 'task/reviewed': '验收', 'task/user-done': '看板', 'task/user-cancel': '看板', 'spec/written': '任务书', 'spec/rewritten': '任务书', 'task/linked': '关联', 'claims/deny': '认领', 'claims/overlap': '认领', 'fs/conflict': '冲突', 'guard/git-deny': '守卫' }
/** 事件展开后的全文（没有更多内容的返回 undefined，不显示「展开」）。 */
function eventFull(it: any): string | undefined {
  const d = it.data ?? {}
  if (it.type === 'task/report' || it.type === 'task/late-report') return [d.line, d.body].filter(Boolean).join('\n\n') || undefined
  if (it.type === 'task/reviewed') return d.notes ? `**${d.gate ?? ''} ${d.verdict ?? ''}${d.final ? '（任务完成）' : ''}**\n\n${d.notes}` : undefined
  return undefined
}

function TaskView({ task, sessions, now, onChanged }: any) {
  const b = useBoard()
  const th = usePoll(() => getJson(withSession(`/api/dsh-master/thread?task=${encodeURIComponent(task)}`, b.sid)), [task, b.sid])
  const [only, setOnly] = React.useState(false)
  const [msgs, setMsgs] = React.useState(false) // 插件转交的消息和对应的对话轮次 / 回报事件内容重复，默认收起
  const [confirm, setConfirm] = React.useState<'done' | 'cancel' | null>(null)
  const [err, setErr] = React.useState<string>()
  const t = th.data?.task
  const act = async (body: any) => { setErr(undefined); try { await postJson(withSession('/api/dsh-master/action', b.sid), body); th.reload(); onChanged() } catch (e: any) { setErr(e.message) } }
  const items: any[] = (th.data?.items ?? []).filter((it: any) => it.kind !== 'event' || EVENT_TEXT[it.type])
    .filter((it: any) => msgs || it.kind !== 'message')
    .filter((it: any) => !only || (it.kind === 'event' && ['task/report', 'task/late-report', 'task/reviewed'].includes(it.type)))
  const products: string[] = t?.products ?? []
  // 时间线编号：全部条目的编号（不受筛选影响），点了先放开挡住它的筛选，再滚过去闪一下
  const all: any[] = th.data?.items ?? []
  const nos = React.useMemo(() => new Set<number>(all.map((x: any) => Number(x.no)).filter(Boolean)), [th.data])
  const [jumpTo, setJumpTo] = React.useState<{ n: number; at: number } | null>(null)
  const onNo = React.useCallback((n: number) => {
    const target = all.find((x: any) => Number(x.no) === n)
    if (!target) return
    if (target.kind === 'message') setMsgs(true)
    if (!(target.kind === 'event' && ['task/report', 'task/late-report', 'task/reviewed'].includes(target.type))) setOnly(false)
    setJumpTo({ n, at: Date.now() })
  }, [th.data])
  React.useEffect(() => {
    if (!jumpTo) return
    const el = document.querySelector(`[data-testid=dshm-timeline] [data-item-no="${jumpTo.n}"]`) as HTMLElement | null
    if (!el) return
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash')
    const tm = setTimeout(() => el.classList.remove('flash'), 1700)
    return () => clearTimeout(tm)
  }, [jumpTo, items.length])
  return h(React.Fragment, null,
    h('div', { className: 'dshm-hd' },
      h('button', { className: 'dshm-link', onClick: () => setNav({ view: 'list' }) }, '← 任务列表'),
      t ? h(React.Fragment, null,
        h('h2', { style: { marginTop: 2 } }, `${t.id} ${t.title}`),
        h('div', { className: 'dshm-meta', style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
          h('span', { className: `dshm-chip ${stateTone(t.openAsks ? '等你定' : t.state)}` }, stateLabel(t)),
          `负责 ${t.owner} · 派出 ${showTime(t.created)} · ${t.kind === 'heavy' ? '重任务' : '轻任务'}`),
        (t.gates ?? []).length > 0 && h('div', { style: { marginTop: 6 }, 'data-testid': 'dshm-gates' }, ...t.gates.map((g: any) => {
          const gate = g.gate; const def = b.gateIndex[t.id]?.gates?.[gate]
          if (!def) return h('span', { key: gate, className: `dshm-gate ${g.state}` }, gate)
          const ref: Ref = { kind: 'gate', task: t.id, gate }
          return h('button', { key: gate, className: `dshm-gate ${g.state} dshm-ref`, 'data-ref': `${t.id}/${gate}`, title: refTitle(ref, b), onClick: (e: any) => setCard({ ref, ...at(e), at: Date.now() }) }, `${gate} ${def.title}`)
        })),
        t.claims && h('div', { className: 'dshm-meta', 'data-testid': 'dshm-claims', style: { marginTop: 6 } }, `认领${t.claims.active ? '' : '（已失效）'}：`, ...t.claims.paths.map((p: string) => h('code', { key: p, style: { marginRight: 6 } }, p)), t.claims.reason ? ` · 重叠理由：${t.claims.reason}` : ''),
        // G14 审稿 SHOULD 7 ⑤：这件任务挂着的到点提醒（总管用 master_remind 挂的）
        (t.reminders ?? []).length > 0 && h('div', { className: 'dshm-meta', 'data-testid': 'dshm-reminders', style: { marginTop: 6 } }, '到点提醒：',
          ...(t.reminders as any[]).map((r: any) => h('span', { key: r.id, 'data-reminder': r.id, style: { marginLeft: 6 } }, `${showTime(r.at)} ${r.text}`))),
        h('div', { className: 'dshm-prod', 'data-testid': 'dshm-products' },
          h('span', { className: 'dshm-meta' }, '产物'),
          products.length ? products.map(p => /\.[A-Za-z0-9]{1,8}$/.test(p)
            ? h('button', { key: p, className: 'dshm-link', 'data-open-path': p, title: p, onClick: () => openPath(p, sessions, t.owner, b.master) }, `${p.split('/').pop()} ↗`)
            : h('code', { key: p, className: 'dshm-meta', title: '目录（宿主预览只开文件）' }, p)) : h('span', { className: 'dshm-meta' }, '还没有'),
          t.specPath && h('button', { className: 'dshm-link', onClick: () => openPath(t.specPath, sessions, b.master, b.master) }, '任务书 ↗')))
        : h('h2', null, task)),
    h('div', { className: 'dshm-tools wrap', role: 'toolbar', 'data-testid': 'dshm-detail-tools' },
      t && t.owner !== b.master && h('button', { className: 'dshm-btn primary', 'data-testid': 'dshm-open-exec', onClick: () => openSessionWith(t.owner), title: '干活的过程（思考、工具调用）在执行会话里看' }, `打开执行会话 ${t.owner} ↗`),
      // G11-1：打开该找的人（负责的在岗成员；没有 / 已关闭 / 负责人是总管 ⇒ 总管），预填 @任务
      h('button', { className: 'dshm-btn', 'data-testid': 'dshm-mention-task', 'data-talk-to': t?.talkTo ?? b.master, onClick: () => openSessionWith(t?.talkTo ?? b.master, `@${task} `),
        title: t?.talkTo && t.talkTo !== b.master ? `直接跟负责的 ${t.talkTo} 说（不经总管）` : '在总管会话里说' }, `在对话里提到 ${task} ↗`),
      h('button', { className: 'dshm-btn', 'aria-pressed': !only, onClick: () => setOnly(false) }, '全部'),
      h('button', { className: 'dshm-btn', 'aria-pressed': only, onClick: () => setOnly(true) }, '只看回报 / 验收'),
      h('button', { className: 'dshm-btn', 'aria-pressed': msgs, 'data-testid': 'dshm-toggle-msgs', onClick: () => setMsgs(x => !x), title: '插件在总管和执行会话之间转交的原文（派活、回报、提醒）；内容和对应的对话轮次、回报重复，默认收起' }, msgs ? '转交消息：开' : '转交消息：关')),
    (err || th.error) && h('div', { className: 'dshm-err' }, err ?? th.error),
    h('div', { className: 'dshm-body', 'data-testid': 'dshm-timeline' }, ...[...items].reverse().map(it => h(TimelineItem, { key: `${it.kind}-${it.no ?? ''}-${it.atMs}-${it.type ?? it.id ?? it.turn ?? ''}-${it.session ?? ''}`, it, task, sessions, now, nos, onNo, onConfirm: (x: any) => act({ action: 'confirm_tag', session: x.session, turn: x.turn, task }) })),
      items.length === 0 && h('div', { className: 'dshm-meta', style: { padding: '12px 14px' } }, '还没有记录')),
    t && !t.closed && !b.readonly && h('div', { className: 'dshm-foot' },
      confirm ? h(React.Fragment, null,
        h('span', null, `确认把 ${t.id} 标为「${confirm === 'done' ? '完成' : '取消'}」？`),
        h('button', { className: `dshm-btn${confirm === 'cancel' ? ' no' : ''}`, onClick: () => { act({ action: confirm, task: t.id }); setConfirm(null) } }, '确认'),
        h('button', { className: 'dshm-btn', onClick: () => setConfirm(null) }, '算了'))
        : h(React.Fragment, null,
          h('button', { className: 'dshm-btn', onClick: () => setConfirm('done') }, '标记完成'),
          h('button', { className: 'dshm-btn no', onClick: () => setConfirm('cancel') }, '不做了'))))
}

/** 一轮对话的全文：展开时才从会话记录里读。 */
function TurnFull({ session, turn, sessions, nos, onNo, task }: any) {
  const b = useBoard()
  const [v, setV] = React.useState<any>(); const [err, setErr] = React.useState<string>()
  React.useEffect(() => { let alive = true; getJson(`/api/dsh-master/turn?session=${encodeURIComponent(session)}&turn=${turn}`).then(x => alive && setV(x)).catch(e => alive && setErr(String(e.message ?? e))); return () => { alive = false } }, [session, turn])
  if (err) return h('div', { className: 'dshm-err', style: { padding: 0 } }, err)
  if (!v) return h('div', { className: 'dshm-meta' }, '读取中…')
  if (!v.parts?.length) return h('div', { className: 'dshm-meta' }, '这一轮没有文字内容')
  return h(React.Fragment, null, ...v.parts.map((p: any, i: number) => h('div', { key: i, className: 'dshm-part', 'data-part': p.role },
    h('div', { className: 'who' }, p.role === 'user' ? '你' : p.role === 'relay' ? '插件转来' : who(session, b.master)),
    h(Md, { text: p.role === 'relay' ? stripHeader(p.text) : p.text, sessions, prefer: session, nos, onNo, curTask: task }))),
    !v.ended && h('div', { className: 'dshm-meta' }, '（这一轮还在进行）'))
}

function TimelineItem({ it, task, sessions, now, onConfirm, nos, onNo }: any) {
  const b = useBoard()
  const [open, setOpen] = React.useState(false)
  const jump = (session: string) => h('button', { className: 'dshm-link', onClick: () => openSessionWith(session), title: '需要看上下文时打开那个会话（宿主没有跳到某一轮的接口）' }, ' · 原对话 ↗')
  const toggle = (has: boolean) => has ? h('button', { className: 'dshm-link', 'data-expand': '1', style: { marginLeft: 6 }, onClick: () => setOpen(x => !x) }, open ? '收起 ▴' : '展开 ▾') : null
  const row = (kind: string, head: any, full: any, session?: string) => h('div', { className: 'dshm-ev', 'data-kind': kind, ...(it.role ? { 'data-role': it.role } : {}), ...(it.no ? { 'data-item-no': it.no, id: `dshm-item-${it.no}` } : {}) },
    h('span', { className: 't' }, showTime(it.at, now)),
    h('div', { className: 'dshm-txt' }, head, it.no ? h('span', { className: 'dshm-no' }, `· #${it.no}`) : null, toggle(!!full), session && jump(session), open && full && h('div', { className: 'dshm-full' }, full)))
  const line = (t: string) => h(RefText, { text: t.length > 160 ? t.slice(0, 160) + '…' : t, nos, onNo, curTask: task })
  if (it.kind === 'turn') return row('turn', h(React.Fragment, null,
    h('span', { className: 'k' }, `${it.session === b.master ? '总管对话' : it.session} · 第 ${it.turn} 轮`),
    h('span', { className: 'dshm-why' }, it.role === 'primary' ? it.why : it.role === 'also' ? `也提到 · ${it.why}` : '可能相关'),
    h(RefText, { text: String(it.excerpt ?? ''), nos, onNo, curTask: task }),
    it.role === 'maybe' && h('button', { className: 'dshm-link', style: { marginLeft: 8 }, onClick: () => onConfirm(it) }, `确认归到 ${task}`)),
    h(TurnFull, { session: it.session, turn: it.turn, sessions, nos, onNo, task }), it.session)
  if (it.kind === 'message') {
    const text = stripHeader(String(it.text))
    const one = text.replace(/\s+/g, ' ')
    return row('message', h(React.Fragment, null, h('span', { className: 'k' }, `${who(it.from, b.master)} → ${who(it.to, b.master)}`), line(one)),
      one.length > 160 || /\n/.test(text) ? h(Md, { text, sessions, prefer: it.from, nos, onNo, curTask: task }) : null, it.to === 'user' ? b.master : it.to)
  }
  if (it.kind === 'ask') return row('ask', h(React.Fragment, null, h('span', { className: 'k' }, `等你定 ${it.code ?? `#${it.id}`}`), it.question, it.state === 'answered' ? ` → ${askOutcome(it)}` : it.pending ? `（已选「${it.pending.answer}」，还没发出）` : '（未答）'),
    h(Md, { text: [`**问题**：${it.question}`, (it.options ?? []).length ? `**选项**：${it.options.join(' / ')}` : '', it.recommended !== null && it.recommended !== undefined && it.options?.[it.recommended] ? `**总管推荐**：${it.options[it.recommended]}` : '', it.state === 'answered' ? `**结果**：${askOutcome(it)}` : '**还没回答**'].filter(Boolean).join('\n\n'), sessions, nos, onNo, curTask: task }))
  const f = EVENT_TEXT[it.type]
  if (!f) return null
  const full = eventFull(it)
  const one = f(it.data ?? {}, it).replace(/\s+/g, ' ')
  if (it.type === 'task/linked') { // 关联：点 @X 跳到那个任务的时间线
    const other = String(it.data?.with ?? '')
    return row('event', h(React.Fragment, null, h('span', { className: 'k' }, '关联'),
      h('button', { className: 'dshm-link', 'data-link-task': other, onClick: () => setNav({ view: 'task', task: other }) }, `@${other}`), ' ', h(RefText, { text: String(it.data?.why ?? ''), nos, onNo, curTask: task })), null)
  }
  return row('event', h(React.Fragment, null, h('span', { className: 'k' }, EVENT_KIND[it.type] ?? '事件'), line(one)),
    full ? h(Md, { text: full, sessions, prefer: it.session, nos, onNo, curTask: task }) : null, it.session ?? undefined)
}

/** 会话视图（G6-3 对照 Claude 看板的会话弹窗补齐）：顶部一行汇总；每张卡片：名字 · 负责什么 · 状态标签；手上未结的任务（可点）；最近回报（时间 + 状态）；工作区。 */
// ---------------- G30 做梦：整理记忆 ----------------
export const dreamButton = (d: { on: boolean; running: boolean; open: number; off: string | null }): string => `整理记忆：${d.running ? '正在整理' : d.open ? `${d.open} 条建议` : d.on ? '开' : d.off ? '自动关了' : '关'}`
/** 合计里含整理记忆的那部分；拿不到用量的几次写明没算上。 */
export const dreamSpent = (u: any): string => !u?.dream ? '' : `（${u.dream.calls ? `含整理记忆 ${u.dream.calls} 次` : '含整理记忆'}${u.dream.cost !== undefined ? `，约 ${money(u.dream.cost, u.currency)}` : ''}${u.dream.maybe ? `；另有 ${u.dream.maybe} 次没成，可能已经花了，拿不到数，没算上` : ''}）`
/** 上一次整理的一行：什么时候、谁触发、哪个模型、花了多少、结果。 */
export function dreamLast(r: any, cost?: number, currency = '¥'): string {
  const u = r.usage; const spent = u ? `用了 ${tokens(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens)} token，${cost === undefined ? '没配单价，算不出钱' : `约 ${money(cost, currency)}`}` : r.maybeSpent ? '可能已经花了，但拿不到用量' : r.state === 'running' ? '' : '没花钱'
  const n = r.report.list.length; const done = r.report.list.filter((x: any) => x.result?.done).length
  const end = ({ running: '正在整理，一般一两分钟', failed: `没成：${r.why}`, stopped: `中断了：${r.why}`, empty: r.report.rejected.length ? '没有能用的建议' : '没有要整理的', open: `出了 ${n} 条建议，等你看`, applying: '正在改', applied: `采用了 ${done} 条`, dismissed: '建议都没要', undoing: '正在撤销', undone: `采用过，后来撤销了${r.why ? `（${r.why}）` : ''}`, replaced: '建议没处理，被后面一次替换了' } as any)[r.state] ?? r.state
  return [r.at, r.trigger === 'auto' ? '自动' : '你点的', r.model ?? '', end, spent].filter(Boolean).join(' · ')
}
/** 这次给模型看什么、放不下的怎么办（截断规则写明）。 */
export function dreamInput(x: any, lim: { chars: number; one: number }): string[] {
  return [`会发给模型：${x.memories} 条记忆（名字、说明、正文）和最近 ${x.logs} 篇开发日志，共 ${x.chars.toLocaleString('en-US')} 字。不发对话原文。`,
    `最多 ${(lim.chars / 10_000).toString()} 万字：记忆整条放、不截断，放不下的下次先看；日志每篇只取前面一段。`,
    ...(x.left.length ? [`这次放不下、下次先看：${x.left.join('、')}。`] : []), ...(x.idle?.length ? [`另有 ${x.idle.length} 条以前看过、没变，这次放不下就不看了。`] : []), ...(x.tooLong.length ? [`太长、不会看（一条超过 ${lim.one.toLocaleString('en-US')} 字）：${x.tooLong.join('、')}。`] : []),
    ...(x.protectedOnes.length ? [`不许动、只告诉它名字：${x.protectedOnes.join('、')}。`] : [])]
}
export const dreamTitle = (s: any): string => s.kind === 'merge' ? `合并：把 ${s.drop.join('、')} 并进 ${s.keep}` : s.kind === 'shorten' ? `缩短：${s.name}（${s.before[0]?.body.length} 字 → ${s.body.length} 字）` : `标过时：${s.name}`
/** G32-1：一次建议把看过的一多半都标过时 ⇒ 多半是看走眼、或被记忆里混的话带偏了。写一句提醒；不多就是空的。 */
export function dreamManyStale(r: any): string {
  const n = r.list.filter((s: any) => s.kind === 'stale').length; const of = r.shown.memories.length
  return n * 2 > of ? `这次建议把 ${n} 条标成过时，超过看过的一半（一共看了 ${of} 条）。先逐条看过再勾，这几条默认没勾。` : ''
}
/** 第 i 条勾没勾：默认勾着，标过时太多时那几条默认不勾；flip = 用户点过。改不成的不勾。 */
export const dreamPicked = (r: any, flip: Record<number, boolean>, i: number): boolean => !r.list[i].result?.why && !(r.list[i].kind === 'stale' && !!dreamManyStale(r)) !== !!flip[i]
function DreamCard({ card, act, busy }: { card: any; act: (b: any) => Promise<any>; busy: boolean }) {
  const list: any[] = card.report.list
  const [flip, setFlip] = React.useState<Record<number, boolean>>({}); const picks = list.map((_, i) => i).filter(i => dreamPicked(card.report, flip, i)); const many = dreamManyStale(card.report)
  return h('div', { className: 'dshm-ask', 'data-testid': 'dshm-dream-card', 'data-dream': card.id },
    h('div', null, h('b', null, `整理出 ${list.length} 条建议`), ' 勾着的才改；改之前会备份，改完能撤销。'),
    many && h('div', { className: 'dshm-err', style: { padding: 0 }, 'data-testid': 'dshm-dream-many' }, many),
    ...list.map((s, i) => h('div', { key: i, className: 'dshm-dream-item', 'data-dream-item': i },
      h('label', null, h('input', { type: 'checkbox', 'data-dream-pick': i, checked: dreamPicked(card.report, flip, i), disabled: busy || !!s.result?.why, onChange: () => setFlip(x => ({ ...x, [i]: !x[i] })) }), ' ', h('b', null, dreamTitle(s))),
      h('div', { className: 'dshm-meta' }, s.why), s.result?.why && h('div', { className: 'dshm-err', style: { padding: 0 } }, s.result.why),
      // 纯文字的意思丢没丢代码核不出来，只能靠人看 ⇒ 合并、缩短的默认展开
      h('details', { open: s.kind !== 'stale' }, h('summary', null, s.kind === 'stale' ? '看这条现在写的什么' : '看改之前 / 改之后'),
        ...s.before.map((b: any) => h('div', { key: b.name, className: 'dshm-dream-text' }, h('div', { className: 'dshm-meta' }, `现在 · ${b.name} — ${b.description}`), b.body)),
        s.kind === 'stale' ? h('div', { className: 'dshm-meta' }, '不会删：文件留着，搜得到，只是不再放进总管和成员的常驻记忆。') : h('div', { className: 'dshm-dream-text new' }, h('div', { className: 'dshm-meta' }, `改成 · ${s.kind === 'merge' ? s.keep : s.name} — ${s.description}`), s.body)),
      h('div', null, ...s.before.map((b: any) => h('button', { key: b.name, className: 'dshm-link', disabled: busy, title: '以后整理时不看正文、也不许建议改它', onClick: () => act({ action: 'dream-protect', name: b.name, on: true }) }, `以后别动 ${b.name}`)))) ),
    h('div', { className: 'dshm-acts' }, h('button', { className: 'dshm-btn go', 'data-testid': 'dshm-dream-apply', disabled: busy || !picks.length, onClick: () => act({ action: 'dream-apply', id: card.id, picks }) }, `采用勾着的 ${picks.length} 条`),
      h('button', { className: 'dshm-btn', 'data-testid': 'dshm-dream-dismiss', disabled: busy, onClick: () => act({ action: 'dream-dismiss', id: card.id }) }, '都不要')))
}
function DreamView({ now, brief, onChanged }: any) {
  const b = useBoard()
  const d = usePoll(() => getJson(withSession('/api/dsh-master/dream', b.sid)), [b.sid, brief?.running, brief?.open, brief?.on]); const models = usePoll(() => getJson(withSession('/api/dsh-master/models', b.sid)), [b.sid], 60_000)
  const [err, setErr] = React.useState<string>(); const [msg, setMsg] = React.useState<string>(); const [busy, setBusy] = React.useState(false)
  const act = async (body: any) => { if (busy) return; setBusy(true); setErr(undefined); setMsg(undefined)
    try { const r = await postJson(withSession('/api/dsh-master/action', b.sid), body); if (r.skipped?.length || r.done !== undefined) setMsg([`${body.action === 'dream-undo' ? '撤回了' : '改好了'} ${r.done} 条${body.action === 'dream-undo' ? '记忆' : '建议'}`, ...(r.skipped ?? []).map((x: any) => `${x.what}：${x.why}`)].join('；')) } catch (e: any) { setErr(e.message) } finally { setBusy(false); d.reload(); onChanged?.() } }
  const v = d.data; if (!v) return h('div', { className: 'dshm-meta', style: { padding: 14 } }, d.error ?? '读取中…')
  return h('div', { className: 'dshm-dream', 'data-testid': 'dshm-dream' },
    h('div', { className: 'dshm-acts' },
      !b.readonly && h('button', { className: `dshm-btn${v.on ? '' : ' go'}`, 'data-testid': 'dshm-dream-switch', 'aria-pressed': v.on, disabled: busy, onClick: () => act({ action: 'dream-switch', on: !v.on }) }, v.on ? '开着 · 点一下关掉' : '打开'),
      !b.readonly && h('button', { className: 'dshm-btn', 'data-testid': 'dshm-dream-run', disabled: busy || !v.on || v.running, title: v.on ? '马上调一次模型' : '先打开开关', onClick: () => act({ action: 'dream-run' }) }, v.running ? '正在整理…' : '现在整理一次'),
      h('select', { className: 'dshm-btn', 'data-testid': 'dshm-dream-model', 'aria-label': '用哪个模型', value: v.model ?? '', disabled: busy || b.readonly, onChange: (e: any) => act({ action: 'dream-model', model: e.target.value || null }) },
        h('option', { value: '' }, '用 DSH 的默认模型'), ...(models.data?.models ?? []).map((m: any) => h('option', { key: m.key, value: m.key }, m.label)), v.model && !(models.data?.models ?? []).some((m: any) => m.key === v.model) ? h('option', { value: v.model }, `${v.model}（现在用不了）`) : null)),
    v.off && h('div', { className: 'dshm-err', 'data-testid': 'dshm-dream-off', role: 'status', style: { padding: 0 } }, `${showTime(v.off.slice(0, 15), now)} ${v.off.slice(16)}`),
    h('div', null, '做梦：隔一天请模型看一遍这个项目的记忆，建议把重复的合并、啰嗦的缩短、过时的标出来。它只提建议，你点了才改。会花模型的钱，默认关。'),
    h('div', { className: 'dshm-meta', 'data-testid': 'dshm-dream-wait' }, v.on ? `下次自动整理：${v.waiting ?? '马上'}` : '关着：不会调模型。打开后满一天才会第一次自动整理；想马上看，打开后点「现在整理一次」。'),
    h('div', { 'data-testid': 'dshm-dream-input' }, ...dreamInput(v.next, { chars: v.limits.chars, one: v.limits.one }).map(x => h('div', { className: 'dshm-meta' }, x))),
    v.last && h('div', { 'data-testid': 'dshm-dream-last' }, `上次：${dreamLast(v.last, v.last.cost, v.currency)}`),
    msg && h('div', { className: 'dshm-wait', 'data-testid': 'dshm-dream-msg', role: 'status' }, msg), err && h('div', { className: 'dshm-err', 'data-testid': 'dshm-dream-err', role: 'alert' }, err),
    v.card && !b.readonly && h(DreamCard, { key: v.card.id, card: v.card, act, busy }),
    v.undo && !b.readonly && h('div', { className: 'dshm-ask', 'data-testid': 'dshm-dream-undo-box' }, h('div', null, `${showTime(v.undo.at, now)} 那次采用了：`), h('ul', { style: { margin: '4px 0', paddingLeft: 18 } }, ...v.undo.report.list.filter((s: any) => s.result).map((s: any, i: number) => h('li', { key: i }, s.result.done ? dreamTitle(s) : `没改 — ${dreamTitle(s)}：${s.result.why}`))),
      h('button', { className: 'dshm-btn no', 'data-testid': 'dshm-dream-undo', disabled: busy, onClick: () => act({ action: 'dream-undo', id: v.undo.id }) }, '撤销这次')),
    v.last?.report.rejected.length ? h('details', { 'data-testid': 'dshm-dream-rejected' }, h('summary', null, `没过检查、没给你看的 ${v.last.report.rejected.length} 条`), ...v.last.report.rejected.map((x: any, i: number) => h('div', { key: i, className: 'dshm-meta' }, `${x.what}：${x.why}`))) : null,
    v.protect.length ? h('div', { 'data-testid': 'dshm-dream-protect' }, '你说过别动的：', ...v.protect.map((n: string) => h('button', { key: n, className: 'dshm-link', disabled: busy, title: '点一下取消', onClick: () => act({ action: 'dream-protect', name: n, on: false }) }, `${n} ✕`))) : null)
}

function SessionsList({ sessions, now, unenrolled, onChanged }: any) {
  const b = useBoard()
  // G20：模型下拉的候选（宿主目录里现在能用的，授权清单里的排前面）。30 秒刷一次就够
  const models = usePoll(() => getJson(withSession('/api/dsh-master/models', b.sid)), [b.sid], 30_000)
  // G23（issue #4）：每个会话的用量 / 花费（服务端按增量读会话记录）
  const usage = usePoll(() => getJson(withSession('/api/dsh-master/usage', b.sid)), [b.sid], 30_000)
  const live = (s: any) => s.status === 'closed' ? `已关闭${s.closedBy ? `（${s.closedBy}）` : ''}` : s.live === 'running' ? '在线，忙' : s.live === 'idle' ? '在线，空闲' : '未加载'
  const tone = (s: any) => s.status === 'closed' ? 'mute' : s.live === 'running' ? 'run' : s.live === 'idle' ? 'ok' : 'mute'
  const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~')
  const m = sessions.find((s: any) => s.id === b.master)
  return h(React.Fragment, null,
    h(ModelsHint, { data: models.data }),
    usage.data?.supported && usage.data.total?.calls ? h('div', { className: 'dshm-grp', 'data-testid': 'dshm-usage-total', style: { fontWeight: 'normal' } }, `本项目合计：${usageText(usage.data.total, usage.data.currency)}${dreamSpent(usage.data)}`) : null,
    h('div', { className: 'dshm-grp', 'data-testid': 'dshm-sessions-summary' }, `管辖的会话：${sessions.filter((s: any) => s.role === 'exec').length} 个 · 总管 ${m ? live(m) : '—'} · 状态取自宿主，${showTime(now, now)}${unenrolled?.length ? ` · 未入编 ${unenrolled.length}` : ''}`),
    ...sessions.map((s: any) => h('div', { key: s.id, className: 'dshm-ev', 'data-session': s.id, style: { gridTemplateColumns: 'minmax(0,1fr) auto' } },
      h('div', { className: 'dshm-txt' },
        h('div', null, h('b', null, s.title), s.purpose ? h('span', { 'data-purpose': '1' }, ` · ${s.purpose}`) : null, ' ', h('span', { className: `dshm-chip ${tone(s)}`, 'data-live': '1' }, live(s))),
        h('div', { className: 'dshm-meta' }, `${s.id} · ${s.role === 'master' ? '总管' : '成员'} · 工作区 ${home(String(s.cwd ?? ''))}`),
        h('div', { className: 'dshm-meta', 'data-open-tasks': '1' }, s.open.length ? h(React.Fragment, null, '手上未结：', ...s.open.map((t: any) => { const id = t.id; return h('button', { key: id, className: 'dshm-link', 'data-task-link': id, style: { marginRight: 8 }, onClick: () => setNav({ view: 'task', task: id }) }, `${id}（${t.state}）${t.title}`) })) : '没有未结的任务'),
        h('div', { className: 'dshm-meta', 'data-last-report': '1' }, s.lastReport ? `最近回报：${showTime(s.lastReport.at, now)} ${s.lastReport.state ?? ''}${s.lastReport.task ? ` · ${s.lastReport.task}` : ''}` : '最近回报：—'),
        s.status !== 'closed' ? h(ModelLine, { s, models: models.data, sid: b.sid, onChanged: () => { onChanged?.(); models.reload() } }) : null,
        usage.data?.sessions?.[s.id] ? h('div', { className: 'dshm-meta', 'data-usage': s.id }, `用量：${usageText(usage.data.sessions[s.id], usage.data.currency)}`) : null),
      h('button', { className: 'dshm-btn', onClick: () => openSessionWith(s.id) }, '打开 ↗'))),
    // 未入编的会话：汇总里数了，列表里也要列出来（单独一组，能打开）
    h(Unenrolled, { list: unenrolled ?? [], now }))
}

/**
 * G20 会话卡片上的模型：显示宿主里的实际模型（没加载显示最后一次指定的），下拉换模型。
 * 只改这个会话，不动你的全局默认模型；DSH 0.2.1 不支持就只显示、提示升级。
 */
function ModelLine({ s, models, sid, onChanged, compact }: any) {
  const [err, setErr] = React.useState<string>(); const [busy, setBusy] = React.useState(false)
  const list: Array<{ key: string; label: string; allowed: boolean }> = models?.models ?? []
  const cur: string = s.model ?? ''
  const label = (k: string) => list.find(m => m.key === k)?.label ?? k
  const shown = cur ? `${label(cur)}${s.modelLive === false ? '（会话没加载，显示的是上次指定的）' : ''}` : 'DSH 默认模型'
  const change = async (to: string) => {
    if (!to || to === cur) return
    setErr(undefined); setBusy(true)
    try { await postJson(withSession('/api/dsh-master/action', sid), { action: 'set-model', session: s.id, model: to }); onChanged?.() } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const canPick = models?.supported && list.length > 0
  // G23 紧凑版（任务视图顶部成员小卡旁）：下拉本身显示当前模型，选别的就换；换不了时只显示模型名
  if (compact) {
    if (!canPick) return h('span', { className: 'dshm-meta', 'data-model-compact': s.id, title: '这个会话在用的模型' }, shown)
    const opts = list.some(m => m.key === cur) || !cur ? list : [{ key: cur, label: shown, allowed: false }, ...list]
    return h('span', { className: 'dshm-member-model' },
      h('select', { className: 'dshm-btn', 'data-model-pick': s.id, 'aria-label': `${s.title} 在用的模型（选别的就换，只改这个会话）`, title: '在用的模型：选别的就换，只改这个会话，不动全局默认模型', disabled: busy, value: cur,
        onChange: (e: any) => void change(e.target.value) },
        ...(cur ? [] : [h('option', { key: '', value: '' }, 'DSH 默认模型')]),
        ...opts.map(m => h('option', { key: m.key, value: m.key }, `${m.key === cur ? shown : m.label}${m.allowed ? ' · 总管可挑' : ''}`))),
      err ? h('span', { className: 'dshm-err', role: 'alert' }, ` ${err}`) : null)
  }
  return h('div', { className: 'dshm-meta', 'data-model': cur || 'default' },
    '模型：', h('b', null, shown),
    canPick ? h('select', { 'data-model-select': s.id, 'aria-label': `给 ${s.title} 换模型`, disabled: busy, value: '', style: { marginLeft: 8, maxWidth: '100%' },
      onChange: (e: any) => void change(e.target.value) },
      h('option', { value: '' }, '换模型…'),
      ...list.map(m => h('option', { key: m.key, value: m.key, disabled: m.key === cur }, `${m.label}${m.allowed ? ' · 总管可挑' : ''}${m.key === cur ? '（当前）' : ''}`))) : null,
    models && models.supported === false ? h('span', { 'data-model-unsupported': '1' }, ' · 这个 DSH 版本（0.2.1）不支持单独给会话换模型，升级到 0.2.2 后可以在这里换') : null,
    err ? h('span', { className: 'dshm-err', style: { display: 'block' } }, err) : null)
}

/**
 * G23「会话与模型」页顶部：总管能挑哪些模型、来源、没授权时怎么开（以前界面上看不到，只有总管调 master_models 才知道）。
 * 宿主不支持按会话选模型（0.2.1）时不显示：卡片上已经有升级提示。
 */
function ModelsHint({ data }: { data: any }) {
  if (!data || data.supported === false) return null
  const allowed: any[] = data.allowed ?? []
  const name = (m: any) => m.name ?? m.model
  const how = `${HOST_MODEL_SELECTION_PATH}打开「允许 Agent 为子智能体选择模型」、勾几个、保存（这份清单也会限制 DSH 子智能体自己能选的模型），或在插件配置写 memberModels.allowed`
  if (!allowed.length) return h('div', { className: 'dshm-wait', 'data-testid': 'dshm-models-hint', 'data-source': 'none', role: 'note' },
    '总管能挑的模型：还没授权。总管派活时不能给成员指定模型，成员都用 DSH 默认模型；你在下面（或任务列表顶部成员小卡旁）照样能给任何会话换模型。',
    h('div', { style: { marginTop: 4 } }, `要让总管按活挑模型：${how}。`))
  const from = data.source === 'config' ? '插件配置 memberModels.allowed' : `DSH ${HOST_MODEL_SELECTION_PATH}，这份清单也限制子智能体`
  return h('div', { className: 'dshm-grp', 'data-testid': 'dshm-models-hint', 'data-source': data.source, role: 'note', style: { fontWeight: 'normal' } },
    `总管能挑的模型（来自 ${from}）：`, allowed.map(m => `${name(m)}${m.available === false ? '（现在用不了）' : ''}`).join('、'), '。下拉里标「总管可挑」的就是这些；你自己可以换成任何模型。')
}

// ---------------- 原生对话里的小部件 ----------------
/** 每轮末尾：「归到 T005 · 依据 ▸」。按会话缓存 /turns，碰到没见过的轮次最多 3 秒拉一次。 */
const turnCache = new Map<string, { at: number; turns: Map<number, any> }>()
const turnSubs = new Set<() => void>()
async function loadTurns(session: string) {
  const c = turnCache.get(session)
  if (c && Date.now() - c.at < 3000) return
  turnCache.set(session, { at: Date.now(), turns: c?.turns ?? new Map() })
  try {
    const v = await getJson(`/api/dsh-master/turns?session=${encodeURIComponent(session)}`)
    turnCache.set(session, { at: Date.now(), turns: new Map((v.turns ?? []).map((x: any) => [x.turn, x])) })
    turnSubs.forEach(f => f())
  } catch { /* 下次再拉 */ }
}
function TurnTag({ turn, sessionId }: any) {
  ensureStyle()
  const n = typeof turn === 'object' ? Number(turn?.turn) : Number(turn)
  const [, force] = React.useReducer((x: number) => x + 1, 0)
  React.useEffect(() => { turnSubs.add(force); return () => { turnSubs.delete(force) } }, [])
  const info = turnCache.get(sessionId)?.turns.get(n)
  React.useEffect(() => { if (!info) void loadTurns(sessionId); const t = setTimeout(() => void loadTurns(sessionId), 4000); return () => clearTimeout(t) }, [sessionId, n, !!info])
  if (!info || (!info.primary && !info.maybe?.length && !info.also?.length)) return null
  const main = info.primary?.task ?? info.maybe?.[0] ?? info.also[0]
  return h('button', { className: 'dshm-pill', 'data-testid': 'dshm-turntag', 'data-task': main, onClick: () => openBoard(main), title: '在右侧栏打开这个任务' },
    info.primary ? h(React.Fragment, null, `第 ${n} 轮 · 归到 `, h('b', null, info.primary.task), ` · ${info.primary.why}${info.also?.length ? ` · 也提到 ${info.also.join('、')}` : ''} ▸`)
      : info.maybe?.length ? h(React.Fragment, null, `第 ${n} 轮 · 可能相关 `, h('b', null, info.maybe.join('、')), info.also?.length ? ` · 也提到 ${info.also.join('、')}` : '', ' ▸')
        : h(React.Fragment, null, `第 ${n} 轮 · 也提到 `, h('b', null, info.also.join('、')), ' ▸'))
}
const USER_REF = new RegExp(String.raw`(?<![\w./*·-])(?:(${TASK_SRC})[·\s-](${GATE_SRC})|(Q\d{4}-\d{1,3}))(?![\w*]|[.-][A-Za-z0-9])`, 'g')
/** 用户消息里的 G / Q 标签：悬停显示标题（用最近一次看板拉到的编号表），点了打开看板并弹卡片。 */
function RefChip({ node }: any) {
  ensureStyle()
  const d = node?.data ?? {}
  const ref: Ref = d.kind === 'gate' ? { kind: 'gate', task: d.task, gate: d.gate } : { kind: 'q', code: d.code }
  return h('span', { className: 'dshm-taskref', 'data-testid': 'dshm-refchip', role: 'button', tabIndex: 0, title: refTitle(ref, lastRefs), onClick: (e: any) => { const p = at(e); openRefCard(ref, p.x, p.y) } }, `◇ ${d.text}`)
}
function TaskRefChip({ node }: any) {
  ensureStyle()
  const task = node?.data?.task; const label = node?.data?.label ?? task
  return h('span', { className: 'dshm-taskref', 'data-testid': 'dshm-taskref', role: 'button', tabIndex: 0, onClick: () => openBoard(task), title: '在右侧栏打开这个任务' }, `◆ ${label}`)
}
/** 会话标题栏的「总管看板」按钮；总管会话第一次打开时自动开看板。 */
const autoOpened = new Set<string>()
function HeaderButton({ sessionId }: any) {
  ensureStyle()
  React.useEffect(() => {
    if (!sessionId || autoOpened.has(sessionId)) return
    let alive = true; let t: any
    // 是不是总管（旧单元的 master，或者某个项目的总管）：问服务端，不再写死 master
    getJson(withSession('/api/dsh-master/whoami', sessionId)).then((v: any) => {
      if (!alive || v?.role !== 'master' || autoOpened.has(sessionId)) return
      autoOpened.add(sessionId); t = setTimeout(() => openBoard(), 600)
    }).catch(() => {})
    return () => { alive = false; clearTimeout(t) }
  }, [sessionId])
  // G27：停着的时候，在哪个会话里都看得到「已全部停下」——不然发了话没人理，不知道为什么
  const [stopped, setStopped] = React.useState(false)
  React.useEffect(() => {
    if (!sessionId) return
    let alive = true
    const look = () => getJson(withSession('/api/dsh-master/whoami', sessionId)).then((v: any) => { if (alive) setStopped(!!v?.stopped) }).catch(() => {})
    look(); const t = setInterval(look, 5000)
    return () => { alive = false; clearInterval(t) }
  }, [sessionId])
  return h('button', { className: `dshm-hbtn${stopped ? ' stopped' : ''}`, 'data-testid': 'dshm-header-board', onClick: () => openBoard(), title: stopped ? '这个项目已全部停下：发的话先留着，在看板上点「继续」才会处理' : '在右侧栏打开总管看板' }, stopped ? '已全部停下 · 去看板' : '总管看板')
}
/** 左侧导航「总管看板」：没开张项目时和以前一样（打开总管会话 + 右侧栏看板）；有项目时列出来，点哪个开哪个的总管。 */
function MainRedirect() {
  ensureStyle()
  const [v, setV] = React.useState<any>()
  const [locked, setLocked] = React.useState<any>() // G21：插件在降级模式（状态目录被占着）⇒ 入口页直接说明，别去开总管
  const [tick, setTick] = React.useState(0)
  React.useEffect(() => { getJson('/api/dsh-master/projects').then(x => { setLocked(undefined); setV(x) }).catch((e: any) => e?.locked ? setLocked(e.locked) : setV({ projects: [], legacyMaster: LEGACY_MASTER })) }, [tick])
  const projects: any[] = v?.projects ?? []
  // G10：legacyMaster 为 null ⇒ 没有启用旧单元（新装默认），没开张项目时给开张说明，不去打开不存在的旧总管
  const legacyOn = v ? v.legacyMaster !== null : true
  React.useEffect(() => {
    if (!v || projects.length || !legacyOn) return
    openSessionWith(v.legacyMaster ?? LEGACY_MASTER); const t = setTimeout(() => openBoard(), 900); return () => clearTimeout(t)
  }, [v])
  if (locked) return h('div', { className: 'dshm', style: { padding: 24, height: 'auto' } },
    h('h2', { style: { fontSize: 16, margin: '0 0 8px' } }, '总管看板 · dsh-master 没有启动'),
    h(LockedBanner, { info: locked, onDone: () => setTick(x => x + 1) }))
  if (v && !projects.length && !legacyOn) return h('div', { className: 'dshm', 'data-testid': 'dshm-no-project', style: { padding: 24, height: 'auto' } },
    h('h2', { style: { fontSize: 16, margin: '0 0 8px' } }, '总管看板 · 还没有项目'),
    h('div', { className: 'dshm-meta', style: { lineHeight: 1.7 } },
      '点「新会话」，选好项目所在的文件夹，在 Agent 预设里选「dsh-master 总管」——选好就开张，不用先发消息：这个文件夹成了一个项目，这个会话就是它的总管（总管会自己先跑一轮，读开张通知）。',
      h('br'), 'Start a new session in your project folder with the “dsh-master 总管” agent preset; as soon as the preset is selected, that folder becomes a project and the session becomes its master (no first message needed).'))
  if (!v || !projects.length) return h('div', { style: { padding: 24, opacity: .7 } }, '总管看板在右侧栏：正在打开总管会话……')
  return h('div', { className: 'dshm', 'data-testid': 'dshm-project-picker', style: { padding: 24, height: 'auto' } },
    h('h2', { style: { fontSize: 16, margin: '0 0 8px' } }, '总管看板 · 选一个项目'),
    h('div', { className: 'dshm-meta', style: { marginBottom: 10 } }, '每个项目有自己的总管和看板。打开项目的总管会话，看板在右侧栏。'),
    ...projects.map((p: any) => { const m = p.master; return h('button', { key: p.id, className: 'dshm-row', 'data-project': p.id, onClick: () => { openSessionWith(m); setTimeout(() => openBoard(), 900) } },
      h('span', { className: 'dshm-rid' }, p.id), h('span', { className: 'dshm-rt' }, p.root), h('span', { className: 'dshm-chip run' }, '打开 ↗')) }),
    !legacyOn ? null : h('button', { className: 'dshm-row', 'data-project': '-', onClick: () => { openSessionWith(v.legacyMaster ?? LEGACY_MASTER); setTimeout(() => openBoard(), 900) } },
      h('span', { className: 'dshm-rid' }, '旧总管'), h('span', { className: 'dshm-rt' }, '没开张成项目之前的总管和任务'), h('span', { className: 'dshm-chip mute' }, '打开 ↗')))
}
function Icon({ size }: { size?: number }) {
  const s = size ?? 20
  return h('svg', { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
    h('rect', { x: 3.5, y: 4, width: 17, height: 16, rx: 3 }), h('path', { d: 'M8 9h8M8 13h5M8 17h7' }))
}

/** 左侧入口后面的件数（所有项目）。宿主 0.3.0 起有专门的位置；0.2.x 没有 ⇒ 画在图标右上角。 */
let trailing = 0; const trailSubs = new Set<() => void>()
function Trailing({ wide }: { wide?: boolean }) {
  ensureStyle()
  const n = useNotifier().count
  React.useEffect(() => { if (!wide) return; trailing++; trailSubs.forEach(f => f()); return () => { trailing--; trailSubs.forEach(f => f()) } }, [!!wide])
  return wide && n ? h('span', { className: 'dshm-count', 'data-testid': 'dshm-count', title: `${n} 件等你处理（所有项目）` }, n > 99 ? '99+' : n) : null
}
function EntryIcon({ size }: { size?: number }) {
  ensureStyle()
  const n = useNotifier().count
  const has = React.useSyncExternalStore(cb => { trailSubs.add(cb); return () => { trailSubs.delete(cb) } }, () => trailing > 0)
  if (!n || has) return h(Icon, { size })
  return h('span', { style: { position: 'relative', display: 'inline-flex' } }, h(Icon, { size }),
    h('span', { className: 'dshm-count', 'data-testid': 'dshm-count', style: { position: 'absolute', right: -5, top: -7, minWidth: 14, padding: '0 3px', fontSize: 9, lineHeight: '14px' } }, n > 99 ? '99+' : n))
}

// ---------------- @ 任务候选源 ----------------
/** 历史消息里的 @任务：引用块原文 `@[标签](dsh-master-task:ID)`，或纯文字 `@ID`（手打的；插件在 pre-step 把引用块改写成这种，存进会话记录的就是它）。 */
const TASK_LINK = /@\[([^\]\n]{1,160})\]\(dsh-master-task:((?:T\d{3,}|L\d{4}-\d+))\)|(?<![\w@\[/])@((?:T\d{3,}|L\d{4}-\d+))(?![\w-])/g
const candCache = new Map<string, { at: number; tasks: any[] }>()
async function loadCandidates(session: string): Promise<any[]> {
  const c = candCache.get(session)
  if (c && Date.now() - c.at < 5000) return c.tasks
  const v = await getJson(`/api/dsh-master/candidates?session=${encodeURIComponent(session)}`)
  candCache.set(session, { at: Date.now(), tasks: v.tasks ?? [] }); return v.tasks ?? []
}
export function taskSource() {
  return {
    trigger: '@', name: 'dsh-master-tasks', order: -1,
    async candidates(session: any, { query }: any) {
      const q = String(query ?? '').toLowerCase()
      const list = await loadCandidates(session.sessionId).catch(() => [])
      return list.filter((t: any) => !q || t.id.toLowerCase().includes(q) || t.title.toLowerCase().includes(q)).slice(0, 20)
        .map((t: any) => ({ name: t.id, label: `${t.id} ${t.title}`, description: `${t.state} · ${t.owner}`, section: '任务', value: t.id }))
    },
    onPick({ candidate }: any) {
      return { insert: { source: 'dsh-master-tasks', ref: candidate.value, label: String(candidate.label ?? candidate.value).slice(0, 60), clipboardText: `@${candidate.value}` } }
    },
    warm(session: any) { void loadCandidates(session.sessionId).catch(() => {}) },
    lexicon(session: any) { return candCache.get(session.sessionId)?.tasks.map((t: any) => t.id) },
    openReference(_s: any, { ref }: any) { openBoard(ref); return true },
    codec: { clipboardText: (ref: string) => `@${ref}`, serialize: (ref: string) => Promise.resolve(`@[${ref}](dsh-master-task:${ref})`) },
  }
}

export const inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'inputTriggers', 'uiConversation', 'sessions', 'uiWorkspace']
export function apply(ctx: Ctx): void {
  rootCtx = ctx
  ensureStyle()
  // 右侧栏标签 + 「开始」页入口
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: TAB_ID, kind: BOARD_KIND, priority: 'extension', title: () => '总管看板',
    guide: [{ id: 'board', order: 5, title: () => '总管看板', description: () => '任务列表、时间线、等你定' }] }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, inject: (sessionId: string) => ({ sessionId }) }, Board))
  // @ 任务
  ctx.effect(() => ctx.inputTriggers.registerSource(taskSource()))
  ctx.uiConversation.userText.register({ id: 'dsh-master-task', order: 20, match(text: string, from: number) {
    TASK_LINK.lastIndex = from; const m = TASK_LINK.exec(text)
    return m ? { id: 'dsh-master-task', start: m.index, end: m.index + m[0].length, data: { label: m[1] ?? m[3], task: m[2] ?? m[3] } } : undefined
  } })
  ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({ name: 'conversation.user.text.node', key: 'dsh-master-task', priority: 100 }, TaskRefChip))
  // G6-3：用户自己发的消息里的跨任务闸门编号（T013·G14）和 Q 编号（光写的 G14 不知道是哪个任务的，不认）
  ctx.uiConversation.userText.register({ id: 'dsh-master-ref', order: 21, match(text: string, from: number) {
    USER_REF.lastIndex = from; const m = USER_REF.exec(text)
    return m ? { id: 'dsh-master-ref', start: m.index, end: m.index + m[0].length, data: m[1] ? { kind: 'gate', task: m[1], gate: m[2], text: m[0] } : { kind: 'q', code: m[3], text: m[0] } } : undefined
  } })
  ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({ name: 'conversation.user.text.node', key: 'dsh-master-ref', priority: 100 }, RefChip))
  // 每轮末尾小标签、会话标题栏按钮
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({ name: 'conversation.chat.turnTail', id: 'dsh-master', inject: (sessionId: string) => ({ sessionId }) }, TurnTag))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({ name: 'conversation.session.header.utilities', id: 'dsh-master-board', order: -4, inject: (sessionId: string) => ({ sessionId }) }, HeaderButton))
  // 左侧导航入口
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dsh-master', inject: () => ({}) }, MainRedirect))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-master', order: 5, label: () => '总管看板' }, EntryIcon))
  ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({ name: 'sidebar.panellist.trailing', id: 'dsh-master' }, Trailing)) // 0.2.x 没有这个位置，这句不起作用
  // G29：通知常驻在这里，不跟看板走
  notifier = new Notifier(browserEnv(() => getJson('/api/dsh-master/attention'), msg => openAttention(msg.items[0]!)))
  ctx.effect(() => { const stop = notifier!.start(); return () => { stop() } })
}
