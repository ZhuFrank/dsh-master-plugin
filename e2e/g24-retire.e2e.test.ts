/**
 * G24：成员关掉以后，它的会话里「最后生效的」dsh-master 守则必须是「原身份已结束」，而且没有 master_* 工具——
 * 关掉的当下（不重启）和重启以后都一样。DSH 0.3.0 把会话开头的系统提示冻结、中途只补发变化，旧守则会留在开头那条里，
 * 所以这里看的是旧守则之后有没有跟着「已结束」那段；0.2.x 每轮重建系统提示，旧守则根本不在。
 * （假模型 + 沙盒，不碰 3090 / 3080 / 3081 / 3131。）
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, type Sandbox, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const gitRepo = (d: string) => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); return fs.realpathSync(d) }
const hostVersion = execFileSync('dsh', ['--version'], { encoding: 'utf8' }).trim()

it(`G24：关掉的成员当场和重启后都换成「原身份已结束」、没有 master_* 工具（DSH ${hostVersion}）`, async () => {
  const base = path.join(E2E_WORK, `g24r-${Date.now()}`)
  const alpha = gitRepo(path.join(base, 'alpha'))
  const sb: Sandbox = await createSandbox({ name: 'g24r', root: E2E_SANDBOX, plugins: [path.join(ROOT, 'packages/dsh-master')],
    pluginConfig: { idleGraceMs: 600_000, fakeFreeGb: 32, masterCwd: gitRepo(path.join(base, 'legacy-master')), patrol: { intervalMs: 3_600_000 } } })
  cleanups.push(() => sb.dispose())
  await sb.start()
  const quiet = () => sb.waitFor('假模型安静', async () => { const n = sb.mock.requests().length; await sleep(2500); return sb.mock.requests().length === n })
  const run = async (sid: string, text: string) => { await sb.post('/dsh-master-debug/prompt', { sessionId: sid, text }); await quiet() }
  const ROLE = '# 你是执行会话（alpha.x）', RETIRED = '# dsh-master：这个会话原来的成员身份已结束'
  const check = (mark: string) => {
    const r = sb.mock.requests().find(q => q.messages.some(m => m.role === 'user' && m.text.includes(mark)))!
    expect(r, `找得到带 ${mark} 的请求`).toBeTruthy()
    const lastAt = (needle: string) => r.messages.map((m, i) => (m.text.includes(needle) ? i : -1)).reduce((a, b) => Math.max(a, b), -1)
    expect(lastAt(RETIRED), `${mark}：要有「原身份已结束」`).toBeGreaterThanOrEqual(0)
    expect(lastAt(ROLE) < lastAt(RETIRED), `${mark}：旧守则（第 ${lastAt(ROLE)} 条）后面要跟着「已结束」（第 ${lastAt(RETIRED)} 条）`).toBe(true)
    expect(r.tools.filter(t => t?.startsWith('master_')), `${mark}：不该还有 master_* 工具`).toEqual([])
  }

  await sb.post('/dsh-master-debug/create', { id: 'ui-m', cwd: alpha })
  await sb.post('/dsh-master-debug/select-preset', { sessionId: 'ui-m', preset: 'dsh-master-master' })
  await sb.waitFor('alpha 开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.some((p: any) => p.id === 'alpha'))
  await quiet()
  await run('ui-m', call('master_spawn', { name: 'x', title: '成员 X' }))
  await run('alpha.x', '先说一句 BEFORE-CLOSE')
  const before = sb.mock.requests().find(q => q.messages.some(m => m.role === 'user' && m.text.includes('BEFORE-CLOSE')))!
  expect(before.messages.some(m => m.text.includes(ROLE)), '关之前是成员守则').toBe(true)
  expect(before.tools).toContain('master_report')

  await run('ui-m', call('master_close', { name: 'x' }))
  await run('alpha.x', '关掉以后直接找它 AFTER-CLOSE')
  check('AFTER-CLOSE')

  await sb.restart(); await sleep(6000)
  await run('alpha.x', '重启以后再找它 AFTER-RESTART')
  check('AFTER-RESTART')
}, 300_000)
