// 三处按运行记录改出来的行为，各有测试钉住：
// ① 回报里的旧闸门不能把任务的当前闸门拉回去（实测 35 次）。
// ② 巡检要报「就绪等验收太久没人管」（T013 报了 39 次就绪、0 次验收，巡检全程没吭声）。
// ③ 守卫的「路径段名」规则只认父目录名 + 目标名，别处同名的目录不误拦
//    （node_modules\dsh-master、/api/dsh-master、packages\dsh-master），拼路径的写法照旧拦。
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, beforeEach } from 'vitest'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { Store } from '../src/store.ts'
import { MemoryLayer } from 'dsh-master-devlog'
import { guardDecision } from '../src/guard.ts'
import { Patrol } from '../src/patrol.ts'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

/** 带记忆层的单元：写任务书需要它。 */
function setupMem(tag: string) {
  const dir = tmpdir(tag)
  const store = new Store(path.join(dir, 'master.db')); const clock = fakeClock()
  const mem = new MemoryLayer({ dbFile: path.join(dir, 'memory.db'), docsRoot: path.join(dir, 'docs'), clock })
  const dport = new FakeDeliveryPort()
  const core = new Core(store, new Delivery(store, dport, clock), new FakeSessionPort(), clock, { idleGraceMs: 2000, mem, timer: () => () => {} })
  const tool = (caller: string, name: string) => {
    const t = core.toolsFor(caller).find(x => x.name === name)
    if (!t) throw new Error(`${caller} 没有 ${name}`)
    return (a: unknown) => t.run(a, caller)
  }
  return { store, mem, dport, core, clock, tool }
}

const SPEC = (task: string, gates: Array<{ id: string; title: string }>) => ({
  task, title: '大活', expected: '1 小时', output: '/tmp/out', resume: 'r', 目标: 'x', 要读的: 'x', 交付物: 'x', 验收标准: 'x', 红线: 'x', gates,
})

