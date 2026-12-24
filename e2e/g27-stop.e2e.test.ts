/**
 * G27 一键停掉全部（假模型 + 沙盒 + 真定时服务 + 独立无头 Chrome；不碰 3090 / 3082）。核心一条：停着的时候模型接口收到 0 次请求。
 * - 停之前：总管在想、成员在想、成员开的子代理在想，还有一个成员停不掉（故障注入），停的瞬间另一个成员正好回报；
 * - 停着：用户发话、到点提醒、空闲提醒、巡检、定时保底全都不调模型，等满它们的时间；关掉 DSH 再打开也一样；
 * - 停不掉的写明是谁、为什么；它手上那次调用回来以后也不再调下一次；
 * - DSH 正常关闭会清空每个会话的收件箱 ⇒ 停着时的话和回报要留底，重开后一条不少、顺序不变；继续到一半 DSH 没了，再开时接着送完、不重送；
 * - 继续：先列出会做什么，点了才放；被中断的接着做，停着时发的话、回报都送到，定时保底只建一条；连点不重复。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, type CdpPage, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const SHOTS = process.env.G27_SHOTS
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const gitRepo = (d: string) => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); return fs.realpathSync(d) }
const tokenOf = (sb: Sandbox) => [...fs.readdirSync(sb.logDir).filter(f => /^dsh\.\d+\.log$/.test(f)).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]))
  .flatMap(f => [...fs.readFileSync(path.join(sb.logDir, f), 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].map(m => m[1]!))].at(-1)!

it('G27：全部停下 ⇒ 一次模型都不调（含重启）；继续才接着做', async () => {
  const base = path.join(E2E_WORK, `g27-${Date.now()}`)
  const alpha = gitRepo(path.join(base, 'alpha')); const beta = gitRepo(path.join(base, 'beta'))
  const sb = await createSandbox({ name: 'g27', root: E2E_SANDBOX, slowMs: 7000, plugins: [path.join(ROOT, 'packages/dsh-master'), path.join(ROOT, 'spike/g5g-probe-plugin'), path.join(ROOT, 'spike/g27-break-plugin')],
    pluginConfig: { idleGraceMs: 2000, fakeFreeGb: 32, masterCwd: gitRepo(path.join(base, 'legacy-master')), scheduleEverySeconds: 60, patrol: { intervalMs: 5000 }, stopWaitMs: 3000 } })
  cleanups.push(() => sb.dispose())
  await sb.start()
  const reqs = () => sb.mock.requests()
  const quiet = () => sb.waitFor('假模型安静', async () => { const n = reqs().length; await sleep(2500); return reqs().length === n }, 90_000)
  const say = (sid: string, text: string) => sb.post('/dsh-master-debug/prompt', { sessionId: sid, text })
  const events = (type: string) => sb.get(`/dsh-master-debug/events?project=alpha&type=${encodeURIComponent(type)}`) as Promise<any[]>
  const mySchedules = async () => (((await sb.get('/dsh-master-debug/schedules')) ?? []) as any[]).filter(c => c.sessionId === 'ui-m' && String(c.title).startsWith('dsh-master 定时巡检保底') && c.status !== 'inactive')
  /** 用户消息里有这几个字的请求（不数 0.3.0 补发的守则）。 */
  const withText = (t: string, from = 0) => reqs().slice(from).filter(r => r.messages.some(m => m.role === 'user' && m.text.includes(t) && !m.text.trimStart().startsWith('<system-reminder>')))

  // ── 开张两个项目；alpha 有六个成员 ──
  for (const [id, cwd] of [['ui-m', alpha], ['ui-b', beta]] as const) { await sb.post('/dsh-master-debug/create', { id, cwd }); await sb.post('/dsh-master-debug/select-preset', { sessionId: id, preset: 'dsh-master-master' }) }
  await sb.waitFor('都开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.length === 2); await quiet()
  for (const n of ['x', 'sub', 'stuck', 'rep', 'edge', 'bg']) { await say('ui-m', call('master_spawn', { name: n, title: `成员 ${n}` })); await quiet() }
  await say('ui-m', call('master_dispatch', { task: 'L1224-1', kind: 'light', title: '写报告', to: 'rep', text: '先等着' })); await quiet()
  await say('ui-m', call('master_remind', { at: '1m', text: 'G27-REMIND 到点了' })); await quiet()
  const remindAt = Date.now() + 60_000
  await sb.waitFor('定时保底建好', async () => (await mySchedules()).length === 1 || undefined)

  // bg 有一条已经转到后台的命令（前台超 5 秒宿主自动转）：停不掉，会自己跑完，但跑完也不许叫醒模型
  await say('alpha.bg', call('bash', { command: 'sleep 45; touch G27-BG-DONE', description: 'g27 bg' }))
  await sb.waitFor('转到后台了', () => withText('sleep 45').length > 0 && reqs().some(r => r.messages.some(m => m.role === 'tool' && m.text.includes('background job'))) || undefined, 20_000)

  // ── 看板 ──
  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') }); cleanups.push(() => chrome.kill())
  const board = `[...document.querySelectorAll('[data-testid=dsh-master-board]')].find(e=>e.offsetParent!==null)`
  const at = (id: string) => `${board}?.querySelector('[data-testid=${id}]')`
  const openBoard = async (p: CdpPage) => {
    await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000)
    await p.ev(`(()=>{const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&e.textContent.trim()==='继续');el&&(el.closest('button')||el).click()})()`); await sleep(600)
    await p.waitFor('探针客户端', `!!window.__g6probe`, 15_000)
    await p.ev(`window.__g6probe.openSession('ui-m')`); await sleep(1500)
    await p.ev(`[...document.querySelectorAll('[data-testid=dshm-header-board]')].find(e=>e.offsetParent!==null)?.click()`)
    await p.waitFor('alpha 看板', `${board}?.dataset.project === 'alpha'`, 20_000)
  }
  const shot = async (p: CdpPage, n: string) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.shot(path.join(SHOTS, `${n}.png`)) } }
  let p = await chrome.page(); await p.size(1280, 860); await openBoard(p)

  // ── 大家都忙起来：总管、x、sub 的子代理都在等模型 ──
  await say('alpha.sub', call('subagent', { description: 'g27 sub', prompt: '\nSLOW G27-CHILD' })); await sleep(1200)
  await say('ui-m', 'SLOW G27-MASTER'); await say('alpha.x', 'SLOW G27-X')
  await sb.get('/g27-break?id=alpha.stuck&on=1')
  await sb.waitFor('三个都在等模型', () => ['G27-CHILD', 'G27-MASTER', 'G27-X'].every(t => withText(t).length > 0) || undefined, 10_000)
  await p.waitFor('有「全部停下」按钮', `!!${at('dshm-stop')}`, 15_000); await shot(p, '1-停之前')
  await p.ev(`${at('dshm-stop')}.click()`)
  await p.waitFor('确认框列好了', `/会话在干活/.test(${at('dshm-stop-box')}?.innerText ?? '')`, 10_000)
  const ask = await p.ev<string>(`${at('dshm-stop-box')}.innerText`)
  expect(ask).toMatch(/总管/); expect(ask).toMatch(/成员 x/); expect(ask).toMatch(/子代理/); expect(ask).toMatch(/一次模型都不调/); expect(ask).toMatch(/暂停总管/); expect(ask).toMatch(/有 1 条后台命令会自己跑完，停不掉，不花模型额度/); await shot(p, '2-确认框')
  expect(await p.ev(`!!${at('dshm-stopped')}`), '没确认之前不停').toBe(false)

  // ── 停的瞬间：rep 正好回报；确认按钮连点两下 ──
  await say('alpha.stuck', call('bash', { command: 'touch G27-STUCK-START; sleep 4.4; touch G27-STUCK-RAN', description: 'g27' }))
  await sb.waitFor('stuck 的命令真的开始了', () => fs.existsSync(path.join(alpha, 'G27-STUCK-START')) || undefined, 5000) // 只看「在跑」不够：可能还在等模型，那次调用会被闸拦下、它自己就停了
  await say('alpha.rep', call('master_report', { task: 'L1224-1', state: '完成', action: 'G27-REPORT 写完了' }))
  const pre = await p.ev<any>(`fetch('/api/dsh-master/stop-preview?session=ui-m',{credentials:'same-origin'}).then(r=>r.json())`)
  expect(pre.background, 'stuck 的命令在前台，不算停不掉的').toBe(1)
  await p.ev(`(()=>{const b=${at('dshm-stop-go')};b.click();b.click()})()`)
  await sb.waitFor('停下记上了', async () => (await events('project/stopped')).length >= 1 || undefined, 15_000)
  const n0 = reqs().length; const stoppedAt = Date.now()
  const again = await p.ev<any>(`fetch('/api/dsh-master/action?session=ui-m',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-dsh-master':'1'},body:JSON.stringify({action:'stop-all'})}).then(r=>r.json())`)
  expect(again).toMatchObject({ ok: true, stopped: true, already: true })
  const ev = await events('project/stopped'); expect(ev, '连点只停一次').toHaveLength(1)
  expect(ev[0].data.failed.map((f: any) => f.id)).toEqual(['alpha.stuck']); expect(ev[0].data.failed[0].why).toContain('宿主不让停')
  expect(ev[0].data.interrupted).toEqual(expect.arrayContaining(['ui-m', 'alpha.x', 'alpha.stuck']))
  // 停不掉的那个还在跑：如实写；它手上那次回来以后，本来要接着跑命令、再调模型
  const b = await p.waitFor<string>('写明谁没停下来', `(${at('dshm-stopped')}?.innerText.includes('没停下来') && ${at('dshm-stopped')}.innerText) || ''`, 6000)
  expect(b).toContain('成员 stuck'); expect(b).toContain('宿主不让停'); expect(b).toContain('不会再调模型'); expect(b).toContain('1 条后台命令还在跑（不花模型额度）'); await shot(p, '3-有一个没停下来')
  await p.waitFor('只剩后台命令在跑', `/^已全部停下.*1 条后台命令还在跑/.test(${at('dshm-stopped')}?.innerText ?? '')`, 12_000); await shot(p, '3b-后台命令还在跑')

  // ── 停着：发话、到点提醒、空闲提醒、巡检、定时保底都不调模型 ──
  await say('alpha.x', 'G27-WHILE-1'); await say('alpha.x', 'G27-WHILE-2'); await say('ui-m', 'G27-WHILE-M')
  await sb.waitFor('stuck 的命令自己跑完了', () => fs.existsSync(path.join(alpha, 'G27-STUCK-RAN')) || undefined, 10_000)
  await sleep(Math.max(0, remindAt - Date.now()) + 15_000); await sleep(Math.max(0, stoppedAt + 70_000 - Date.now()))
  expect(reqs().slice(n0).map(r => r.messages.at(-1)?.text.slice(0, 80)), '停着时模型接口应收到 0 次请求').toEqual([])
  expect(await mySchedules(), '定时保底删掉了').toEqual([])
  expect(fs.existsSync(path.join(alpha, 'G27-BG-DONE')), '后台命令自己跑完了（上面核过：跑完没有叫醒模型）').toBe(true)
  await p.waitFor('横幅', `/^已全部停下/.test(${at('dshm-stopped')}?.innerText ?? '')`, 10_000); await shot(p, '4-停着')
  expect(await p.ev<string>(`${at('dshm-stopped')}.innerText`)).toMatch(/起 · 排着 [1-9]\d* 条消息/)
  expect(await p.ev<string>(`${at('dshm-stopped')}.innerText`), '跑完就不再写').not.toContain('后台命令')
  await p.waitFor('会话标题栏也看得到', `[...document.querySelectorAll('[data-testid=dshm-header-board]')].some(e=>e.innerText.includes('已全部停下'))`, 10_000)
  // 别的项目不受影响
  await say('ui-b', 'G27-BETA'); await sb.waitFor('beta 照常', () => withText('G27-BETA', n0).length > 0 || undefined, 20_000); await quiet()

  // ── 关掉 DSH 再打开：还是停着，等满空闲提醒和巡检 ──
  await p.close(); await sb.stop()
  const dbFile = execFileSync('/usr/bin/find', [alpha, sb.home, '-name', 'master.db'], { encoding: 'utf8' }).trim().split('\n').find(f => { const d = new DatabaseSync(f, { readOnly: true }); try { return Number((d.prepare('SELECT count(*) AS c FROM held').get() as any).c) > 0 } finally { d.close() } })!
  /** 关闭前刚好投给宿主、插件还没来得及记账的那条：留底里有，投递表里还是「没投」。 */
  const justSent = (key: string, text: string) => { const d = new DatabaseSync(dbFile); const id = `dsh-master:${key}`; const at = new Date().toISOString()
    d.prepare("INSERT INTO deliveries(key,to_id,from_id,mode,text,summary,state,attempts,next_at_ms,last_error,created_at,updated_at) VALUES(?,'alpha.edge','system','followup',?,?,'pending',0,0,NULL,?,?)").run(key, text, text, at, at)
    d.prepare("INSERT INTO held(session,id,target,notice,message) VALUES('alpha.edge',?,'next-turn',0,?)").run(id, JSON.stringify({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-master', form: 'relay' } })); d.close() }
  justSent('g27-edge', 'G27-EDGE-1')
  const n1 = reqs().length; await sb.start() // 启动过程中也不许调
  await say('alpha.x', 'G27-WHILE-3'); await sleep(20_000)
  expect(reqs().slice(n1).map(r => r.messages.at(-1)?.text.slice(0, 80)), '重启后仍是 0 次').toEqual([])
  expect(await mySchedules()).toEqual([])
  p = await chrome.page(); await p.size(1280, 860); await openBoard(p)

  // ── 继续：先列出来，点了才放；连点不重复 ──
  await p.waitFor('有「继续…」', `!!${at('dshm-continue')}`, 15_000); await p.ev(`${at('dshm-continue')}.click()`)
  await p.waitFor('列出会做什么', `/成员 x/.test(${at('dshm-continue-box')}?.innerText ?? '')`, 15_000); await shot(p, '5-继续之前')
  const will = await p.ev<string>(`${at('dshm-continue-box')}.innerText`)
  expect(will).toMatch(/接着做被中断的那一轮：.*成员 x/); expect(will).toMatch(/成员 x：处理排着的 3 条消息/); expect(will, '同一条只算一次').toMatch(/成员 edge：处理排着的 1 条消息/)
  expect(will, '后台命令跑完的通知会叫醒 bg，要列出来').toMatch(/成员 bg：处理排着的 1 条消息/); expect(will, '子代理被停的通知会叫醒 sub，要列出来').toMatch(/成员 sub：处理排着的 1 条消息/); expect(will).toMatch(/补发 1 个到点提醒/)
  expect(reqs().length, '只是看一眼，不放').toBe(n1)
  const heldRows = (() => { const d = new DatabaseSync(dbFile, { readOnly: true }); try { return d.prepare("SELECT * FROM held WHERE session = 'alpha.x' ORDER BY seq").all() as any[] } finally { d.close() } })()
  expect(heldRows.map(x => JSON.parse(x.message).content[0].text)).toEqual(['G27-WHILE-1', 'G27-WHILE-2', 'G27-WHILE-3'])
  await p.ev(`(()=>{const b=${at('dshm-continue-go')};b.click();b.click()})()`)
  await sb.waitFor('继续记上了', async () => (await events('project/continued')).length >= 1 || undefined, 15_000)
  await sb.waitFor('停着时发的话都送到', () => ['G27-WHILE-1', 'G27-WHILE-2', 'G27-WHILE-3', 'G27-WHILE-M'].every(t => withText(t, n1).length > 0) || undefined, 90_000)
  await sb.waitFor('回报送到总管', () => withText('G27-REPORT', n1).length > 0 || undefined, 60_000)
  await sb.waitFor('到点提醒补发', () => withText('G27-REMIND', n1).length > 0 || undefined, 60_000)
  await sb.waitFor('被中断的接着做', () => withText('现在点了「继续」', n1).length > 0 || undefined, 60_000)
  await sb.waitFor('定时保底回来', async () => (await mySchedules()).length === 1 || undefined, 60_000)
  await quiet()
  expect(await events('project/continued'), '连点只继续一次').toHaveLength(1)
  // 送到的顺序和发的顺序一样，每条只送一次
  const last = withText('G27-WHILE-3', n1).at(-1)!.messages.filter(m => m.role === 'user').map(m => m.text).join('\n')
  const pos = ['G27-WHILE-1', 'G27-WHILE-2', 'G27-WHILE-3'].map(t => last.indexOf(t)); expect(pos).toEqual([...pos].sort((a, b) => a - b)); expect(last.split('G27-WHILE-1').length - 1).toBe(1)
  /** 某个会话的记录里，这几个字的用户消息有几条（看宿主记录，不看请求：请求每次都带全部历史）。 */
  const inRecord = async (sid: string, t: string) => ((await sb.get(`/dsh-master-debug/history?sessionId=${sid}`)) as any[]).filter(e => e.type === 'user/message' && e.text.includes(t)).length
  for (const n of ['x', 'stuck', 'rep', 'edge', 'bg', 'sub']) expect(will, `成员 ${n} 继续后会动，确认框里要写`).toContain(`成员 ${n}`)
  await sb.waitFor('刚投出去的那条送到', () => withText('G27-EDGE-1', n1).length > 0 || undefined, 30_000); await sleep(3000)
  expect(await inRecord('alpha.edge', 'G27-EDGE-1'), '补回和重投不能各来一遍').toBe(1)
  for (const [sid, t] of [['alpha.x', 'G27-WHILE-1'], ['alpha.x', 'G27-WHILE-2'], ['alpha.x', 'G27-WHILE-3'], ['ui-m', 'G27-WHILE-M']] as const) expect(await inRecord(sid, t), `${t} 只处理一次`).toBe(1)
  await p.waitFor('横幅没了、按钮回来', `!${at('dshm-stopped')} && !!${at('dshm-stop')}`, 15_000); await shot(p, '6-继续之后')
  await p.close()

  // ── 上次继续到一半 DSH 被杀：标记清了、留底还在一条处理过的和一条没处理的 ⇒ 再开时只送没处理的 ──
  await sb.stop()
  { const d = new DatabaseSync(dbFile); const ins = d.prepare('INSERT INTO held(session, id, target, notice, message) VALUES(?,?,?,0,?)')
    expect(Number((d.prepare('SELECT count(*) AS c FROM held').get() as any).c), '继续以后留底删干净').toBe(0)
    ins.run('alpha.x', heldRows[0].id, 'next-turn', heldRows[0].message); const m = JSON.parse(heldRows[0].message); m.id = 'g27-left'; m.content[0].text = 'G27-LEFT'; ins.run('alpha.x', 'g27-left', 'next-turn', JSON.stringify(m)); d.close() }
  justSent('g27-edge2', 'G27-EDGE-2')
  const n2 = reqs().length; await sb.start() // 基准在启动之前取：收尾在启动过程中就送了
  await sb.waitFor('没处理的送到', () => withText('G27-LEFT', n2).length > 0 || undefined, 60_000); await quiet()
  const x = withText('G27-LEFT', n2).at(-1)!.messages.filter(m => m.role === 'user').map(m => m.text).join('\n'); expect(x.split('G27-WHILE-1').length - 1, '处理过的不重送').toBe(1)
  await sb.waitFor('半途关掉那次刚投出去的也送到', () => withText('G27-EDGE-2', n2).length > 0 || undefined, 30_000); await sleep(3000)
  expect(await inRecord('alpha.edge', 'G27-EDGE-2')).toBe(1); expect(await inRecord('alpha.edge', 'G27-EDGE-1')).toBe(1); expect(await inRecord('alpha.x', 'G27-LEFT')).toBe(1)
}, 600_000)
