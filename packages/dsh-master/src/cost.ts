/**
 * G23（0.2.7，issue #4）：成本看得见。宿主只记 token（assistant/message 的 usage），不带价格；价格由用户在插件配置里给。
 * 本文件只做纯计算（不读文件、不引 node 模块），插件、工具、看板共用。
 *
 * usage 字段（DSH 0.2.1 / 0.2.2 一样，dsh-llm-* 适配器统一换成这几个名字）：
 *   inputTokens = 没命中缓存的输入；cacheReadTokens = 缓存读取；cacheWriteTokens = 缓存写入（有的提供方才有）；outputTokens = 输出。
 * 花费 = Σ 各项 token × 对应单价 / 1,000,000。单价单位：每百万 token，币种由配置的 currency 说（默认 ¥）。
 */

/** 每百万 token 的单价。cacheRead / cacheWrite 不写时：缓存读按 input 价算（宁可算贵）、缓存写按 input 价算。 */
export interface Price { input: number; output: number; cacheRead?: number; cacheWrite?: number }
export interface PricingConfig { currency?: string; models?: Record<string, Price> }

/** 一个会话里某个模型累计的用量。 */
export interface Usage { calls: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number }
export const emptyUsage = (): Usage => ({ calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 })

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** 把一条 assistant/message 的 usage 加进累计（字段缺的按 0）。 */
export function addUsage(to: Usage, raw: unknown): void {
  const u = (raw ?? {}) as Record<string, unknown>
  to.calls += 1
  to.inputTokens += num(u.inputTokens)
  to.cacheReadTokens += num(u.cacheReadTokens)
  to.cacheWriteTokens += num(u.cacheWriteTokens)
  to.outputTokens += num(u.outputTokens)
}

/** 配置里的单价能不能用（四个数都得是非负有限数；input、output 必填）。 */
export function validPrice(p: unknown): Price | undefined {
  if (!p || typeof p !== 'object') return undefined
  const o = p as Record<string, unknown>
  const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0
  if (!ok(o.input) || !ok(o.output)) return undefined
  if (o.cacheRead !== undefined && !ok(o.cacheRead)) return undefined
  if (o.cacheWrite !== undefined && !ok(o.cacheWrite)) return undefined
  return { input: o.input as number, output: o.output as number, ...(o.cacheRead !== undefined ? { cacheRead: o.cacheRead as number } : {}), ...(o.cacheWrite !== undefined ? { cacheWrite: o.cacheWrite as number } : {}) }
}

/** 按单价折算花费（保留到分以下 4 位，显示时再取整）。 */
export function costOf(u: Usage, p: Price): number {
  const v = (u.inputTokens * p.input + u.cacheReadTokens * (p.cacheRead ?? p.input) + u.cacheWriteTokens * (p.cacheWrite ?? p.input) + u.outputTokens * p.output) / 1e6
  return Math.round(v * 1e4) / 1e4
}

/**
 * 一次「典型调用」的估算，给总管比较模型贵贱用（不是预测）：2 万没命中缓存的输入 + 13 万缓存读取 + 2 千输出。
 * 取自 issue #4 的实测均值（成员每次调用要重发整段上下文，平均 13–19 万 token，绝大部分命中缓存）。
 */
export const TYPICAL_CALL: Usage = { calls: 1, inputTokens: 20_000, cacheReadTokens: 130_000, cacheWriteTokens: 0, outputTokens: 2_000 }
export const perCallEstimate = (p: Price) => costOf(TYPICAL_CALL, p)

/** 显示用：金额保留 2 位（小于 0.01 的写 <0.01）。 */
export function money(v: number, currency = '¥'): string {
  if (v > 0 && v < 0.01) return `<${currency}0.01`
  return `${currency}${v.toFixed(2)}`
}

/** 显示用：token 数写成「12.3 万」/「1,234」。 */
export function tokens(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(n >= 1_000_000 ? 0 : 1)} 万` : n.toLocaleString('en-US')
}

/** 一个会话（或整个项目）的用量汇总。cost 只算配了单价的模型；unpriced 列出有用量但没单价的模型（它们只计 token）。 */
export interface UsageSummary extends Usage {
  cost?: number
  unpriced?: string[]
  byModel: Array<Usage & { model: string; cost?: number }>
}

/** 按模型累计 ⇒ 汇总（模型 key 是 provider/model；读不出模型的记作「?」）。只放有值的字段（工具输出不许有 undefined）。 */
export function summarizeUsage(byModel: Map<string, Usage> | Array<[string, Usage]>, priceOf: (model: string) => Price | undefined): UsageSummary {
  const total = emptyUsage(); let cost = 0; let priced = false; const unpriced: string[] = []
  const rows: UsageSummary['byModel'] = []
  for (const [model, u] of byModel) {
    if (!u.calls) continue
    total.calls += u.calls; total.inputTokens += u.inputTokens; total.cacheReadTokens += u.cacheReadTokens
    total.cacheWriteTokens += u.cacheWriteTokens; total.outputTokens += u.outputTokens
    const p = model === '?' ? undefined : priceOf(model)
    if (p) { const c = costOf(u, p); cost += c; priced = true; rows.push({ model, ...u, cost: c }) }
    else { unpriced.push(model); rows.push({ model, ...u }) }
  }
  return { ...total, ...(priced ? { cost: Math.round(cost * 1e4) / 1e4 } : {}), ...(unpriced.length ? { unpriced } : {}), byModel: rows }
}

/** 把几个会话的按模型累计合成一份（项目合计；再交给 summarizeUsage 用同一份价目算钱）。 */
export function mergeUsage(list: Array<Map<string, Usage>>): Map<string, Usage> {
  const m = new Map<string, Usage>()
  for (const by of list) for (const [k, u] of by) {
    const cur = m.get(k) ?? emptyUsage()
    cur.calls += u.calls; cur.inputTokens += u.inputTokens; cur.cacheReadTokens += u.cacheReadTokens; cur.cacheWriteTokens += u.cacheWriteTokens; cur.outputTokens += u.outputTokens
    m.set(k, cur)
  }
  return m
}

/**
 * 一段用量的文字（看板卡片 / 项目合计用）。三种口径（总管 G23 抽查 ②：混用时别让部分金额看着像总花费）：
 * 全配了价：「… · 约 ¥X」；全没配：「… · 没配单价，只计 token（模型）」；
 * 部分配了：「… · 已配价部分约 ¥X，另有 N 次调用没配单价（模型），只计 token」。
 */
export function usageText(u: UsageSummary, currency = '¥'): string {
  const parts = [`${u.calls} 次调用`, `输入 ${tokens(u.inputTokens)}`, `缓存读 ${tokens(u.cacheReadTokens)}`]
  if (u.cacheWriteTokens) parts.push(`缓存写 ${tokens(u.cacheWriteTokens)}`)
  parts.push(`输出 ${tokens(u.outputTokens)}`)
  const un = u.unpriced ?? []
  const unCalls = u.byModel.filter(r => r.cost === undefined).reduce((a, r) => a + r.calls, 0)
  if (u.cost !== undefined && !un.length) parts.push(`约 ${money(u.cost, currency)}`)
  else if (u.cost !== undefined) parts.push(`已配价部分约 ${money(u.cost, currency)}，另有 ${unCalls} 次调用没配单价（${un.join('、')}），只计 token`)
  else parts.push(`没配单价，只计 token（${un.join('、')}）`)
  return parts.join(' · ')
}
