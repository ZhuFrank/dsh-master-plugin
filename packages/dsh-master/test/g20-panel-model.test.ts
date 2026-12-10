/**
 * G20 看板「会话」页的模型：动作白名单、下拉数据（目录 + 授权清单排前面 + 宿主支不支持）、
 * set-model 走 setModelByUser（只改这个会话）、会话卡片带实际模型。界面本身在 e2e/g19-model.e2e.test.ts 里点。
 */
import { describe, it, expect } from 'vitest'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'
import { PanelService, PanelError, type PanelPort } from '../src/panel-service.ts'
import { Attribution } from '../src/attrib.ts'
import { validateAction } from '../src/panel-api.ts'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'

async function setup() {
  const clock = fakeClock(); const store = tmpStore('g20-panel'); const sport = new FakeSessionPort()
  const core = new Core(store, new Delivery(store, new FakeDeliveryPort(), clock), sport, clock, { idleGraceMs: 2000, timer: () => () => {} })
  const panel = new PanelService(store, core, new Attribution(store, core, clock), { promptUser: async () => {}, turnText: async () => undefined } as PanelPort, clock)
  await core.ensureMaster(tmpdir('mcwd'))
  const spawn = core.toolsFor(MASTER_ID).find(t => t.name === 'master_spawn')!
  await spawn.run({ name: 'a', cwd: tmpdir('a'), title: 'A' }, MASTER_ID)
  sport.current.set('exec-a', { provider: 'mock', model: 'mock-1' })
  return { store, sport, core, panel }
}

describe('G20 看板 · 换模型', () => {
  it('动作白名单：set-model 要 session + provider/model', () => {
    expect(validateAction({ action: 'set-model', session: 'exec-a', model: 'mock/mock-2' })).toEqual({ action: 'set-model', session: 'exec-a', model: 'mock/mock-2' })
    expect(validateAction({ action: 'set-model', session: 'exec-a', model: 'mock-2' })).toMatchObject({ error: expect.stringMatching(/provider\/model/) })
    expect(validateAction({ action: 'set-model', session: '../x', model: 'mock/mock-2' })).toMatchObject({ error: expect.any(String) })
    expect(validateAction({ action: 'set-model', model: 'mock/mock-2' })).toMatchObject({ error: expect.any(String) })
  })

  it('下拉数据：目录里能用的全列出，授权清单里的排前面、标 allowed', async () => {
    const s = await setup()
    s.sport.models = [{ provider: 'other', model: 'mock-2' }]
    const v = await s.panel.modelsView()
    expect(v.supported).toBe(true)
    expect(v.source).toBe('host')
    expect(v.models.map(m => [m.key, m.allowed])).toEqual([['other/mock-2', true], ['mock/mock-1', false], ['mock/mock-2', false]])
    // G23：「会话与模型」页顶部那行要列出总管能挑的（连同不在目录里的），不只是下拉里的标记
    expect(v.allowed.map(m => `${m.provider}/${m.model}`)).toEqual(['other/mock-2'])
  })

  it('G23 下拉数据：没授权 ⇒ source=none、allowed 空（看板据此显示怎么开）', async () => {
    const s = await setup()
    s.sport.models = []
    const v = await s.panel.modelsView()
    expect(v).toMatchObject({ supported: true, source: 'none', allowed: [] })
    expect(v.models.length).toBeGreaterThan(0)
  })

  it('下拉数据：DSH 0.2.1 ⇒ supported=false；目录读不到 ⇒ 带 error、不抛', async () => {
    const s = await setup()
    s.sport.supported = false; s.sport.catalogError = 'boom'
    const v = await s.panel.modelsView()
    expect(v).toMatchObject({ supported: false, models: [], error: 'boom' })
  })

  it('set-model：换成目录里的任一模型（不受授权清单限制），会话卡片显示新的实际模型', async () => {
    const s = await setup()
    expect(s.panel.sessionsView().find(x => x.id === 'exec-a')).toMatchObject({ model: 'mock/mock-1', modelLive: true })
    const r = await s.panel.act({ action: 'set-model', session: 'exec-a', model: 'mock/mock-2' })
    expect(r).toMatchObject({ ok: true, model: { provider: 'mock', model: 'mock-2' }, from: { provider: 'mock', model: 'mock-1' } })
    expect(s.panel.sessionsView().find(x => x.id === 'exec-a')).toMatchObject({ model: 'mock/mock-2', modelLive: true })
  })

  it('set-model：目录里没有 / 不在花名册 / 0.2.1 ⇒ PanelError bad_state，模型不变', async () => {
    const s = await setup()
    await expect(s.panel.act({ action: 'set-model', session: 'exec-a', model: 'mock/gpt-9' })).rejects.toBeInstanceOf(PanelError)
    await expect(s.panel.act({ action: 'set-model', session: 'exec-zz', model: 'mock/mock-2' })).rejects.toThrow(/花名册里没有/)
    s.sport.supported = false
    await expect(s.panel.act({ action: 'set-model', session: 'exec-a', model: 'mock/mock-2' })).rejects.toThrow(/升级/)
    expect(s.sport.current.get('exec-a')).toEqual({ provider: 'mock', model: 'mock-1' })
  })
})
