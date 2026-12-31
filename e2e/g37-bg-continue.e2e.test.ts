/**
 * G37（待办第 41 项）：停着的时候后台命令跑完，点「继续」后，停下时空闲的成员也要自动收到「跑完了」。
 * g27-stop 测的是中间关过 DSH 的那条路（走留底）；这里不关 DSH（走收件箱），以前这条路收不到，预告里也没列。假模型 + 沙盒 + 独立无头 Chrome。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const gitRepo = (d: string) => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); return fs.realpathSync(d) }
const tokenOf = (sb: Sandbox) => [...fs.readFileSync(path.join(sb.logDir, 'dsh.1.log'), 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].at(-1)![1]!

it('G37：停着时跑完的后台命令，继续后空闲的成员自动收到，正好一次；预告里先列出来', async () => {
  const base = path.join(E2E_WORK, `g37-${Date.now()}`); const alpha = gitRepo(path.join(base, 'alpha'))
  const sb = await createSandbox({ name: 'g37', root: E2E_SANDBOX, plugins: [path.join(ROOT, 'packages/dsh-master')], pluginConfig: { idleGraceMs: 600_000, masterCwd: gitRepo(path.join(base, 'legacy-master')), stopWaitMs: 3000 } })
  cleanups.push(() => sb.dispose()); await sb.start()
  const reqs = () => sb.mock.requests()
  const quiet = () => sb.waitFor('假模型安静', async () => { const n = reqs().length; await sleep(2500); return reqs().length === n }, 90_000)
  const say = (sid: string, text: string) => sb.post('/dsh-master-debug/prompt', { sessionId: sid, text })
  const notices = async (sid: string) => ((await sb.get(`/dsh-master-debug/history?sessionId=${sid}`)) as any[]).filter(e => e.type === 'user/message' && /^background job/.test(String(e.text))).map(e => String(e.text))
  // 认是哪条命令：DSH 0.2.2 起通知里附输出；0.2.1 只写命令和退出码，让会话用 job_output 看
  const of = (n: string) => new RegExp(`G37-OUT-${n}-42|touch G37-DONE-${n}\\)`)
  const done = (n: string) => fs.existsSync(path.join(alpha, `G37-DONE-${n}`)) || undefined
  await sb.post('/dsh-master-debug/create', { id: 'ui-m', cwd: alpha }); await sb.post('/dsh-master-debug/select-preset', { sessionId: 'ui-m', preset: 'dsh-master-master' })
  await sb.waitFor('开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.length === 1 || undefined); await quiet()
  for (const n of ['a', 'b']) { await say('ui-m', call('master_spawn', { name: n, title: `成员 ${n}` })); await quiet() }
  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') }); cleanups.push(() => chrome.kill())
  const p = await chrome.page(); await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 4000)
  const act = (action: string) => p.ev<any>(`fetch('/api/dsh-master/action?session=ui-m',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-dsh-master':'1'},body:JSON.stringify({action:'${action}'})}).then(r=>r.json())`)

  // a 连着两条都在停着时跑完；b 的继续以后才跑完（对照）
  const bg = (n: string, s: number) => call('bash', { command: `sleep ${s}; echo G37-OUT-${n}-$((40+2)); touch G37-DONE-${n}`, description: `g37 ${n}`, run_in_background: true })
  await say('alpha.a', bg('A1', 22)); await quiet(); await say('alpha.a', bg('A2', 20)); await say('alpha.b', bg('B', 60)); await quiet()
  expect([done('A1'), done('A2'), done('B')], '停之前都还在跑').toEqual([undefined, undefined, undefined])
  expect(await act('stop-all')).toMatchObject({ ok: true, stopped: true, interrupted: [] }); const n0 = reqs().length
  await sb.waitFor('A1 A2 停着时跑完', () => done('A1') && done('A2'), 60_000); await sleep(3000)
  expect(reqs().length, '停着时一次模型都不调').toBe(n0); expect(await notices('alpha.a')).toEqual([])
  const will = await p.ev<any>(`fetch('/api/dsh-master/continue-preview?session=ui-m',{credentials:'same-origin'}).then(r=>r.json())`)
  expect(will.waiting, '继续之前先列出来').toMatchObject([{ id: 'alpha.a', n: 2 }])
  expect(done('B'), 'B 这时还在跑').toBeUndefined()
  expect((await act('continue-all')).woke).toEqual(['alpha.a'])
  await sb.waitFor('没人说话，a 自己收到两条', async () => (await notices('alpha.a')).length >= 2 || undefined, 30_000)
  await sb.waitFor('b 继续后才跑完，照旧收到', async () => (await notices('alpha.b')).length >= 1 || undefined, 90_000); await quiet()
  const got = await notices('alpha.a'); expect(got).toHaveLength(2); expect(got[0]).toMatch(of('A1')); expect(got[1]).toMatch(of('A2'))
  expect(await notices('alpha.b')).toHaveLength(1)
  for (const n of ['A1', 'A2', 'B']) expect(reqs().slice(n0).some(r => r.messages.some(m => m.role === 'user' && /^background job/m.test(m.text) && of(n).test(m.text))), `模型看到 ${n} 跑完了`).toBe(true)
}, 300_000)
