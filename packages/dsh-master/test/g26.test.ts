/**
 * G26（0.3.0 适配版补三件）：
 * ① events 按任务建索引（库 v7）：看板每列一个任务都要按任务查事件，没有索引就是整张表扫几遍；
 * ② 反向代理把 Host 写成带默认端口（:443 / :80）时不误拒，跨站照样拒；
 * ③ 公开 README 把新装和升级分开写，升级写 @latest（不带版本号的 add 不会升级已装的旧版）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it, expect } from 'vitest'
import { Store, SCHEMA_VERSION } from '../src/store.ts'
import { checkPost } from '../src/panel-api.ts'

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dshm-g26-')), 'master.db')
const AT = '2026-12-24T00:10:00+08:00'
const fill = (s: Store) => {
  for (const id of ['T001', 'T002', 'T003']) {
    s.insertTask({ id, kind: 'heavy', title: id, owner: 'm', state: '进行中', gate: null, meta: '{}', created_at: AT, updated_at: AT })
    for (let i = 0; i < 4; i++) s.addEvent({ at: AT, task: id, session: 'm', type: i % 2 ? 'task/report' : 'task/dispatched', data: { i } })
  }
  s.addEvent({ at: AT, session: 'm', type: 'patrol/report', data: {} })
}

describe('G26 ① events 按任务的索引', () => {
  it('按任务查事件走索引：不扫全表、不另外排序；带类型 / 只取最后一条也一样', () => {
    const s = new Store(tmp()); fill(s)
    const seen: string[] = []
    const prepare = s.db.prepare.bind(s.db)
    ;(s.db as any).prepare = (sql: string) => { if (/FROM events/.test(sql)) seen.push(sql); return prepare(sql) }
    s.events({ task: 'T002' }); s.events({ task: 'T002', type: 'task/report' }); s.events({ task: 'T002', limit: 1 })
    expect(seen).toHaveLength(3)
    for (const sql of seen) {
      const args = (sql.match(/\?/g) ?? []).map((_x, i) => i ? 'task/report' : 'T002')
      const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map(r => r.detail).join(' | ')
      expect(plan, sql).toMatch(/SEARCH events USING INDEX events_task \(task=\?\)/)
      expect(plan, sql).not.toMatch(/SCAN|TEMP B-TREE/)
    }
    s.close()
  })
  it('v6 的库升上来：事件一条不少、顺序不变、仍只能追加；升级前留了完整备份', () => {
    const file = tmp()
    const old = new Store(file, { maxVersion: 6 }); fill(old); const before = old.events(); expect(old.version).toBe(6); old.close()
    const s = new Store(file)
    expect(s.version).toBe(SCHEMA_VERSION); expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7)
    expect(s.events()).toEqual(before)
    expect(s.events({ task: 'T002' })).toEqual(before.filter(e => e.task === 'T002'))
    expect(() => s.db.exec("UPDATE events SET type = 'x'")).toThrow(/append-only/)
    expect(() => s.db.exec('DELETE FROM events')).toThrow(/append-only/)
    s.close()
    const bak = new DatabaseSync(`${file}.pre-v${SCHEMA_VERSION}.bak`, { readOnly: true })
    expect((bak.prepare('PRAGMA user_version').get() as any).user_version).toBe(6)
    expect((bak.prepare('SELECT count(*) AS c FROM events').get() as any).c).toBe(before.length)
    bak.close()
  })
  it('只懂 v6 的旧版插件打开 v7 的库：能读能写，不降版本号；换回新版照常', () => {
    // 旧版的升级循环是 for (v = 库版本; v < 自己最高版本) ⇒ 库更新时一步都不走。真 0.2.7 发布包也实跑过，见开发记录
    const file = tmp()
    const now = new Store(file); fill(now); const n = now.events().length; now.close()
    const old = new Store(file, { maxVersion: 6 })
    expect(old.events()).toHaveLength(n); expect(old.listTasks()).toHaveLength(3)
    old.addEvent({ at: AT, task: 'T003', session: 'm', type: 'task/report', data: { from: 'old' } }); old.close()
    const again = new Store(file)
    expect(again.version).toBe(SCHEMA_VERSION)
    expect(JSON.parse(again.events({ task: 'T003' }).at(-1)!.data)).toEqual({ from: 'old' })
    again.close()
  })
})

describe('G26 ② Host 带默认端口', () => {
  const post = (host: string | undefined, origin: string) => checkPost(new Request('http://dsh.internal/api/dsh-master/action', { method: 'POST', body: '{}',
    headers: { ...(host === undefined ? {} : { host }), origin, 'x-dsh-master': '1', 'content-type': 'application/json' } }))
  it.each([
    ['dsh.example.com:443', 'https://dsh.example.com'], // 反向代理把 https 的默认端口写进 Host
    ['dsh.example.com:80', 'http://dsh.example.com'],
    ['DSH.Example.com:443', 'https://dsh.example.com'],
    ['dsh.example.com', 'https://dsh.example.com'],
    ['dsh.example.com:8443', 'https://dsh.example.com:8443'],
    ['[::1]:80', 'http://[::1]'],
    ['127.0.0.1:3090', 'http://127.0.0.1:3090'],
  ])('同源放行：Host %s ← Origin %s', (host, origin) => { expect(post(host, origin)).toBeUndefined() })
  it.each([
    ['dsh.example.com:80', 'https://dsh.example.com'], // 另一种协议的默认端口不算
    ['dsh.example.com:443', 'http://dsh.example.com'],
    ['dsh.example.com:8443', 'https://dsh.example.com'],
    ['dsh.example.com', 'https://dsh.example.com:8443'],
    ['dsh.example.com:443', 'https://evil.example'],
    ['dsh.example.com:443', 'https://dsh.example.com.evil.example'],
    ['127.0.0.1:3090', 'http://127.0.0.1:3091'],
    ['127.0.0.1:3090', 'null'], ['127.0.0.1:3090', 'dsh-app://app'], ['dsh.example.com', 'ftp://dsh.example.com'],
    // Host 不是光秃秃的「主机[:端口]」⇒ 不让 URL 解析替它「修好」
    ['x@evil.example', 'https://evil.example'], ['evil.example/x', 'https://evil.example'], ['evil.example?x', 'https://evil.example'], ['evil.example#x', 'https://evil.example'],
    ['', 'https://evil.example'], [undefined, 'https://evil.example'], ['dsh.example.com:99999', 'https://dsh.example.com'],
  ])('照样拒：Host %s ← Origin %s', (host, origin) => { expect(post(host, origin)).toMatch(/origin/) })
})

describe('G26 ③ 升级说明', () => {
  const ROOT = path.resolve(import.meta.dirname, '../../..')
  // 私有开发库里公开 README 在 public/ 下，公开库里在仓库根目录
  const readme = (f: string) => fs.readFileSync([path.join(ROOT, 'public', f), path.join(ROOT, f)].find(p => fs.existsSync(p))!, 'utf8')
  it.each([['README.md', /\*\*Upgrade\b/, /\*\*From the plugin market/], ['README.zh-CN.md', /\*\*升级/, /\*\*从插件市场装/]])('%s：升级单独一段，写 @latest 和重启', (f, up, install) => {
    const t = readme(f); const i = t.search(up)
    expect(i).toBeGreaterThan(t.search(install))
    const section = t.slice(i, t.indexOf('\n#', i))
    expect(section).toContain('dsh plugin --profile web add dsh-master@latest')
    expect(section).toMatch(/restart|重启/i)
  })
})
