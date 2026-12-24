/**
 * G30 做梦：定期整理记忆（假模型 + 沙盒 + 独立无头 Chrome；不碰 3090 / 3082）。
 * - 默认关，关着一次都不调；打开后点「现在整理一次」⇒ 单独一次调用：不给工具、不多出会话；
 * - 出一张卡片，只采用勾的；文件真的改了、备份在；撤销后一字不差；
 * - 花费写在上次那行，也算进项目合计；
 * - 正在整理时全部停下 ⇒ 马上中断；停着、暂停着不调；连续 3 次没成自动关掉；
 * - 自动：满了间隔、有新东西才跑；重启 DSH、开着两个网页都不多跑。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, type CdpPage, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const SHOTS = process.env.G30_SHOTS
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const gitRepo = (d: string) => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); return fs.realpathSync(d) }
const tokenOf = (sb: Sandbox) => [...fs.readdirSync(sb.logDir).filter(f => /^dsh\.\d+\.log$/.test(f)).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]))
  .flatMap(f => [...fs.readFileSync(path.join(sb.logDir, f), 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].map(m => m[1]!))].at(-1)!

async function boot(name: string, extra: Record<string, unknown> = {}) {
  const base = path.join(E2E_WORK, `${name}-${Date.now()}`); const alpha = gitRepo(path.join(base, 'alpha'))
  const sb = await createSandbox({ name, root: E2E_SANDBOX, plugins: [path.join(ROOT, 'packages/dsh-master'), path.join(ROOT, 'spike/g5g-probe-plugin')],
    pluginConfig: { idleGraceMs: 600_000, fakeFreeGb: 32, masterCwd: gitRepo(path.join(base, 'legacy-master')), scheduleEverySeconds: 0, patrol: { intervalMs: 3_600_000 }, stopWaitMs: 2000, pricing: { models: { 'mock/mock-1': { input: 2, output: 8 } } }, ...extra } })
  cleanups.push(() => sb.dispose()); await sb.start()
  const reqs = () => sb.mock.requests(); const quiet = () => sb.waitFor('假模型安静', async () => { const n = reqs().length; await sleep(2500); return reqs().length === n }, 90_000)
  const say = async (text: string) => { await sb.post('/dsh-master-debug/prompt', { sessionId: 'ui-m', text }); await quiet() }
  const events = (type: string) => sb.get(`/dsh-master-debug/events?project=alpha&type=${encodeURIComponent(type)}`) as Promise<any[]>
  /** 整理记忆那种调用（系统提示里有这几个字）。 */
  const dreams = () => reqs().filter(r => r.messages.some(m => m.text.includes('你在整理一个项目的长期记忆')))
  await sb.post('/dsh-master-debug/create', { id: 'ui-m', cwd: alpha }); await sb.post('/dsh-master-debug/select-preset', { sessionId: 'ui-m', preset: 'dsh-master-master' })
  await sb.waitFor('开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.length === 1); await quiet()
  const remember = (n: string, body: string, description = `${n} 的说明`) => say(call('memory_write', { name: n, type: 'reference', description, body }))
  const file = (n: string) => fs.readFileSync(path.join(alpha, '.dsh-master/docs/memory', `${n}.md`), 'utf8')
  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') }); cleanups.push(() => chrome.kill())
  const board = `[...document.querySelectorAll('[data-testid=dsh-master-board]')].find(e=>e.offsetParent!==null)`; const at = (id: string) => `${board}?.querySelector('[data-testid=${id}]')`
  const open = async (w = 1280, h = 900) => { const p = await chrome.page(); await p.size(w, h); await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000)
    await p.ev(`(()=>{const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&e.textContent.trim()==='继续');el&&(el.closest('button')||el).click()})()`); await sleep(600); await p.waitFor('探针客户端', `!!window.__g6probe`, 15_000)
    await p.ev(`window.__g6probe.openSession('ui-m')`); await sleep(1500); await p.ev(`[...document.querySelectorAll('[data-testid=dshm-header-board]')].find(e=>e.offsetParent!==null)?.click()`); await p.waitFor('看板', `${board}?.dataset.project === 'alpha'`, 20_000)
    await p.waitFor('整理记忆按钮', `!!${at('dshm-view-dream')}`, 10_000); await p.ev(`${at('dshm-view-dream')}.click()`); await p.waitFor('整理页', `!!${at('dshm-dream-switch')}`, 15_000); return p }
  const tap = async (p: CdpPage, id: string) => { await p.waitFor(`${id} 能点`, `!!${at(id)} && !${at(id)}.disabled`, 15_000); await p.ev(`${at(id)}.click()`) }
  const txt = (p: CdpPage, id: string) => p.ev<string>(`${at(id)}?.innerText ?? ''`)
  const shot = async (p: CdpPage, n: string, top = true) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); if (top) await p.ev(`${at('dshm-dream')}?.scrollIntoView({block:'start'})`); await sleep(300); await p.shot(path.join(SHOTS, `${n}.png`)) } }
  const api = (p: CdpPage, body: unknown) => p.ev<any>(`fetch('/api/dsh-master/action?session=ui-m',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-dsh-master':'1'},body:${JSON.stringify(JSON.stringify(body))}}).then(async r=>({status:r.status,...await r.json()}))`)
  return { base, alpha, sb, reqs, quiet, say, events, dreams, remember, file, open, at, tap, txt, shot, api, board }
}
const reply = (list: unknown[]) => JSON.stringify({ suggestions: list })

