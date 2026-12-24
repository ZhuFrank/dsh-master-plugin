/**
 * G29 看板没开着也能通知（假模型 + 沙盒 + 独立无头 Chrome；不碰 3090 / 3082）。通知用替身记下来（真的系统通知在桌面端另测）。
 * - 看板开着、切到别的标签、收起右侧栏、主区切到整页、停在普通会话，都照弹；别的项目的也弹，点了跳到那个项目的那张卡片；
 * - 已经选了的不弹，撤回也不弹；刷新网页、网页关着的时候来的、重启 DSH：不漏不重弹；
 * - 开着两个网页只由一个发，那个关了另一个接上（真的 Web Locks）；左侧入口显示件数；
 * - 补 G28：成员的会话在 DSH 里被删掉 ⇒ 开机补发不被它卡住，答案改交给总管。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, type CdpPage, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const SHOTS = process.env.G29_SHOTS
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const gitRepo = (d: string) => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); return fs.realpathSync(d) }
const tokenOf = (sb: Sandbox) => [...fs.readdirSync(sb.logDir).filter(f => /^dsh\.\d+\.log$/.test(f)).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]))
  .flatMap(f => [...fs.readFileSync(path.join(sb.logDir, f), 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].map(m => m[1]!))].at(-1)!

async function boot(name: string, extra: Record<string, unknown> = {}) {
  const base = path.join(E2E_WORK, `${name}-${Date.now()}`)
  const alpha = gitRepo(path.join(base, 'alpha')); const beta = gitRepo(path.join(base, 'beta'))
  const sb = await createSandbox({ name, root: E2E_SANDBOX, slowMs: 9000, plugins: [path.join(ROOT, 'packages/dsh-master'), path.join(ROOT, 'spike/g5g-probe-plugin')],
    pluginConfig: { idleGraceMs: 600_000, fakeFreeGb: 32, masterCwd: gitRepo(path.join(base, 'legacy-master')), scheduleEverySeconds: 0, patrol: { intervalMs: 3_600_000 }, ...extra } })
  cleanups.push(() => sb.dispose()); await sb.start()
  const reqs = () => sb.mock.requests()
  const quiet = () => sb.waitFor('假模型安静', async () => { const n = reqs().length; await sleep(2500); return reqs().length === n }, 90_000)
  const say = (sid: string, text: string) => sb.post('/dsh-master-debug/prompt', { sessionId: sid, text })
  const events = (type: string, project = 'alpha') => sb.get(`/dsh-master-debug/events?project=${project}&type=${encodeURIComponent(type)}`) as Promise<any[]>
  const ask = async (question: string, project = 'alpha', task = 'L1224-9') => { const n = (await events('ask/open', project)).length; await say(project === 'alpha' ? 'ui-m' : 'ui-b', call('master_ask_user', { task, question, options: ['甲', '乙'] }))
    const e = await sb.waitFor('问好了', async () => { const v = await events('ask/open', project); return v.length > n ? v.at(-1) : undefined }, 30_000); return e.data as { id: number; code: string } }
  for (const [id, cwd] of [['ui-m', alpha], ['ui-b', beta]] as const) { await sb.post('/dsh-master-debug/create', { id, cwd }); await sb.post('/dsh-master-debug/select-preset', { sessionId: id, preset: 'dsh-master-master' }) }
  await sb.waitFor('都开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.length === 2); await quiet()
  return { base, alpha, sb, reqs, quiet, say, events, ask }
}

it('G29：看板关着也弹，不漏不重，点了跳到那张卡片', async () => {
  const { base, sb, quiet, say, ask } = await boot('g29')
  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') }); cleanups.push(() => chrome.kill())
  const board = `[...document.querySelectorAll('[data-testid=dsh-master-board]')].find(e=>e.offsetParent!==null)`
  const btn = (re: string) => `[...document.querySelectorAll('button,[role=tab],[role=button]')].filter(e=>e.getClientRects().length).find(e=>${re}.test((e.getAttribute('aria-label')||'').trim())||${re}.test(e.textContent.trim()))`
  const shot = async (p: CdpPage, n: string) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.shot(path.join(SHOTS, `${n}.png`)) } }
  /** 新网页：装替身通知，弹过的记在这个网页的 sessionStorage 里（刷新也在）。 */
  const newPage = async () => { const p = await chrome.page(); await p.size(1280, 860)
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{const K='__notes';const all=()=>JSON.parse(sessionStorage.getItem(K)||'[]');window.__objs=[];class N{constructor(t,o){this.title=t;this.body=o.body;this.tag=o.tag;const l=all();l.push({t,body:o.body});sessionStorage.setItem(K,JSON.stringify(l));window.__objs.push(this)}close(){}}N.permission='granted';N.requestPermission=async()=>'granted';window.Notification=N;window.__notes=all})()` })
    return p }
  const enter = async (p: CdpPage) => { await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000); await p.ev(`(()=>{const e=${btn('/^继续$/')};e&&e.click()})()`); await sleep(600); await p.waitFor('探针客户端', `!!window.__g6probe`, 15_000) }
  const openBoard = async (p: CdpPage) => { await p.ev(`window.__g6probe.openSession('ui-m')`); await sleep(1500); await p.ev(`[...document.querySelectorAll('[data-testid=dshm-header-board]')].find(e=>e.offsetParent!==null)?.click()`); await p.waitFor('alpha 看板', `${board}?.dataset.project === 'alpha'`, 20_000) }
  const notes = (p: CdpPage) => p.ev<Array<{ t: string; body: string }>>(`window.__notes()`)
  /** 60 秒内会合并成一条：测试里把「上次弹的时间」拨回去，不真等。 */
  const past = (p: CdpPage) => p.ev(`(()=>{const k='dsh-master.notify.seen';const v=JSON.parse(localStorage.getItem(k));v.sentAt=0;localStorage.setItem(k,JSON.stringify(v))})()`)
  const times = async (p: CdpPage, q: string) => (await notes(p)).filter(n => n.body.includes(q)).length
  const pops = async (p: CdpPage, q: string, what: string) => { await p.waitFor(what, `window.__notes().some(n=>n.body.includes(${JSON.stringify(q)}))`, 20_000); await past(p) }

  let p = await newPage(); await enter(p); await openBoard(p); const before = await ask('开关打开之前就有的？')
  await p.waitFor('卡片', `!!${board}.querySelector('[data-ask="${before.id}"]')`, 15_000)
  await p.waitFor('左侧入口有件数', `[...document.querySelectorAll('[data-testid=dshm-count]')].some(e=>e.getClientRects().length&&e.textContent==='1')`, 15_000); await shot(p, '1-左侧件数')
  // 件数不能盖住「总管看板」几个字（0.2.x 画在图标上，第一版盖住了「总」）
  expect(await p.ev(`(()=>{const c=[...document.querySelectorAll('[data-testid=dshm-count]')].find(e=>e.getClientRects().length).getBoundingClientRect();const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let n;while((n=w.nextNode())){if(n.data!=='总管看板')continue;const g=document.createRange();g.selectNodeContents(n);const r=g.getBoundingClientRect();if(r.width&&r.x<250)return c.right<=r.left+1||c.left>=r.right-1}return null})()`), '件数和字不重叠').toBe(true)
  // G33：点了拒绝 ⇒ 按钮写明被拦了、下面写去哪里开；改回允许 ⇒ 自己恢复，不用刷新
  const perm = (v: string) => p.ev(`(()=>{Notification.permission='${v}';Notification.requestPermission=async()=>'${v}'})()`)
  await perm('denied'); await p.click(btn('/^通知：(关|被浏览器拦了)$/')); await p.waitFor('写明被拦了', `!!${btn('/^通知：被浏览器拦了$/')} && /网站设置/.test(${board}.querySelector('[data-testid=dshm-notify-help]')?.innerText ?? '')`, 8000); await shot(p, '0-通知被拦了')
  await perm('granted'); await p.waitFor('自己恢复', `!!${btn('/^通知：关$/')} && !${board}.querySelector('[data-testid=dshm-notify-help]')`, 15_000)
  await p.click(btn('/^通知：关$/')); await p.waitFor('开了', `!!${btn('/^通知：开$/')}`, 5000)

  // ── 各种状态：看板在不在，都弹 ──
  const table: Array<[string, boolean, number]> = []
  const state = async (label: string, q: string, act?: () => Promise<unknown>) => { if (act) { expect(await act(), label).not.toBe(false); await sleep(1500) }
    const mounted = await p.ev<boolean>(`!!document.querySelector('[data-testid=dsh-master-board]')`); const t = Date.now(); await ask(q); await pops(p, q, label); table.push([label, mounted, Math.round((Date.now() - t) / 100) / 10]) }
  await state('看板开着', '状态一？'); await state('右侧栏切到新标签页', '状态二？', () => p.click(btn('/^(新标签页|New tab)$/'))); await state('主区切到自动化任务', '状态三？', () => p.click(btn('/^自动化任务$/'))); await shot(p, '2-看板不在时')
  await openBoard(p); await state('收起右侧栏', '状态四？', () => p.click(btn('/^收起右侧(边)?栏$/')))
  await state('停在别的项目的会话', '状态五？', async () => { await p.ev(`window.__g6probe.openSession('ui-b')`) })
  console.log('G29 对照', JSON.stringify(table)); expect(table.filter(x => !x[1]).length, '这几步里看板真的不在').toBeGreaterThanOrEqual(2)
  expect(await times(p, '开关打开之前就有的'), '打开开关时已经有的不弹').toBe(0); for (const x of '一二三四五') expect(await times(p, `状态${x}？`), x).toBe(1)
  expect((await notes(p))[0]!.t).toBe('总管看板 · alpha')

  // ── 人在自动化任务页、alpha；beta 来了一件 ⇒ 弹，点了跳到 beta 看板的那张卡片 ──
  await p.ev(`window.__g6probe.openSession('ui-m')`); await sleep(1000); await p.click(btn('/^自动化任务$/')); await sleep(1000)
  const far = await ask('beta 的海报用哪张？', 'beta'); await pops(p, 'beta 的海报', 'beta 的也弹'); expect((await notes(p)).at(-1)).toMatchObject({ t: '总管看板 · beta', body: expect.stringContaining(far.code) })
  await p.ev(`window.__objs.at(-1).onclick()`); await p.waitFor('跳到 beta 那张卡片', `${board}?.dataset.project === 'beta' && !!${board}.querySelector('[data-ask="${far.id}"]')`, 20_000)
  await p.waitFor('描了边', `${board}.querySelector('[data-ask="${far.id}"]').classList.contains('hit')`, 8000); await shot(p, '3-点了跳到那张卡片')

  // ── 选了的不弹；撤回也不弹 ──
  const api = (sid: string, body: unknown) => p.ev<any>(`fetch('/api/dsh-master/action?session=${sid}',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-dsh-master':'1'},body:${JSON.stringify(JSON.stringify(body))}}).then(r=>r.json())`)
  const n1 = (await notes(p)).length; expect(await api('ui-b', { action: 'answer', ask: far.id, answer: '甲' })).toMatchObject({ pending: '甲' }); await sleep(6500); await api('ui-b', { action: 'answer-undo', ask: far.id }); await sleep(7000); expect((await notes(p)).length).toBe(n1)
  // 已经定了的通知再点：说一句，不让人白找
  await api('ui-b', { action: 'answer', ask: far.id, answer: '甲' }); await p.waitFor('卡片没了', `!${board}?.querySelector('[data-ask="${far.id}"]')`, 25_000); await p.ev(`window.__objs.at(-1).onclick()`)
  await p.waitFor('说已经定了', `document.querySelector('[data-testid=dshm-notice]')?.textContent.includes('已经定了')`, 15_000)

  // ── 刷新、网页不在时来的、重启 DSH ──
  await enter(p); await sleep(7000); expect((await notes(p)).length, '刷新不重弹').toBe(n1)
  await p.open('about:blank', 500); await ask('网页关着时来的？'); await sleep(1500); await enter(p); await pops(p, '网页关着时来的？', '打开网页补上')
  const n2 = (await notes(p)).length; await quiet(); await sb.stop(); await sleep(6000); await sb.start(); await enter(p); await sleep(8000); expect((await notes(p)).length, '重启 DSH 不重弹').toBe(n2)
  await ask('重启以后的？'); await pops(p, '重启以后的？', '重启以后照弹')

  // ── 两个网页：只由一个发；那个关了另一个接上 ──
  const q = await newPage(); await enter(q); await sleep(3000); const both = async (t: string) => [await times(p, t), await times(q, t)] as const
  await ask('两个网页谁发？'); await sleep(13_000); const one = await both('两个网页谁发？'); expect([...one].sort()).toEqual([0, 1])
  const [lead, rest] = one[0] ? [p, q] : [q, p]; await past(rest); await lead.close(); await ask('发的那个关了？'); await rest.waitFor('另一个接上', `window.__notes().some(n=>n.body.includes('发的那个关了？'))`, 25_000); await sleep(6000); expect(await times(rest, '发的那个关了？')).toBe(1); expect(await times(rest, '两个网页谁发？')).toBe(0)
  p = rest

  // ── 等你点：跳到那个会话；60 秒内的合并成一条 ──
  await sb.post('/dsh-master-debug/prompt', { sessionId: 'ui-b', text: 'G29-IDLE' }); await quiet(); const had = (await notes(p)).length // 刚弹过，60 秒内
  await ask('合并的第一件？'); await ask('合并的第二件？', 'beta'); await sleep(8000); expect((await notes(p)).length, '60 秒内先攒着').toBe(had); await past(p)
  await p.waitFor('合并成一条', `window.__notes().at(-1).t==='总管看板：2 件事'`, 15_000); const m = (await notes(p)).at(-1)!; expect(m.body).toMatch(/\[alpha\] .*合并的第一件[\s\S]*\[beta\] .*合并的第二件/); void say
  await p.close()
}, 900_000)

