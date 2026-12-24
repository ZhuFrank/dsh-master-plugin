/**
 * G32-1 排队消息（假模型 + 沙盒 + 独立无头 Chrome；不碰 3090 / 3082）。总管忙的时候，成员的回报会变成「排队消息」，之后一条一条各开一轮。
 * ① 总管忙时三个成员先后回报完成 ⇒ 界面上不出现「排队消息」，三条并进当前这一轮，总共 5 次模型调用（修之前 8 次）；
 * ② 总管空闲时来一条 ⇒ 照样叫醒，正好多一次；
 * ③ 插进去还没读到就点「全部停下」⇒ 停着 0 次调用；继续前预告的条数对得上，继续后正好一份；
 * ④ 插进去还没读到 DSH 就关了 ⇒ 重开补投，正好一份，正好多一次调用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const SHOTS = process.env.G32_SHOTS
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const tokenOf = (sb: Sandbox) => [...fs.readdirSync(sb.logDir).filter(f => /^dsh\.\d+\.log$/.test(f)).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]))
  .flatMap(f => [...fs.readFileSync(path.join(sb.logDir, f), 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].map(m => m[1]!))].at(-1)!

it('G32：总管忙时回报并进当前这一轮；空闲照样叫醒；停下、关 DSH 都不丢不重', async () => {
  const base = path.join(E2E_WORK, `g32-${Date.now()}`); const alpha = path.join(base, 'alpha'); fs.mkdirSync(alpha, { recursive: true }); execFileSync('git', ['init', '-q', alpha])
  const sb = await createSandbox({ name: 'g32', root: E2E_SANDBOX, plugins: [path.join(ROOT, 'packages/dsh-master'), path.join(ROOT, 'spike/g5g-probe-plugin')],
    pluginConfig: { legacy: 'off', idleGraceMs: 3_600_000, fakeFreeGb: 32, scheduleEverySeconds: 0, patrol: { intervalMs: 3_600_000 } } })
  cleanups.push(() => sb.dispose())
  // 假模型的「脑子」。成员：收到 G32-DO 就回报完成。总管：GO 派三件、等着、查一遍花名册再收尾；ONE 派一件就结束；HOLD 派一件以后想很久
  let memberMs = 1500; const isExec = (ms: any[]) => ms.some(m => m.text.includes('你是执行会话（'))
  sb.mock.script = ms => {
    const last = ms.at(-1)!; const tool = (name: string, args: unknown, delayMs = 0) => ({ tool: { name, args: JSON.stringify(args) }, delayMs })
    if (isExec(ms)) { const task = [...ms.map(m => m.text).join('\n').matchAll(/G32-DO (L1224-\d)/g)].at(-1)?.[1]; return last.role === 'tool' ? { text: '回报好了' } : task ? tool('master_report', { task, state: '完成', action: `${task} 做完了` }, memberMs) : undefined }
    const at = ms.findLastIndex(m => m.role === 'user' && /^G32-(GO|ONE|HOLD)/.test(m.text)); if (at < 0) return undefined
    const [, way, n = '0'] = /^G32-(GO|ONE|HOLD) ?(\d)?/.exec(ms[at]!.text)!; const k = ms.slice(at + 1).filter(m => m.role === 'tool').length
    const send = (i: number, to: string) => tool('master_dispatch', { task: `L1224-${i}`, kind: 'light', title: `活 ${i}`, to, text: `G32-DO L1224-${i}` })
    if (way === 'GO') return k < 3 ? send(k + 1, 'abc'[k]!) : k === 3 ? tool('master_sessions', {}, 9000) : { text: '三件都做完了，花名册里看过了。', delayMs: 3000 }
    if (k === 0) return send(Number(n), 'abc'[Number(n) % 3]!)
    const read = ms.slice(at + 1).some(m => m.role === 'user' && m.text.includes(`L1224-${n} 做完了`)); return { text: read ? '收到，这件完了。' : '先等着。', delayMs: way === 'HOLD' && !read ? 20_000 : 500 }
  }
  await sb.start()
  const reqs = () => sb.mock.requests(); const say = (t: string) => sb.post('/dsh-master-debug/prompt', { sessionId: 'ui-m', text: t })
  // 要比假模型最长的停顿（9 秒）久，不然会量早
  const quiet = async (s: number) => { let still = 0, last = -1; for (let i = 0; i < 120 && still < s; i++) { await sleep(1000); const n = reqs().length; still = n === last ? still + 1 : 0; last = n } }
  /** 总管自己的请求（不数成员、不数起标题）。 */
  const mine = (from: number) => reqs().slice(from).filter(r => !isExec(r.messages) && r.tools.length > 0)
  const copies = async (task: string) => ((await sb.get('/dsh-master-debug/history?sessionId=ui-m')) as any[]).filter(e => e.type === 'user/message' && String(e.text).includes('· 回报 ·') && String(e.text).includes(`${task} 做完了`)).length
  const steered = (task: string) => sb.waitFor(`${task} 的回报投进去了`, async () => ((await sb.get('/dsh-master-debug/events?project=alpha&type=message/delivered')) as any[]).some(e => String(e.data.key).startsWith(`report:${task}:`)) || undefined, 20_000)
  await sb.post('/dsh-master-debug/create', { id: 'ui-m', cwd: alpha }); await sb.post('/dsh-master-debug/select-preset', { sessionId: 'ui-m', preset: 'dsh-master-master' })
  await sb.waitFor('开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.length === 1 || undefined); await quiet(4)
  for (const n of 'abc') { await say('CALL master_spawn ' + JSON.stringify({ name: n, title: `成员 ${n}` })); await quiet(2) }
  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') }); cleanups.push(() => chrome.kill()); let p = await chrome.page(); await p.size(1280, 860)
  const open = async () => { await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000); await p.ev(`(()=>{const e=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='继续');e&&e.click()})()`); await sleep(800); await p.waitFor('探针', `!!window.__g6probe`, 15_000); await p.ev(`window.__g6probe.openSession('ui-m')`); await sleep(1500) }
  const shot = async (n: string) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.shot(path.join(SHOTS, `${n}.png`)) } }
  const act = (action: string) => p.ev<any>(`fetch('/api/dsh-master/action?session=ui-m',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-dsh-master':'1'},body:JSON.stringify({action:'${action}'})}).then(r=>r.json())`)
  await open()

  // ── ① 忙时三条 ──
  let n0 = reqs().length; await say('G32-GO 派三件，等它们做完再告诉我'); for (const i of [1, 2, 3]) await steered(`L1224-${i}`)
  expect(mine(n0).at(-1)!.plan, '三条到的时候总管还在忙').toMatchObject({ tool: { name: 'master_sessions' } }); await sleep(700)
  expect(await p.ev<string>(`document.querySelector('[data-queue-dock]')?.innerText ?? ''`), '界面不写排队消息').not.toContain('排队消息'); await shot('1-忙时三条回报')
  await quiet(20); expect(mine(n0).map(r => 'tool' in r.plan ? r.plan.tool.name : '文字')).toEqual(['master_dispatch', 'master_dispatch', 'master_dispatch', 'master_sessions', '文字'])
  for (const i of [1, 2, 3]) { expect(mine(n0).at(-1)!.messages.filter(m => m.role === 'user' && m.text.includes(`L1224-${i} 做完了`)), `L1224-${i}`).toHaveLength(1); expect(await copies(`L1224-${i}`)).toBe(1) }
  await shot('2-一轮就完')

  // ── ② 空闲时一条 ──
  memberMs = 5000; n0 = reqs().length; await say('G32-ONE 4'); await sb.waitFor('总管先结束了', async () => (mine(n0).length === 2 && (await sb.get('/dsh-master-debug/status?project=alpha'))['ui-m'] === 'idle') || undefined, 15_000); await quiet(10)
  expect(mine(n0)).toHaveLength(3); expect(mine(n0).at(-1)!.plan).toEqual({ text: '收到，这件完了。' }); expect(await copies('L1224-4')).toBe(1); memberMs = 1500

  // ── ③ 还没读到就全部停下 ──
  await say('G32-HOLD 5'); await steered('L1224-5'); expect(await copies('L1224-5'), '投进去了，总管还没读到').toBe(0); expect(await act('stop-all')).toMatchObject({ ok: true }); await sleep(1000); n0 = reqs().length; await sleep(6000); expect(reqs().length, '停着一次都不调').toBe(n0)
  const pre = await p.ev<any>(`fetch('/api/dsh-master/continue-preview?session=ui-m',{credentials:'same-origin'}).then(r=>r.json())`); expect(pre.waiting.find((w: any) => w.id === 'ui-m')).toMatchObject({ n: 1, first: expect.stringContaining('L1224-5') })
  expect(await act('continue-all')).toMatchObject({ ok: true, continued: true }); await quiet(5); expect(await copies('L1224-5')).toBe(1); expect(mine(n0), '和「接着做」那条一起，只多一次').toHaveLength(1)

  // ── ④ 还没读到 DSH 就关了 ──
  await say('G32-HOLD 6'); await steered('L1224-6'); expect(await copies('L1224-6')).toBe(0); await sb.stop(); n0 = reqs().length; await sb.start(); await sb.waitFor('补投了', async () => (await copies('L1224-6')) || undefined, 30_000); await quiet(8)
  expect(await copies('L1224-6'), '正好一份').toBe(1); expect(mine(n0)).toHaveLength(1); for (const i of [1, 2, 3, 4, 5]) expect(await copies(`L1224-${i}`), `L1224-${i} 没有再来一遍`).toBe(1)
  expect(((await sb.get('/dsh-master-debug/events?project=alpha&type=message/requeued')) as any[]).map(e => String(e.data.key).split(':')[1])).toEqual(['L1224-6'])
  const h = [...fs.readdirSync(sb.logDir)].filter(f => /^dsh\.\d+\.log$/.test(f)).map(f => fs.readFileSync(path.join(sb.logDir, f), 'utf8')).join('\n'); expect(h).not.toMatch(/delivery recorded|pre-step mentions/)
})
