/**
 * G28「等你定」（假模型 + 沙盒 + 独立无头 Chrome；不碰 3090 / 3082）。核心一条：用户选了的，不丢、不换、不重发。
 * - 推荐标记、「只看等我」的数和状态栏对得上；自己写答案，输入法选词时的回车不发；
 * - 选了先存着，到 10 秒才发；撤回改选；另一台设备选别的被挡；总管这时撤回 / 重新问被挡；
 * - 10 秒内全部停下、停着改选、停着重启 DSH ⇒ 继续以后才发，发一次；10 秒内重启 ⇒ 到点发一次；
 * - 发出去了、对方还在忙，DSH 就正常关了（宿主会清空收件箱）⇒ 重开后补发，成员和总管各只收到一次；
 * - 结了的写明：你选的 / 总管替你结的 / 总管撤回的 / 重新问了看哪条；
 * - 补 G27：确认框写明只停这一个项目；停着时排队的重活不开跑（入口的接线）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, type CdpPage, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const SHOTS = process.env.G28_SHOTS
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const gitRepo = (d: string) => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); return fs.realpathSync(d) }
const tokenOf = (sb: Sandbox) => [...fs.readdirSync(sb.logDir).filter(f => /^dsh\.\d+\.log$/.test(f)).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]))
  .flatMap(f => [...fs.readFileSync(path.join(sb.logDir, f), 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].map(m => m[1]!))].at(-1)!

it('G28：选了先存着、能撤回；停下、重启、关机都不丢不重发', async () => {
  const base = path.join(E2E_WORK, `g28-${Date.now()}`)
  const alpha = gitRepo(path.join(base, 'alpha')); const beta = gitRepo(path.join(base, 'beta'))
  const sb = await createSandbox({ name: 'g28', root: E2E_SANDBOX, slowMs: 9000, plugins: [path.join(ROOT, 'packages/dsh-master'), path.join(ROOT, 'spike/g5g-probe-plugin')],
    pluginConfig: { idleGraceMs: 600_000, fakeFreeGb: 32, masterCwd: gitRepo(path.join(base, 'legacy-master')), scheduleEverySeconds: 0, patrol: { intervalMs: 3_600_000 }, stopWaitMs: 3000 } })
  cleanups.push(() => sb.dispose())
  await sb.start()
  const reqs = () => sb.mock.requests()
  const quiet = () => sb.waitFor('假模型安静', async () => { const n = reqs().length; await sleep(2500); return reqs().length === n }, 90_000)
  const say = (sid: string, text: string) => sb.post('/dsh-master-debug/prompt', { sessionId: sid, text })
  const events = (type: string) => sb.get(`/dsh-master-debug/events?project=alpha&type=${encodeURIComponent(type)}`) as Promise<any[]>
  /** 宿主会话记录里，这个答案的用户消息有几条（看记录，不看请求：请求每次都带全部历史）。 */
  const got = async (sid: string, answer: string) => ((await sb.get(`/dsh-master-debug/history?sessionId=${sid}`)) as any[]).filter(e => e.type === 'user/message' && e.text.includes(`回答：${answer}`)).length
  const ask = async (x: any) => { const n = (await events('ask/open')).length; await say('ui-m', call('master_ask_user', x)); const e = await sb.waitFor('问好了', async () => { const v = await events('ask/open'); return v.length > n ? v.at(-1) : undefined }, 30_000); await quiet(); return e.data as { id: number; code: string } }
  const lastTool = async () => { await quiet(); return reqs().flatMap(r => r.messages.filter(m => m.role === 'tool').map(m => m.text)).at(-1)! }

  for (const [id, cwd] of [['ui-m', alpha], ['ui-b', beta]] as const) { await sb.post('/dsh-master-debug/create', { id, cwd }); await sb.post('/dsh-master-debug/select-preset', { sessionId: id, preset: 'dsh-master-master' }) }
  await sb.waitFor('都开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.length === 2); await quiet()
  await say('ui-m', call('master_spawn', { name: 'a', title: '写文案的' })); await quiet()
  await say('ui-m', call('master_dispatch', { task: 'L1224-1', kind: 'light', title: '写活动文案', to: 'a', text: '先等着' })); await quiet()

  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') }); cleanups.push(() => chrome.kill())
  const board = `[...document.querySelectorAll('[data-testid=dsh-master-board]')].find(e=>e.offsetParent!==null)`
  const at = (id: string) => `${board}?.querySelector('[data-testid=${id}]')`
  const card = (id: number) => `${board}?.querySelector('[data-ask="${id}"]')`
  const openBoard = async (p: CdpPage) => {
    await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000)
    await p.ev(`(()=>{const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&e.textContent.trim()==='继续');el&&(el.closest('button')||el).click()})()`); await sleep(600)
    await p.waitFor('探针客户端', `!!window.__g6probe`, 15_000)
    await p.ev(`window.__g6probe.openSession('ui-m')`); await sleep(1500)
    await p.ev(`[...document.querySelectorAll('[data-testid=dshm-header-board]')].find(e=>e.offsetParent!==null)?.click()`)
    await p.waitFor('alpha 看板', `${board}?.dataset.project === 'alpha'`, 20_000)
  }
  const shot = async (p: CdpPage, n: string) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.shot(path.join(SHOTS, `${n}.png`)) } }
  const api = (p: CdpPage, body: unknown) => p.ev<any>(`fetch('/api/dsh-master/action?session=ui-m',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-dsh-master':'1'},body:${JSON.stringify(JSON.stringify(body))}}).then(async r=>({status:r.status,...await r.json()}))`)
  const pick = async (p: CdpPage, id: number, i: number) => { await p.waitFor('选项在', `!!${card(id)}?.querySelector('[data-ask-option="${i}"]:not([disabled])')`, 20_000); expect(await p.click(`${card(id)}.querySelector('[data-ask-option="${i}"]')`)).toBe(true); await p.waitFor('写着已选', `!!${card(id)}?.querySelector('[data-testid=dshm-chosen]')`, 10_000); return Date.now() }
  const undo = async (p: CdpPage, id: number) => { expect(await p.click(`${card(id)}.querySelector('[data-testid=dshm-ask-undo]')`)).toBe(true); await p.waitFor('回到没选', `!!${card(id)}?.querySelector('[data-testid=dshm-ask-own]')`, 10_000) }
  let p = await chrome.page(); await p.size(1280, 860); await openBoard(p)

  // ── 还没建任务的提问也算进「只看等我」 ──
  const orphan = await ask({ task: 'L1224-9', question: '语气要口语还是书面？', options: ['口语', '书面'] })
  await p.waitFor('两处数字对得上', `${at('dshm-status-bar')}?.innerText.includes('等你定 1') && [...${board}.querySelectorAll('button')].some(b=>b.innerText==='只看等我（1）')`, 15_000)
  await say('ui-m', call('master_ask_withdraw', { code: orphan.code, reason: '资料里写了，用口语' })); await quiet()
  await p.waitFor('撤回的卡片没了', `!${card(orphan.id)}`, 15_000)

  // ── 推荐 + 倒数 + 另一台设备 + 总管插手 + 撤回改选 ──
  const q1 = await ask({ task: 'L1224-1', question: '海报标题用哪一句？推荐第二句：字少，手机上一行放得下。', options: ['周末一起来读诗', '来读诗吧'], recommend: 2 })
  await p.waitFor('推荐标在第二个上', `/推荐/.test(${card(q1.id)}?.querySelector('[data-ask-option="1"]')?.innerText ?? '') && !/推荐/.test(${card(q1.id)}.querySelector('[data-ask-option="0"]').innerText)`, 15_000); await shot(p, '1-带推荐的卡片')
  const other = await chrome.page(); await other.size(1280, 860); await openBoard(other) // 先开好：开一个页面要七八秒，点了再开就到点发出了
  await pick(p, q1.id, 0); expect(await p.ev<string>(`${card(q1.id)}.innerText`)).toMatch(/已选「周末一起来读诗」 · (10|[89]) 秒后发出/); await shot(p, '2-倒数和撤回')
  expect(await api(other, { action: 'answer', ask: q1.id, answer: '来读诗吧' })).toMatchObject({ status: 400, code: 'taken', error: expect.stringContaining('已经选了「周末一起来读诗」') })
  await undo(p, q1.id); await other.waitFor('另一台也看得到撤回了', `!!${card(q1.id)}?.querySelector('[data-testid=dshm-ask-own]')`, 15_000)
  await sleep(12_000); expect(await events('ask/answered'), '撤回以后不发').toEqual([])
  // 两台差不多同时点了不同的：后点的那台看到报错，卡片变成先选的
  await pick(p, q1.id, 0); await other.ev(`${card(q1.id)}.querySelector('[data-ask-option="1"]')?.click()`)
  await other.waitFor('后点的看到先选的', `${card(q1.id)}?.querySelector('[data-testid=dshm-chosen]')?.innerText.includes('周末一起来读诗')`, 10_000); await undo(other, q1.id); await other.close()
  await p.waitFor('这台也回到没选', `!!${card(q1.id)}?.querySelector('[data-testid=dshm-ask-own]')`, 15_000)

  // ── 自己写：输入法选词时的回车不发 ──
  const own = `${card(q1.id)}.querySelector('[data-testid=dshm-ask-own]')`
  await p.click(own); await p.send('Input.imeSetComposition', { text: 'zhou mo', selectionStart: 7, selectionEnd: 7 })
  await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 }); await sleep(800)
  expect(await p.ev(`!!${card(q1.id)}.querySelector('[data-testid=dshm-chosen]')`), '选词时按回车不能发').toBe(false)
  await p.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }); await p.send('Input.insertText', { text: '周末来读诗' }); await sleep(300); await shot(p, '3-自己写答案')
  expect(await p.ev(`${own}.value`)).toBe('周末来读诗')
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await p.waitFor('回车发出', `${card(q1.id)}?.querySelector('[data-testid=dshm-chosen]')?.innerText.includes('周末来读诗')`, 5000); const t1 = Date.now()
  // 总管这时撤回、重新问都不行
  await say('ui-m', call('master_ask_withdraw', { code: q1.code, reason: 'x' })); await sb.waitFor('总管撤不了', () => reqs().some(r => r.messages.some(m => m.role === 'tool' && m.text.includes('不能撤回'))) || undefined, 8000)
  await sb.waitFor('发出', async () => (await events('ask/answered')).length === 1 || undefined, 20_000); expect(Date.now() - t1).toBeGreaterThan(9000)
  await sb.waitFor('成员收到', async () => await got('alpha.a', '周末来读诗') === 1 || undefined, 20_000); await quiet(); expect(await got('ui-m', '周末来读诗')).toBe(0)

  // ── 10 秒内全部停下（还有一件重活在跑、一件排着） ──
  const heavyFile = (n: string) => fs.existsSync(path.join(alpha, n)) || fs.existsSync(path.join(base, n))
  await say('alpha.a', call('heavy_run', { label: 'one', command: `touch ${base}/H1-START; sleep 45; touch ${base}/H1`, min_free_gb: 1 })); await quiet()
  await say('alpha.a', call('heavy_run', { label: 'two', command: `touch ${base}/H2`, min_free_gb: 1 })); await quiet(); expect(heavyFile('H1-START')).toBe(true)
  await say('ui-m', 'G28-DRAIN'); await quiet() // 直接跟成员说的话会转一份给总管，假模型会把里面的 CALL 当成总管自己的 ⇒ 先消化掉
  const q2 = await ask({ task: 'L1224-1', question: '海报底色用哪个？', options: ['米白', '浅蓝'], recommend: 1 })
  await p.waitFor('停的按钮', `!!${at('dshm-stop')}`, 10_000); await pick(p, q2.id, 0); await p.ev(`${at('dshm-stop')}.click()`)
  await p.waitFor('确认框', `/照常跑/.test(${at('dshm-stop-box')}?.innerText ?? '')`, 10_000); const box = await p.ev<string>(`${at('dshm-stop-box')}.innerText`)
  expect(box).toContain('只停「alpha」这一个项目；「beta」照常跑。'); expect(box).toContain('还没发出的 1 个答案先留着'); await shot(p, '4-停下的确认框')
  await p.ev(`${at('dshm-stop-go')}.click()`); await sb.waitFor('停下记上了', async () => (await events('project/stopped')).length === 1 || undefined, 15_000); const n0 = reqs().length
  await sb.waitFor('第一件重活自己跑完', () => heavyFile('H1') || undefined, 60_000); await sleep(12_000)
  expect(reqs().length, '停着不调模型').toBe(n0); expect(heavyFile('H2'), '停着时排队的重活不开跑').toBe(false); expect(await events('ask/answered')).toHaveLength(1)
  expect(await p.ev<string>(`${card(q2.id)}.innerText`)).toContain('项目停着，点「继续」以后发出'); await shot(p, '5-停着时先留着')
  await undo(p, q2.id); await pick(p, q2.id, 1)
  await p.close(); await sb.stop(); await sb.start(); await sleep(14_000); expect(reqs().length).toBe(n0); expect(await events('ask/answered')).toHaveLength(1)
  p = await chrome.page(); await p.size(1280, 860); await openBoard(p); await p.waitFor('重启后还是选着', `${card(q2.id)}?.querySelector('[data-testid=dshm-chosen]')?.innerText.includes('浅蓝')`, 15_000)
  await p.waitFor('继续', `!!${at('dshm-continue')}`, 15_000); await p.ev(`${at('dshm-continue')}.click()`); await p.waitFor('列出要发的答案', `${at('dshm-continue-box')}?.innerText.includes('发出你选好的答案：${q2.code}「浅蓝」')`, 15_000)
  await p.ev(`${at('dshm-continue-go')}.click()`); await sb.waitFor('继续以后成员收到', async () => await got('alpha.a', '浅蓝') === 1 || undefined, 40_000); expect(await got('alpha.a', '米白')).toBe(0)
  await sb.waitFor('排队的重活接着跑', () => heavyFile('H2') || undefined, 20_000); await quiet()

  // ── 10 秒内重启 ──
  const q3 = await ask({ task: 'L1224-1', question: '要不要放二维码？', options: ['放', '不放'] })
  await pick(p, q3.id, 1); await p.close(); await sb.stop(); await sb.start()
  await sb.waitFor('重启后到点发', async () => await got('alpha.a', '不放') === 1 || undefined, 40_000); await quiet()

  // ── 发出去了、对方还在忙，DSH 就关了：收件箱被宿主清空 ⇒ 重开后补发，各一次 ──
  const q4 = await ask({ task: 'L1224-1', question: '几点开始？', options: ['上午十点', '下午三点'] }); const q5 = await ask({ task: 'L1224-9', question: '谁来主持？', options: ['店长', '志愿者'] })
  p = await chrome.page(); await p.size(1280, 860); await openBoard(p)
  await pick(p, q4.id, 1); await pick(p, q5.id, 0); await sleep(6500); await say('alpha.a', 'SLOW G28-BUSY-A'); await say('ui-m', 'SLOW G28-BUSY-M')
  await sb.waitFor('两条都发出了', async () => (await events('ask/answered')).length === 5 || undefined, 15_000); await sleep(400)
  expect([await got('alpha.a', '下午三点'), await got('ui-m', '店长')], '还排着，没处理').toEqual([0, 0])
  await p.close(); await sb.stop(); await sb.start()
  await sb.waitFor('补发到成员', async () => await got('alpha.a', '下午三点') > 0 || undefined, 60_000); await sb.waitFor('补发到总管', async () => await got('ui-m', '店长') > 0 || undefined, 60_000); await quiet(); await sleep(5000)
  await sb.stop(); await sb.start(); await sleep(8000); await quiet()
  expect([await got('alpha.a', '下午三点'), await got('ui-m', '店长')], '再重启也不重发').toEqual([1, 1])
  for (const x of ['周末来读诗', '浅蓝', '不放']) expect(await got('alpha.a', x), x).toBe(1)
  expect((await events('ask/answered')).map(e => e.data.answer)).toEqual(['周末来读诗', '浅蓝', '不放', '下午三点', '店长'])

  // ── 几种结法写清楚 ──
  const w = await ask({ task: 'L1224-1', question: '要不要请摄影？', options: ['要', '不要'] }); await say('ui-m', call('master_ask_withdraw', { code: w.code, reason: '店里已经有人拍了' })); await quiet()
  const c = await ask({ task: 'L1224-1', question: '名额多少？', options: ['20 人', '30 人'] }); await say('ui-m', call('master_ask_close', { code: c.code, answer: '30 人' })); await quiet()
  const r = await ask({ task: 'L1224-1', question: '收费吗？', options: ['免费', '收费'] }); const r2 = await ask({ task: 'L1224-1', question: '收不收费？收的话多少？', options: ['免费', '收 10 元', '收 20 元'], recommend: 1, replaces: r.code })
  expect(await lastTool()).toContain(r.code)
  p = await chrome.page(); await p.size(1280, 1000); await openBoard(p); await p.waitFor('新的在、旧的不在', `!!${card(r2.id)} && !${card(r.id)}`, 15_000)
  await p.ev(`${board}.querySelector('button[data-task="L1224-1"]').click()`)
  const tl = await p.waitFor<string>('时间线', `(${board}?.innerText.includes(${JSON.stringify(`总管重新问了，看 ${r2.code}`)}) && ${board}.innerText) || ''`, 15_000)
  expect(tl).toContain('下午三点（你选的）'); expect(tl).toContain('30 人（总管照你在对话里说的结的）'); expect(tl).toContain('总管撤回了：店里已经有人拍了')
  await p.ev(`[...${board}.querySelectorAll('*')].filter(e=>e.children.length===0&&e.textContent.includes('总管撤回了')).at(-1)?.scrollIntoView({block:'center'})`); await sleep(500); await shot(p, '6-几种结法'); await p.close()

  // ── 手机宽度 ──
  p = await chrome.page(); await p.size(390, 844); await openBoard(p); await p.waitFor('手机上有卡片', `!!${card(r2.id)}`, 15_000)
  await p.ev(`${card(r2.id)}.scrollIntoView({block:'center'})`); await sleep(400); await shot(p, '7-手机-卡片')
  const wide = `(()=>{const c=${card(r2.id)};const b=${board};return [c.scrollWidth<=c.clientWidth+1, b.scrollWidth<=b.clientWidth+1, document.documentElement.scrollWidth<=innerWidth+1]})()`
  expect(await p.ev(wide), '手机上不横向溢出').toEqual([true, true, true])
  expect(await p.ev(`parseFloat(getComputedStyle(${card(r2.id)}.querySelector('[data-testid=dshm-ask-own]')).fontSize)`), '小于 16px 时 iPhone 点输入框会放大页面').toBeGreaterThanOrEqual(16)
  await pick(p, r2.id, 1); await shot(p, '8-手机-倒数'); expect(await p.ev(wide)).toEqual([true, true, true]); await undo(p, r2.id); await p.close()
}, 900_000)
