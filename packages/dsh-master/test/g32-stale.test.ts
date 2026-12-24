/** G32-1 ③ 一次建议把太多记忆标过时（多半是模型看走眼，或被记忆里混的话带偏）⇒ 默认都不勾，写一句提醒。 */
import { describe, it, expect } from 'vitest'
import { dreamManyStale, dreamPicked } from '../src/client/index.ts'

const report = (shown: number, stale: number, other = 0) => ({ shown: { memories: Array.from({ length: shown }, (_, i) => `m${i}`) }, list: [...Array.from({ length: stale }, () => ({ kind: 'stale' })), ...Array.from({ length: other }, () => ({ kind: 'shorten' }))] })
const picks = (r: any, flip: Record<number, boolean> = {}) => r.list.map((_: any, i: number) => i).filter((i: number) => dreamPicked(r, flip, i))

describe('G32-1 标过时太多条', () => {
  it('超过看过的一半才算多；正好一半、只有别的建议都不算', () => {
    expect(dreamManyStale(report(8, 5))).toBe('这次建议把 5 条标成过时，超过看过的一半（一共看了 8 条）。先逐条看过再勾，这几条默认没勾。')
    for (const r of [report(8, 4), report(8, 1, 3), report(8, 0, 8), report(3, 0)]) expect(dreamManyStale(r)).toBe('')
  })
  it('多的时候：标过时的默认都不勾，合并和缩短照旧勾着；自己点了就算', () => {
    const r = report(4, 3, 2); expect(picks(r)).toEqual([3, 4]); expect(picks(r, { 0: true, 3: true })).toEqual([0, 4])
  })
  it('不多的时候照旧默认全勾；改不成的不勾', () => {
    const r: any = report(8, 2, 1); expect(picks(r)).toEqual([0, 1, 2]); expect(picks(r, { 1: true })).toEqual([0, 2]); r.list[0].result = { why: '被人改过了' }; expect(picks(r)).toEqual([1, 2]); expect(picks(r, { 0: true })).toEqual([1, 2])
  })
})
