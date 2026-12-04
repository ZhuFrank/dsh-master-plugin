import { describe, it, expect, beforeEach } from 'vitest'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

/**
 * 三件事，各自独立可回退：
 * - 审批是独立维度：沙箱范围（permissionPresets）和审批行为（approval）分开配，成员的 approval 跟预设一起落到会话上。
 * - 交接合约：reuse: true 必须带 handoff（files / reached / output / next），缺一个就拒派。
 * - 认领 CAS：派活带 claims_version，期间别人改过认领就拒绝，让你先重读再派。
 */
function setup(opts: { preset?: string; approval?: 'ask' | 'never' } = {}) {
  const root = tmpdir('hcroot')
  const store = tmpStore('handoff'); const dport = new FakeDeliveryPort(); const sport = new FakeSessionPort(); const clock = fakeClock()
  const core = new Core(store, new Delivery(store, dport, clock), sport, clock, {
    idleGraceMs: 2000, memberPreset: opts.preset ?? 'workspace-write', memberApproval: opts.approval,
    projectRoot: root, memberPrefix: 'exec-', timer: () => () => {},
  })
  return { store, dport, sport, clock, core, root }
}
const tool = (core: Core, caller: string, name: string) => {
  const t = core.toolsFor(caller).find(x => x.name === name)
  if (!t) throw new Error(`${caller} 没有工具 ${name}`)
  return (args: unknown) => t.run(args, caller)
}
const heavy = (to: string, task = 'T001', extra: Record<string, unknown> = {}) => ({
  task, kind: 'heavy', title: '做点东西', to, gate: 'G1', text: '按任务书做',
  expected: '1 小时', output: 'C:/tmp/out', resume: '从上次的文件接着做', ...extra,
})
const fullHandoff = { files: 'src/a.ts', reached: 'G1 做完', output: 'C:/tmp/out', next: '接着做 G2' }

describe('权限双维度 · 审批跟预设一起落', () => {
  it('成员建会话时带上 approval', async () => {
    const s = setup({ preset: 'workspace-write', approval: 'never' })
    await s.core.ensureMaster(tmpdir('hc-m'))
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', title: 'A' })
    expect(s.sport.presetOf.get('exec-a')).toBe('workspace-write')
    expect(s.sport.approvalOf.get('exec-a')).toBe('never')
  })

  it('没配 approval 就不动宿主的审批策略（传 undefined）', async () => {
    const s = setup({ preset: 'danger-full-access' })
    await s.core.ensureMaster(tmpdir('hc-m2'))
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', title: 'A' })
    expect(s.sport.approvalOf.get('exec-a')).toBeUndefined()
  })
})

describe('交接合约 · reuse 必须写全', () => {
  let s: ReturnType<typeof setup>
  beforeEach(async () => {
    s = setup()
    await s.core.ensureMaster(tmpdir('hc-m3'))
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', title: 'A' })
  })

  it('reuse: true 不带 handoff ⇒ 拒派', async () => {
    await expect(tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T002', { reuse: true })))
      .rejects.toThrow(/handoff/)
  })

  it('handoff 缺字段 ⇒ 拒派，并点名缺哪个', async () => {
    await expect(tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T003', { reuse: true, handoff: { files: 'src/a.ts' } })))
      .rejects.toThrow(/handoff\.reached/)
  })

  it('handoff 齐了才派，正文里带交接', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T004', { reuse: true, handoff: fullHandoff }))
    await new Promise(r => setTimeout(r, 30)) // 投递是队列 + setImmediate
    const sent = s.dport.calls.at(-1)!
    expect(sent.text).toContain('交接')
    expect(sent.text).toContain('src/a.ts')
    expect(sent.text).toContain('接着做 G2')
  })

  it('不带 reuse 就不要求 handoff（新开一个会话本来就没有交接）', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')(heavy('a', 'T005'))
    await new Promise(r => setTimeout(r, 30))
    expect(s.dport.calls.at(-1)!.text).not.toContain('交接')
  })
})

describe('认领 CAS · 版本号变了就重读', () => {
  let s: ReturnType<typeof setup>
  beforeEach(async () => {
    s = setup()
    await s.core.ensureMaster(tmpdir('hc-m4'))
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'a', title: 'A' })
    await tool(s.core, MASTER_ID, 'master_spawn')({ name: 'b', title: 'B' })
  })

  it('第一次派活后版本号变 1，master_sessions 也能看到', async () => {
    const r = await tool(s.core, MASTER_ID, 'master_dispatch')({ task: 'L1201-1', kind: 'light', title: 'a', to: 'a', text: 't', claims: ['src/a/'] }) as { claimsVersion: number }
    expect(r.claimsVersion).toBe(1)
    const list = await tool(s.core, MASTER_ID, 'master_sessions')({}) as { claimVersion: number }
    expect(list.claimVersion).toBe(1)
  })

  it('带过期版本号派活 ⇒ 拒，提示重读', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')({ task: 'L1201-2', kind: 'light', title: 'a', to: 'a', text: 't', claims: ['src/a/'] })
    await expect(tool(s.core, MASTER_ID, 'master_dispatch')({ task: 'L1201-3', kind: 'light', title: 'b', to: 'b', text: 't', claims: ['src/b/'], claims_version: 0 }))
      .rejects.toThrow(/认领版本变了/)
  })

  it('版本号对得上照常派，版本再 +1', async () => {
    await tool(s.core, MASTER_ID, 'master_dispatch')({ task: 'L1201-4', kind: 'light', title: 'a', to: 'a', text: 't', claims: ['src/a/'] })
    const r = await tool(s.core, MASTER_ID, 'master_dispatch')({ task: 'L1201-5', kind: 'light', title: 'b', to: 'b', text: 't', claims: ['src/b/'], claims_version: 1 }) as { claimsVersion: number }
    expect(r.claimsVersion).toBe(2)
  })
})
