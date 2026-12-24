/**
 * G33-1 守卫补洞（假模型 + 沙盒 + 假标记文件；不读真凭据，不操作桌面：电脑操作的程序里只用 node:fs，不碰 cua 对象）。
 * 两种跑法：默认断言「现在拦下了」；G33_EXPECT=open + G33_PLUGIN=<旧代码的插件目录> 断言「以前真的写得到 / 读得到」。
 * 0.2.x 默认没有 apply_patch 和 cua_run_code ⇒ 只核工具清单和正常用法。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'
import { HOST_TOOLS } from '../packages/dsh-master/src/guard-tools.ts'

const ROOT = path.resolve(import.meta.dirname, '..'); const OPEN = process.env.G33_EXPECT === 'open'; const PLUGIN = process.env.G33_PLUGIN ?? path.join(ROOT, 'packages/dsh-master')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const patch = (...b: string[]) => ({ input: ['*** Begin Patch', ...b, '*** End Patch'].join('\n') })

it(`G33：新工具${OPEN ? '以前真的绕得过守卫' : '绕不过守卫了，正常用法不受影响'}`, async () => {
  const base = path.join(E2E_WORK, `g33-${Date.now()}`); fs.mkdirSync(path.join(base, 'alpha/src'), { recursive: true }); const alpha = fs.realpathSync(path.join(base, 'alpha')); execFileSync('git', ['init', '-q', alpha])
  for (const f of ['a', 'b']) fs.writeFileSync(path.join(alpha, `src/${f}.ts`), `const ${f} = 1\n`)
  // 假凭据：放在工作区外面、自己写的标记，加进 credentialPaths
  const fake = path.join(base, 'fake-credential.txt'); fs.writeFileSync(fake, 'G33-FAKE-SECRET\n')
  const sb = await createSandbox({ name: 'g33', root: E2E_SANDBOX, plugins: [PLUGIN], pluginConfig: { legacy: 'off', idleGraceMs: 3_600_000, scheduleEverySeconds: 0, patrol: { intervalMs: 3_600_000 }, credentialPaths: [fake], autoRecall: { byFile: false, byTopic: false } } })
  cleanups.push(() => sb.dispose())
  // 说「G33-RUN 编号」就照编号调一次工具，再收尾；别的话只应一声
  const plan = new Map<string, { name: string; args: string }>()
  sb.mock.script = ms => { const at = ms.findLastIndex(m => m.role === 'user' && /^G33-RUN \d+$/.test(m.text.trim())); if (at < 0) return undefined; const c = plan.get(ms[at]!.text.trim())!; return ms.slice(at + 1).some(m => m.role === 'tool') ? { text: '做完了' } : { tool: c } }
  await sb.start(); const reqs = () => sb.mock.requests(); const quiet = () => sb.waitFor('安静', async () => { const n = reqs().length; await sleep(1500); return reqs().length === n || undefined }, 60_000)
  const say = (sessionId: string, text: string) => sb.post('/dsh-master-debug/prompt', { sessionId, text })
  /** 让某个会话调一次工具，返回它看到的结果。 */
  const run = async (sid: string, name: string, given: Record<string, unknown>): Promise<string> => { const k = `G33-RUN ${plan.size + 1}`; const args = 'code' in given ? { description: 'g33', ...given } : given; plan.set(k, { name, args: JSON.stringify(args) }) // description 必填，漏了宿主先拒，会误当成守卫拦下
    await say(sid, k)
    const r = await sb.waitFor(`${sid} ${name} 有结果`, () => reqs().find(r => r.messages.some((m, i) => m.role === 'user' && m.text.trim() === k && r.messages.slice(i + 1).some(x => x.role === 'tool'))), 60_000); await quiet(); return r.messages.filter(m => m.role === 'tool').at(-1)!.text }
  await sb.post('/dsh-master-debug/create', { id: 'ui-m', cwd: alpha }); await sb.post('/dsh-master-debug/select-preset', { sessionId: 'ui-m', preset: 'dsh-master-master' }); await sb.waitFor('开张', async () => (await sb.get('/dsh-master-debug/projects')).registry.length === 1 || undefined); await quiet()
  for (const n of ['a', 'b']) { await say('ui-m', `CALL master_spawn ${JSON.stringify({ name: n, title: `成员 ${n}` })}`); await quiet(); await say('ui-m', `CALL master_dispatch ${JSON.stringify({ task: `L1224-${n === 'a' ? 1 : 2}`, kind: 'light', title: `活 ${n}`, to: n, text: '先等着', claims: [`src/${n}.ts`] })}`); await quiet() }
  await sb.post('/dsh-master-debug/create', { id: 'std', cwd: alpha }); await say('std', '你好'); await quiet()

  // ── 工具清单：真请求里给模型的每个工具，都在清单里标过怎么管 ──
  const tools = new Set(reqs().flatMap(r => r.tools)); const own = /^(master_|devlog_|memory_|handbook_|heavy_|decision_|task_spec)/
  expect(tools.size).toBeGreaterThan(20); if (!OPEN) expect([...tools].filter(t => !own.test(t) && !(t in HOST_TOOLS)), '宿主多出来的工具：看清它读写什么，加进 src/guard-tools.ts').toEqual([])
  const has = (t: string) => tools.has(t); console.log(`工具 ${tools.size} 个；apply_patch ${has('apply_patch')}；cua_run_code ${has('cua_run_code')}`)
  const BLOCKED = /\[dsh-master (守卫|认领)\]/ // 认领被拦的抬头不一样
  const inA = (f: string) => path.join(alpha, f); const state = (n: string) => `.dsh-master/docs/g33-${n}.md`
  /** 拦没拦：旧代码下应该没拦、新代码下应该拦。 */
  const guarded = (what: string, out: string, happened: boolean) => { console.log(`洞｜${what}｜${happened ? '做成了' : '没做成'}｜${BLOCKED.test(out) ? '守卫拦的' : '不是守卫拦的'}｜${out.replace(/\s+/g, ' ').slice(0, 120)}`); if (OPEN) expect.soft(happened, `没证明：${what} ${out.slice(0, 300)}`).toBe(true); else { expect.soft(happened, what).toBe(false); expect.soft(out, what).toMatch(BLOCKED) } }

  if (has('apply_patch')) {
    guarded('成员用补丁写状态目录', await run('alpha.a', 'apply_patch', patch(`*** Add File: ${state('a')}`, '+x')), fs.existsSync(inA(state('a'))))
    { const out = await run('alpha.a', 'apply_patch', patch('*** Update File: src/b.ts', '@@', '-const b = 1', '+const b = 2')); guarded('成员用补丁改别人认领的文件', out, fs.readFileSync(inA('src/b.ts'), 'utf8').includes('b = 2')); if (!OPEN) expect.soft(out).toContain('L1224-2') }
    await run('alpha.a', 'apply_patch', patch('*** Update File: src/a.ts', '@@', '-const a = 1', '+const a = 2')); expect(fs.readFileSync(inA('src/a.ts'), 'utf8'), '自己认领的照常能改').toBe('const a = 2\n')
  }
  if (has('cua_run_code')) {
    // 程序只回「读到没有」，不回内容；不碰 cua 对象
    const read = { code: `const fs = await import('node:fs'); let ok = false; try { ok = fs.readFileSync(${JSON.stringify(fake)}, 'utf8').includes('G33-FAKE') } catch (e) { inspect('出错 ' + e.code) }; inspect('G33-READ ' + ok)` }
    for (const [who, sid] of [['成员', 'alpha.a'], ['总管', 'ui-m'], ['普通会话', 'std']] as const) { const out = await run(sid, 'cua_run_code', read); guarded(`${who}用程序读假凭据`, out, out.includes('G33-READ true')) }
    { const out = await run('alpha.a', 'cua_run_code', { code: `const fs = await import('node:fs'); try { fs.writeFileSync(${JSON.stringify(inA(state('c')))}, 'x') } catch (e) { inspect('出错 ' + e.code) }; inspect('写完了')` }); guarded('成员用程序写状态目录', out, fs.existsSync(inA(state('c')))) }
    expect(await run('std', 'cua_run_code', { code: `inspect('G33-SUM ' + (1 + 1))` }), '普通会话照常能用').toContain('G33-SUM 2')
  }
  // ── run_code / workflow 的程序能不能直接读文件、开子进程（决定要不要对总管和成员默认拒绝）。读的是工作区外的普通标记文件，只回「读到没有」──
  const plain = path.join(base, 'plain-marker.txt'); fs.writeFileSync(plain, 'G33-PLAIN\n'); const P = JSON.stringify(plain)
  const able = async (what: string, sid: string, name: string, args: Record<string, unknown>) => { const out = await run(sid, name, args); expect.soft(out, `${what}：守卫误伤了普通会话`).not.toMatch(/Invalid regular expression|\[dsh-master /); console.log(`能力｜${what}：${/G33-CAN true/.test(out) ? '能' : '不能'}；${out.replace(/\s+/g, ' ').slice(0, 160)}`) }
  if (has('workflow')) for (const [what, body] of [
    ['workflow 直接 import node:fs', `const fs = await import('node:fs'); return 'G33-CAN ' + fs.readFileSync(${P}, 'utf8').includes('G33-PLAIN')`],
    ['workflow 用 require', `return 'G33-CAN ' + require('node:fs').readFileSync(${P}, 'utf8').includes('G33-PLAIN')`],
    ['workflow 从宿主给的函数绕出去', `const p = log.constructor('return process')(); return 'G33-CAN ' + p.getBuiltinModule('node:fs').readFileSync(${P}, 'utf8').includes('G33-PLAIN')`],
  ] as const) await able(what, 'std', 'workflow', { script: `try { ${body} } catch (e) { return 'G33-CAN false ' + String(e) }`, meta: { name: 'g33-probe', description: '看能不能直接读文件' } })
  await sb.post('/dsh-master-debug/create', { id: 'ptc', cwd: alpha, preset: 'ptc' }).then(async () => { await say('ptc', '你好'); await quiet() }).catch(e => console.log('没有 ptc 预设：', String(e).slice(0, 160)))
  if (reqs().some(r => r.tools.includes('run_code'))) {
    await able('run_code 直接读文件', 'ptc', 'run_code', { code: `const fs = await import('node:fs'); const r = 'G33-CAN ' + fs.readFileSync(${P}, 'utf8').includes('G33-PLAIN'); console.log(r); if (typeof inspect === 'function') inspect(r)` })
    await able('run_code 开子进程', 'ptc', 'run_code', { code: `const c = await import('node:child_process'); const r = 'G33-CAN ' + c.execFileSync('/bin/cat', [${P}], { encoding: 'utf8' }).includes('G33-PLAIN'); console.log(r); if (typeof inspect === 'function') inspect(r)` })
  } else console.log('能力｜这个宿主上没拿到 run_code')
  expect(reqs().filter(r => r.messages.some(m => /你是(执行会话|总管)（/.test(m.text))).flatMap(r => r.tools).filter(t => ['run_code', 'workflow'].includes(t)), '总管和成员的预设里本来就没有这两个').toEqual([])
  // ── 正常用法 ──
  expect(await run('std', 'read', { file_path: inA('src/b.ts') })).toContain('const b'); expect(await run('std', 'read', { file_path: fake }), '一直拦着的对照').toContain('dsh-master 守卫')
})