describe('① 回报的旧闸门不把任务拉回去', () => {
  let s: ReturnType<typeof setupMem>
  beforeEach(async () => {
    s = setupMem('fixgate')
    await s.core.ensureMaster(tmpdir('mcwd'))
    await s.tool(MASTER_ID, 'task_spec_write')(SPEC('T001', [{ id: 'G1', title: '第一步' }, { id: 'G2', title: '第二步' }]))
    await s.tool(MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A' })
    await s.tool(MASTER_ID, 'master_dispatch')({ task: 'T001', kind: 'heavy', title: '大活', to: 'exec-a', gate: 'G2', text: '做', expected: '1 小时', output: '/tmp/out', resume: 'r' })
  })

  it('报旧闸门 G1 时当前闸门 G2 不动', async () => {
    expect(s.store.getTask('T001')!.gate).toBe('G2')
    await s.tool('exec-a', 'master_report')({ task: 'T001', state: '就绪', gate: 'G1', action: '补做 G1', body: 'G1 补完了' })
    expect(s.store.getTask('T001')!.gate).toBe('G2')
  })

  it('报的就是当前闸门 ⇒ 照记', async () => {
    await s.tool('exec-a', 'master_report')({ task: 'T001', state: '就绪', gate: 'G2', action: 'G2 做完了', body: 'ok' })
    expect(s.store.getTask('T001')!.gate).toBe('G2')
  })

  it('回报里的闸门照样进事件（看板能看到成员报了哪个闸门）', async () => {
    await s.tool('exec-a', 'master_report')({ task: 'T001', state: '就绪', gate: 'G1', action: '补做 G1', body: 'x' })
    const ev = s.store.events({ task: 'T001', type: 'task/report' }).at(-1)!
    expect((JSON.parse(ev.data) as { gate: string }).gate).toBe('G1')
  })
})

describe('② 巡检报「就绪等验收太久」', () => {
  it('任务在待验收、报完就停、超过阈值没验收 ⇒ 报出来', async () => {
    const s = setupMem('fixpatrol1')
    await s.core.ensureMaster(tmpdir('mcwd'))
    await s.tool(MASTER_ID, 'task_spec_write')(SPEC('T002', [{ id: 'G1', title: '第一步' }]))
    await s.tool(MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A' })
    await s.tool(MASTER_ID, 'master_dispatch')({ task: 'T002', kind: 'heavy', title: '大活', to: 'exec-a', gate: 'G1', text: '做', expected: '1 小时', output: '/tmp/out', resume: 'r' })
    await s.tool('exec-a', 'master_report')({ task: 'T002', state: '就绪', gate: 'G1', action: '做完了', body: '产物在 /tmp/out' })
    expect(s.store.getTask('T002')!.state).toBe('待验收')

    const patrol = new Patrol(s.store, s.core, undefined, s.clock, { stallMs: 2 * 3600_000, longRunMs: 3600_000, reviewStallMs: 45 * 60_000 })
    expect(patrol.findings().some(f => f.key.startsWith('await-review:T002'))).toBe(false) // 刚报，还没超时
    s.clock.advance(46 * 60_000)
    const hit = patrol.findings().find(f => f.key.startsWith('await-review:T002'))
    expect(hit).toBeDefined()
    expect(hit!.text).toContain('T002')
    expect(hit!.text).toContain('验收')
  })

  it('验收过了 ⇒ 不报', async () => {
    const s = setupMem('fixpatrol2')
    await s.core.ensureMaster(tmpdir('mcwd'))
    await s.tool(MASTER_ID, 'task_spec_write')(SPEC('T003', [{ id: 'G1', title: '第一步' }]))
    await s.tool(MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A' })
    await s.tool(MASTER_ID, 'master_dispatch')({ task: 'T003', kind: 'heavy', title: '大活', to: 'exec-a', gate: 'G1', text: '做', expected: '1 小时', output: '/tmp/out', resume: 'r' })
    await s.tool('exec-a', 'master_report')({ task: 'T003', state: '就绪', gate: 'G1', action: '做完了', body: '产物' })
    await s.tool(MASTER_ID, 'master_review')({ task: 'T003', verdict: '通过', gate: 'G1', notes: '好' })
    const patrol = new Patrol(s.store, s.core, undefined, s.clock, { stallMs: 2 * 3600_000, longRunMs: 3600_000, reviewStallMs: 45 * 60_000 })
    s.clock.advance(46 * 60_000)
    expect(patrol.findings().some(f => f.key.startsWith('await-review:T003'))).toBe(false)
  })

  // G20（审查建议）：总管已经 master_ask_user 在等用户拍板 ⇒ 不是忘了验收，不报（不白叫醒总管）；答完再报
  it('任务挂着没答的「等你定」⇒ 不报；答了之后照报', async () => {
    const s = setupMem('fixpatrol3')
    await s.core.ensureMaster(tmpdir('mcwd'))
    await s.tool(MASTER_ID, 'task_spec_write')(SPEC('T004', [{ id: 'G1', title: '第一步' }]))
    await s.tool(MASTER_ID, 'master_spawn')({ name: 'a', cwd: tmpdir('a'), title: 'A' })
    await s.tool(MASTER_ID, 'master_dispatch')({ task: 'T004', kind: 'heavy', title: '大活', to: 'exec-a', gate: 'G1', text: '做', expected: '1 小时', output: '/tmp/out', resume: 'r' })
    await s.tool('exec-a', 'master_report')({ task: 'T004', state: '就绪', gate: 'G1', action: '做完了', body: '产物' })
    await s.tool(MASTER_ID, 'master_ask_user')({ task: 'T004', question: '产物这样可以吗？', options: ['可以', '再改'] })
    const patrol = new Patrol(s.store, s.core, undefined, s.clock, { stallMs: 2 * 3600_000, longRunMs: 3600_000, reviewStallMs: 45 * 60_000 })
    s.clock.advance(46 * 60_000)
    expect(patrol.findings().some(f => f.key.startsWith('await-review:T004'))).toBe(false)
    const ask = s.store.openAsks().find(q => q.task === 'T004')!
    s.store.closeAsk(ask.id, { answer: '可以', by: 'user', at: '2026-12-03T18:00:00+08:00' })
    expect(patrol.findings().some(f => f.key.startsWith('await-review:T004'))).toBe(true)
  })
})

describe('③ 守卫的路径段名规则不误拦同名目录', () => {
  // 用 path.win32 跑，所以在 Mac / Linux 上也按 Windows 路径的规则测（同 g16-windows.test.ts）。
  const W = path.win32
  const HOME = 'C:\\Users\\Administrator'
  const stateDir = `${HOME}\\.dsh\\dsh-master`
  const proj = 'E:\\work\\混凝土梁板识别_Tekla'
  const projState = `${proj}\\.dsh-master`
  const cfg = {
    protectedPaths: [stateDir, projState],
    allowPaths: [`${projState}\\out`],
    secretPaths: [], credentialPaths: [],
    env: { HOME, USERPROFILE: HOME },
    pathImpl: W,
  }
  const decide = (command: string) => guardDecision({ name: 'pwsh', args: { command }, role: 'exec', cwd: proj }, cfg)

  it('插件安装目录 node_modules\\dsh-master ⇒ 放行', () => {
    expect(decide(`Get-ChildItem '${HOME}\\.dsh\\profiles\\desktop\\node_modules\\dsh-master' -Recurse -File | Select-Object Name`)).toBeUndefined()
  })

  it('HTTP 路由 /api/dsh-master/sessions ⇒ 放行', () => {
    expect(decide(`Invoke-WebRequest -Uri 'http://127.0.0.1:64832/api/dsh-master/sessions' -UseBasicParsing`)).toBeUndefined()
  })

  it('源码树 packages\\dsh-master ⇒ 放行', () => {
    expect(decide(`Get-Content '${HOME}\\Documents\\x\\dsh-master-plugin\\packages\\dsh-master\\src\\core.ts'`)).toBeUndefined()
  })

  // G20（审查清单 6 ②）：上面几条在没改的 0.2.4 上也全过；真正改了的是「命令里有没展开的变量时，接口地址里的同名段」。
  // 这条在 0.2.4 上是拦的（误拦），改动撤掉就红。
  it('带变量的接口地址（$port）里的 /api/dsh-master ⇒ 放行（0.2.4 误拦）', () => {
    expect(decide(`$port=3090; Invoke-RestMethod "http://127.0.0.1:$port/api/dsh-master/sessions"`)).toBeUndefined()
    expect(decide(`$base="http://127.0.0.1:3090"; Invoke-WebRequest "$base/api/dsh-master/state" -UseBasicParsing`)).toBeUndefined()
  })
  it('带变量时照样拦的：变量拼状态目录、接口地址后面跟着真写状态目录', () => {
    expect(decide(`$d='${HOME}\\.dsh'; Set-Content "$d\\dsh-master\\x.txt" hi`)).toMatch(/状态目录/)
    expect(decide(`$port=3090; Invoke-RestMethod "http://127.0.0.1:$port/api/dsh-master/sessions" | Out-File '${stateDir}\\x.json'`)).toMatch(/状态目录/)
  })

  it('真写状态目录 ⇒ 照旧拦', () => {
    expect(decide(`Set-Content -Path '${stateDir}\\x.txt' -Value 'hi'`)).toMatch(/状态目录/)
    expect(decide(`Set-Content -Path '${projState}\\docs\\tasks\\T016.md' -Value 'x'`)).toMatch(/状态目录/)
  })

  it('拼出来的路径（$PWD.Path + 段名）⇒ 照旧拦', () => {
    expect(decide(`Set-Content ($PWD.Path + '\\.dsh-master\\a') x`)).toMatch(/状态目录/)
    expect(decide(`Set-Content ((Get-Location).Path + '\\.dsh-master\\a') x`)).toMatch(/状态目录/)
  })

  it('没展开的变量拼状态目录 ⇒ 照旧拦', () => {
    expect(decide(`$p='${HOME}\\.dsh'; New-Item -ItemType Directory -Force -Path "$p\\dsh-master\\z"`)).toMatch(/状态目录/)
  })

  // 真在 Linux / macOS 上跑的时候，状态目录是 posix 路径；那台机器上的行为也得对。
  it('posix 路径的主机：真写照旧拦、同名目录照旧放行', () => {
    const P = path.posix
    const phome = '/home/u'
    const pstate = `${phome}/.dsh/dsh-master`
    const pproj = '/work/proj'
    const pprojState = `${pproj}/.dsh-master`
    const pcfg = {
      protectedPaths: [pstate, pprojState],
      allowPaths: [`${pprojState}/out`],
      secretPaths: [], credentialPaths: [],
      env: { HOME: phome },
      pathImpl: P,
    }
    const pdecide = (command: string, tool = 'pwsh') =>
      guardDecision({ name: tool, args: { command }, role: 'exec', cwd: pproj }, pcfg)
    // 真写 ⇒ 拦（pwsh 和 bash 都要）
    expect(pdecide(`Set-Content -Path '${pstate}/x.txt' -Value 'hi'`)).toMatch(/状态目录/)
    expect(pdecide(`Set-Content -Path '${pprojState}/docs/tasks/T016.md' -Value 'x'`)).toMatch(/状态目录/)
    expect(pdecide(`echo hi > '${pstate}/x.txt'`, 'bash')).toMatch(/状态目录/)
    expect(pdecide(`echo hi > '${pprojState}/docs/tasks/T016.md'`, 'bash')).toMatch(/状态目录/)
    // 产物目录是放行的 ⇒ 不拦
    expect(pdecide(`Get-Content '${pprojState}/out/T012/g3/x.png'`)).toBeUndefined()
    expect(pdecide(`Remove-Item '${pprojState}/out/T012/g3/x.png' -Force`)).toBeUndefined()
    // 同名的别处 ⇒ 不拦
    expect(pdecide(`Get-Content '${phome}/.dsh/profiles/desktop/node_modules/dsh-master/lib/index.js'`)).toBeUndefined()
    expect(pdecide(`curl -s 'http://127.0.0.1:64832/api/dsh-master/sessions'`)).toBeUndefined()
    expect(pdecide(`cat '${phome}/.dsh/profiles/desktop/node_modules/dsh-master/lib/index.js'`, 'bash')).toBeUndefined()
  })
})