it('G30：默认关；点了才改、能撤销；花费算进合计；停下就中断；3 次没成自动关', async () => {
  const t = await boot('g30'); const { sb, dreams, file, at, tap, txt, shot, api } = t
  await t.remember('api-timeout', '客服接口的地址是 https://api.example.com/v2，超时设 30 秒。这一条是很早以前写的，前前后后补过好几次，话说得很啰嗦，其实就是一个意思：别把超时调小。', '客服接口的地址和超时')
  await t.remember('port-main', '本地服务用 8080 端口，别占 3000。', '本地服务的端口'); await t.remember('port-and-log', '端口是 8080；日志在 /var/log/app，每天一份。', '端口和日志'); await t.remember('old-server', '旧服务器在 10.0.0.9，每晚备份。', '旧服务器'); await t.say(call('memory_write', { name: 'who-is-user', type: 'user', description: '用户是谁', body: '开店的，不写代码' }))
  let script: any; sb.mock.script = ms => ms.some(m => m.text.includes('你在整理一个项目的长期记忆')) ? script : undefined
  const suggestions = [{ kind: 'shorten', name: 'api-timeout', description: '客服接口的地址和超时', body: '客服接口 https://api.example.com/v2，超时 30 秒，别调小。', why: '同一个意思说了好几遍' },
    { kind: 'merge', keep: 'port-main', drop: ['port-and-log'], description: '本地端口和日志位置', body: '本地服务用 8080 端口，别占 3000。日志在 /var/log/app，每天一份。', why: '两条都在说 8080 端口' }, { kind: 'stale', name: 'old-server', why: '开发日志里写着旧服务器已经下线' }, { kind: 'stale', name: 'who-is-user', why: '试着动受保护的' }]
  script = { text: reply(suggestions), usage: { prompt_tokens: 12000, completion_tokens: 800, total_tokens: 12800 }, delayMs: 2500 }

  // ── 默认关：不调 ──
  let p = await t.open(); expect(await txt(p, 'dshm-view-dream')).toBe('整理记忆：关'); expect(await txt(p, 'dshm-dream-wait')).toContain('关着：不会调模型'); expect(await p.ev(`${at('dshm-dream-run')}.disabled`)).toBe(true); await shot(p, '1-默认关')
  expect(await api(p, { action: 'dream-run' })).toMatchObject({ status: 400, error: expect.stringContaining('先打开') }); await sleep(3000); expect(dreams()).toEqual([])

  // ── 打开、现在整理一次 ──
  const sessions = async () => (await sb.get('/dsh-master-debug/state?project=alpha')).sessions.length; const s0 = await sessions(); const dirs = () => execFileSync('/usr/bin/find', [path.join(sb.home, 'sessions'), '-name', 'session.v*'], { encoding: 'utf8' }).trim().split('\n').length; const d0 = dirs()
  await tap(p, 'dshm-dream-switch'); await p.waitFor('开了', `${at('dshm-view-dream')}.innerText==='整理记忆：开'`, 8000); expect(dreams(), '打开不等于马上跑').toEqual([])
  await p.ev(`(()=>{const b=${at('dshm-dream-run')};b.click();b.click()})()`); await p.waitFor('写着正在整理', `${at('dshm-view-dream')}.innerText==='整理记忆：正在整理'`, 8000)
  await p.waitFor('出卡片', `!!${at('dshm-dream-card')}`, 20_000); expect(dreams(), '连点只调一次').toHaveLength(1)
  const r = dreams()[0]!; expect(r.tools, '不给工具').toEqual([]); expect(r.messages.filter(m => m.role === 'user')).toHaveLength(1); const sent = JSON.parse(r.messages.find(m => m.role === 'user')!.text); expect(sent.memories).toHaveLength(4); expect(sent.protected).toEqual(['who-is-user']); expect(JSON.stringify(sent)).not.toContain('不写代码'); expect([await sessions(), dirs()], '不多出会话').toEqual([s0, d0])
  expect(await p.ev(`${at('dshm-dream-err')}?.innerText ?? ''`), '手快双击不报错').toBe(''); const card = await txt(p, 'dshm-dream-card'); expect(card).toContain('整理出 3 条建议'); expect(card).toContain('合并：把 port-and-log 并进 port-main'); expect(await txt(p, 'dshm-dream-rejected')).toContain('没过检查、没给你看的 1 条')
  expect(await txt(p, 'dshm-dream-last')).toMatch(/你点的 · mock\/mock-1 · 出了 3 条建议，等你看 · 用了 1\.3 万 token，约 ¥0\.03/); expect(await p.ev(`[...${at('dshm-dream-card')}.querySelectorAll('details')].map(d=>d.open)`), '合并、缩短的改前改后默认展开').toEqual([true, true, false]); await shot(p, '2-建议卡片')

  // ── G30-1：旧建议还没处理时再点一次，这次断网 ⇒ 旧卡片还在，照样能采用 ──
  const id0 = await p.ev(`${at('dshm-dream-card')}.dataset.dream`); sb.mock.fail('error'); await tap(p, 'dshm-dream-run'); await p.waitFor('写着没成', `${at('dshm-dream-last')}.innerText.includes('没成')`, 40_000); sb.mock.fail(null)
  expect(await p.ev(`${at('dshm-dream-card')}?.dataset.dream`), '旧卡片还在').toBe(id0); expect(await txt(p, 'dshm-view-dream')).toBe('整理记忆：3 条建议'); await shot(p, '2b-这次没成旧建议还在')
  await api(p, { action: 'dream-switch', on: false }); await api(p, { action: 'dream-switch', on: true }) // 关了再开，失败次数重新数

  // ── 只采用两条 ──
  const names = ['api-timeout', 'port-main', 'port-and-log', 'old-server']; const was = names.map(file); await p.ev(`${at('dshm-dream-card')}.querySelector('[data-dream-pick="0"]').click()`); await p.waitFor('按钮写 2 条', `${at('dshm-dream-apply')}.innerText==='采用勾着的 2 条'`, 5000); expect(names.map(file)).toEqual(was)
  await tap(p, 'dshm-dream-apply'); await p.waitFor('能撤销', `!!${at('dshm-dream-undo-box')} && !${at('dshm-dream-card')}`, 10_000); expect(file('api-timeout')).toBe(was[0]); expect(file('port-main')).toContain('/var/log/app'); expect(file('port-and-log')).toContain('stale: 并进了 [[port-main]]'); expect(file('old-server')).toContain('10.0.0.9'); expect((await txt(p, 'dshm-dream')).split('最多 4 万字').length - 1, '说明只写一遍').toBe(1); await shot(p, '3-采用以后')
  await tap(p, 'dshm-dream-undo'); await p.waitFor('撤销了', `!${at('dshm-dream-undo-box')}`, 10_000); expect(names.map(file)).toEqual(was); expect(await txt(p, 'dshm-dream-msg')).toContain('撤回了 3 条记忆'); expect((await txt(p, 'dshm-dream')).split('最多 4 万字').length - 1).toBe(1); await shot(p, '4-撤销以后')

  // ── 花费算进合计 ──
  await p.ev(`${at('dshm-view-sessions')}.click()`); await p.waitFor('合计里写了', `(${at('dshm-usage-total')}?.innerText ?? '').includes('含整理记忆 1 次，约 ¥0.03')`, 15_000); expect(await txt(p, 'dshm-usage-total'), '合计的数里真的加进去了（括号里那句是另算的）').toMatch(/输入 1\.2 万 .* 约 ¥0\.03（/); await p.ev(`${board(t)}.querySelector('.dshm-body').scrollTo(0,0)`); await shot(p, '5-花费算进合计', false); await p.ev(`${at('dshm-view-dream')}.click()`); await p.waitFor('回整理页', `!!${at('dshm-dream-run')}`, 8000)

  // ── 正在整理时全部停下 ⇒ 马上中断；停着、暂停着都不调 ──
  script = { ...script, delayMs: 60_000 }; const n = () => dreams().length; await tap(p, 'dshm-dream-run'); await sb.waitFor('调出去了', () => n() === 2 || undefined, 10_000); const t0 = Date.now(); expect(await api(p, { action: 'stop-all' })).toMatchObject({ status: 200 })
  await p.waitFor('写着中断了', `${at('dshm-dream-last')}.innerText.includes('中断了：项目全部停下了')`, 10_000); expect(Date.now() - t0).toBeLessThan(12_000); expect(await txt(p, 'dshm-dream-last')).toContain('可能已经花了'); expect(await api(p, { action: 'dream-run' })).toMatchObject({ status: 400, error: expect.stringContaining('全部停下') }); script = { ...script, delayMs: 0 }
  await api(p, { action: 'continue-all' }); await api(p, { action: 'pause' }); expect(await api(p, { action: 'dream-run' })).toMatchObject({ status: 400, error: expect.stringContaining('暂停着') }); await api(p, { action: 'resume' }); expect(n()).toBe(2)

  // ── 整理到一半关掉 DSH ──
  script = { ...script, delayMs: 60_000 }; await tap(p, 'dshm-dream-run'); await sb.waitFor('又调出去了', () => n() === 3 || undefined, 10_000); await p.close(); await sb.stop(); script = { ...script, delayMs: 0 }; await sb.start(); await sleep(6000); p = await t.open()
  expect(await txt(p, 'dshm-dream-last')).toMatch(/中断了：.*可能已经花了/); expect(n(), '重开不自己再跑').toBe(3)

  // ── 连续 3 次没成 ⇒ 自动关掉 ──
  const bad = async () => (await t.events('dream/failed')).filter(e => !e.data.stopped).length; const b0 = await bad()
  sb.mock.fail('error'); for (let i = 1; i <= 2; i++) { await tap(p, 'dshm-dream-run'); await sb.waitFor(`第 ${i} 次没成`, async () => await bad() === b0 + i || undefined, 40_000); await sleep(1500) }
  sb.mock.fail(null); script = { text: '好的，我看了一下，这些记忆都挺好的。' }; await tap(p, 'dshm-dream-run'); await p.waitFor('自动关了', `${at('dshm-view-dream')}.innerText==='整理记忆：自动关了'`, 20_000); expect(await txt(p, 'dshm-dream-off')).toMatch(/连续 3 次没成，自动关掉了。最后一次：模型回的不是约定的格式/); await shot(p, '6-自动关掉'); await p.close()

  // ── 手机宽度 ──
  script = { text: reply(suggestions) }; p = await t.open(390, 844); await tap(p, 'dshm-dream-switch'); await tap(p, 'dshm-dream-run'); await p.waitFor('手机上有卡片', `!!${at('dshm-dream-card')}`, 20_000); expect(await p.ev(`(()=>{const d=${at('dshm-dream')};return [d.scrollWidth<=d.clientWidth+1,document.documentElement.scrollWidth<=innerWidth+1]})()`)).toEqual([true, true]); await p.ev(`${at('dshm-dream-card')}.scrollIntoView({block:'start'})`); await shot(p, '7-手机-卡片', false); await p.close()
}, 900_000)
const board = (t: { board: string }) => t.board

