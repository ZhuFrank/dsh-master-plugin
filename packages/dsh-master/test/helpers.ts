import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import type { DeliverInput, DeliveryPort } from '../src/delivery.ts'
import type { SessionPort, LiveStatus, AllowedRoute, ModelChoice, AllowedModels, CatalogModel } from '../src/core.ts'

export function tmpdir(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dshm-${name}-`))
}
export function tmpStore(name = 'store'): Store {
  return new Store(path.join(tmpdir(name), 'master.db'))
}
/** 可控时钟：2026-11-03 07:00 BJT 起。 */
export function fakeClock(start = Date.UTC(2026, 10, 2, 23, 0, 0)) {
  let now = start
  const clock = () => now
  return Object.assign(clock, { advance(ms: number) { now += ms }, set(ms: number) { now = ms } })
}
export class FakeDeliveryPort implements DeliveryPort {
  calls: DeliverInput[] = []
  /** 目标会话里已有的消息 ID（模拟 DSH 持久历史）。 */
  history = new Map<string, string[]>()
  failNext = 0
  async deliver(input: DeliverInput): Promise<'delivered' | 'already'> {
    this.calls.push(input)
    if (this.failNext > 0) { this.failNext--; throw new Error('boom') }
    const h = this.history.get(input.to) ?? []
    if (h.includes(input.messageId)) return 'already'
    h.push(input.messageId); this.history.set(input.to, h)
    return 'delivered'
  }
  received(to: string): string[] { return this.history.get(to) ?? [] }
}
export class FakeSessionPort implements SessionPort {
  ensured: string[] = []
  live = new Map<string, LiveStatus>()
  lastText = new Map<string, string>()
  /** 授权清单（插件配置或宿主「子智能体 → 模型选择」）。 */
  models: ModelChoice[] = []
  modelSource: AllowedModels['source'] = 'host'
  /** 宿主目录里现在能用的模型；catalogError 设了就让读目录抛错。 */
  catalog: CatalogModel[] = [{ provider: 'mock', model: 'mock-1' }, { provider: 'mock', model: 'mock-2' }, { provider: 'other', model: 'mock-2' }]
  catalogError: string | undefined
  /** false = 模拟 DSH 0.2.1（没有 agent.model）。 */
  supported = true
  /** ensureSession 收到的 model（每个会话一次）。 */
  chosen = new Map<string, AllowedRoute | undefined>()
  /** 会话「实际」模型（宿主 agent.model.current()）。 */
  current = new Map<string, AllowedRoute>()
  /** 调用顺序（核「先设预设再选模型」之类）。 */
  calls: string[] = []
  /** ensureSession 收到的权限预设 / 审批行为；applyPreset 的调用记录。 */
  presetOf = new Map<string, string | undefined>()
  approvalOf = new Map<string, string | undefined>()
  applied: Array<{ id: string; preset: string; approval?: string | undefined }> = []
  async ensureSession(input: { id: string; preset?: string | undefined; approval?: string | undefined; model?: AllowedRoute | undefined }): Promise<void> {
    this.ensured.push(input.id)
    this.chosen.set(input.id, input.model)
    this.presetOf.set(input.id, input.preset)
    this.approvalOf.set(input.id, input.approval)
    this.calls.push(`ensure:${input.id}`)
    if (input.model) { if (!this.supported) throw new Error('agent.model 不存在'); this.current.set(input.id, input.model) }
    if (!this.live.has(input.id)) this.live.set(input.id, 'idle')
  }
  async applyPreset(id: string, preset: string, approval?: string | undefined): Promise<void> {
    this.applied.push({ id, preset, approval })
    this.calls.push(`preset:${id}:${preset}/${approval ?? '-'}`)
  }
  async allowedModels(): Promise<AllowedModels> { return { source: this.models.length ? this.modelSource : 'none', models: this.models } }
  async modelSupported(_probe: string): Promise<boolean> { return this.supported }
  async catalogModels(): Promise<CatalogModel[]> { if (this.catalogError) throw new Error(this.catalogError); return this.catalog }
  async selectModel(id: string, route: AllowedRoute): Promise<{ from?: AllowedRoute }> {
    if (!this.supported) throw new Error('agent.model 不存在')
    const from = this.current.get(id); this.current.set(id, route); this.calls.push(`select:${id}:${route.provider}/${route.model}`)
    return from ? { from } : {}
  }
  currentModel(id: string): AllowedRoute | undefined { return this.live.has(id) ? this.current.get(id) : undefined }
  status(id: string): LiveStatus { return this.live.get(id) ?? 'cold' }
  async lastAssistantText(id: string) { return this.lastText.get(id) }
}