it('补 G28：成员的会话在 DSH 里被删掉 ⇒ 开机补发不被它卡住，答案改交给总管；别的成员照补', async () => {
  const { sb, quiet, say, events, ask } = await boot('g29r', { askUndoMs: 0 })
  for (const n of ['a', 'b']) { await say('ui-m', call('master_spawn', { name: n, title: `成员 ${n}` })); await quiet(); await say('ui-m', call('master_dispatch', { task: `L1224-${n === 'a' ? 1 : 2}`, kind: 'light', title: `活 ${n}`, to: n, text: '先等着' })); await quiet() }
  const got = async (sid: string, t: string) => ((await sb.get(`/dsh-master-debug/history?sessionId=${sid}`)) as any[]).filter(e => e.type === 'user/message' && e.text.includes(t)).length
  const q1 = await ask('给 a 的？', 'alpha', 'L1224-1'), q2 = await ask('给 b 的？', 'alpha', 'L1224-2'); await quiet()
  const cookie = ((await fetch(`${sb.url}/?token=${tokenOf(sb)}`, { redirect: 'manual' })).headers.getSetCookie()).map(c => c.split(';')[0]).join('; ')
  await say('alpha.a', 'SLOW G29-A'); await say('alpha.b', 'SLOW G29-B'); await sleep(1500)
  for (const [x, v] of [[q1, 'a 的答案'], [q2, 'b 的答案']] as const) { const r = await fetch(`${sb.url}/api/dsh-master/action?session=ui-m`, { method: 'POST', headers: { cookie, origin: sb.url, 'content-type': 'application/json', 'x-dsh-master': '1' }, body: JSON.stringify({ action: 'answer', ask: x.id, answer: v }) }); expect(await r.json()).toMatchObject({ ok: true }) }
  await sb.waitFor('两条都投出去了', async () => (await events('message/delivered')).filter(e => /^answer:/.test(String(e.data?.key))).length === 2 || undefined, 15_000); expect([await got('alpha.a', 'a 的答案'), await got('alpha.b', 'b 的答案')]).toEqual([0, 0])
  await sb.stop(); const dir = execFileSync('/usr/bin/find', [path.join(sb.home, 'sessions'), '-type', 'd', '-name', 'alpha.a'], { encoding: 'utf8' }).trim(); expect(dir.startsWith(sb.home)).toBe(true); fs.rmSync(dir, { recursive: true }); const cache = path.join(sb.home, 'storages/session_projcache/sessions/alpha.a.json'); fs.rmSync(cache, { force: true })
  await sb.start(); await sb.waitFor('b 照补', async () => await got('alpha.b', 'b 的答案') > 0 || undefined, 60_000); await sb.waitFor('a 的改交给总管', async () => await got('ui-m', 'a 的答案') > 0 || undefined, 60_000)
  expect(await got('ui-m', '没送到：它的会话已经不在了')).toBe(1); await quiet(); await sleep(5000); expect([await got('alpha.b', 'b 的答案'), (await events('ask/rerouted')).length]).toEqual([1, 1])
}, 300_000)