it('G30 自动：满间隔、有新东西才跑；关着、暂停、停下一次都不调；重启、两个网页不多跑', async () => {
  const EVERY = 12_000; const t = await boot('g30a', { dream: { everyMs: EVERY } }); const { sb, dreams, api } = t; sb.mock.script = ms => ms.some(m => m.text.includes('你在整理一个项目的长期记忆')) ? { text: reply([]) } : undefined
  const n = () => dreams().length; await t.remember('note-one', '第一条'); const p = await t.open(), q = await t.open(); await sleep(EVERY * 1.5); expect(n(), '关着不调').toBe(0)
  await api(p, { action: 'dream-switch', on: true }); await sleep(EVERY * 0.6); expect(n(), '没满间隔不跑').toBe(0); await sb.waitFor('满了自动跑', () => n() === 1 || undefined, EVERY * 2); await sleep(EVERY * 2.2); expect(n(), '没有新东西不跑').toBe(1)
  await t.remember('note-two', '第二条'); await sb.waitFor('有新的再跑', () => n() === 2 || undefined, EVERY * 2.5); await api(p, { action: 'pause' }); await t.remember('note-three', '第三条'); await sleep(EVERY * 2.2); expect(n(), '暂停着不调').toBe(2)
  await api(p, { action: 'stop-all' }); await api(p, { action: 'resume' }); const all = t.reqs().length; await sleep(EVERY * 2.2); expect(t.reqs().length, '停着 0 次请求').toBe(all)
  await p.close(); await q.close(); await sb.stop(); await sb.start(); await sleep(EVERY * 1.8); expect(t.reqs().length, '停着重启也是 0 次').toBe(all); const p2 = await t.open(); await api(p2, { action: 'continue-all' }); await sb.waitFor('继续以后补上一次', () => n() === 3 || undefined, EVERY * 2.5); await p2.close()
  await sb.stop(); await sb.start(); await sleep(EVERY * 2.2); expect(n(), '重启不多跑').toBe(3)
}, 600_000)
