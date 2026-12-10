/**
 * G20（G19 审查探针改成正式用例）：总管给成员挑模型、看板换模型，在真宿主上核「实际用的模型」和「全局默认没变」。
 * 证据三处：宿主 agent.model.current()（调试接口 /model）、假模型收到的请求里的 model 字段、宿主的全局默认模型。
 * 宿主不支持单独给会话选模型（DSH 0.2.1）时走另一支：建会话之前就拒、花名册里没有、看板换模型被拒。
 * 跑：DSH 0.2.1-rc.5 / 0.2.2-rc.4 / 0.2.2-rc.5 各一遍（PATH 前面放对应版本的 dsh）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { it, expect, afterAll } from 'vitest'
import { createSandbox, launchChrome, freePort, type Sandbox, type CdpPage, E2E_WORK, E2E_SANDBOX } from '@dsh-master/testkit'

const ROOT = path.resolve(import.meta.dirname, '..')
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => { for (const f of cleanups.reverse()) await f().catch(() => {}) })
const tokenOf = (sb: Sandbox) => {
  const logs = fs.readdirSync(sb.logDir).filter(f => f.startsWith('dsh.')).map(f => path.join(sb.logDir, f)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
  return [...fs.readFileSync(logs.at(-1)!, 'utf8').matchAll(/token=([A-Za-z0-9_-]+)/g)].at(-1)![1]!
}
/** 宿主版本：0.2.1 没有单独给会话选模型的接口。用 PATH 上的 dsh（和沙盒起的是同一个）。 */
const hostVersion = execFileSync('dsh', ['--version'], { encoding: 'utf8' }).trim()
const perSession = !/^0\.2\.1\b/.test(hostVersion.replace(/^v/, ''))
const M1 = { provider: 'mock', model: 'mock-1' }
const M2 = { provider: 'mock', model: 'mock-2' }

/** 沙盒 profile：假模型提供方再加一个 mock-2；可选打开「子智能体 → 模型选择」只授权 mock-2。 */
function patchProfile(home: string, subagent: boolean) {
  const f = path.join(home, 'profiles', 'master', 'cordis.patch.yml')
  let t = fs.readFileSync(f, 'utf8')
  const anchor = '        retryPolicy:'
  if (!t.includes(anchor)) throw new Error('testkit 的 profile 格式变了，找不到 retryPolicy 锚点')
  t = t.replace(anchor, '          - id: mock-2\n            name: Mock 2\n            contextWindow: 131072\n            reasoningEfforts: false\n' + anchor)
  if (subagent) t += '\n- id: subagent-model-selection-settings\n  config:\n    enabled: true\n    allowedModels: [{ provider: mock, model: mock-2 }]\n'
  fs.writeFileSync(f, t)
}

function helpers(sb: Sandbox) {
  const prompt = (sid: string, text: string) => sb.post('/dsh-master-debug/prompt', { sessionId: sid, text })
  const history = (sid: string) => sb.get<any[]>(`/dsh-master-debug/history?sessionId=${encodeURIComponent(sid)}`)
  const model = (sid: string) => sb.get<{ supported: boolean; current: unknown; default: unknown }>(`/dsh-master-debug/model?sessionId=${encodeURIComponent(sid)}`)
  const roster = async () => (await sb.get('/dsh-master-debug/state')).sessions as Array<{ id: string; model?: string; modelLive?: boolean }>
  /** 调一次工具，等这次调用的结果（按调用前的结果条数取下一条）。 */
  const tool = async (sid: string, name: string, args: unknown): Promise<string> => {
    const before = (await history(sid)).filter(e => e.type === 'tool/result').length
    await prompt(sid, call(name, args))
    const r = await sb.waitFor(`${sid} ${name} 的结果`, async () => (await history(sid)).filter(e => e.type === 'tool/result')[before], 30_000)
    // 调试接口里的工具结果是二次 JSON 编码：取出消息里的文字（成功是工具输出的 JSON，失败是「Error: …」）
    const d = typeof r.data === 'string' ? JSON.parse(r.data) : r.data
    return (d?.message?.content ?? []).map((c: any) => c?.text ?? '').join('')
  }
  /** 让这个会话跑一轮，返回假模型收到的那次请求带的模型名。 */
  const turnModel = async (sid: string, tag: string) => {
    await prompt(sid, tag)
    const req = await sb.waitFor(`假模型收到「${tag}」`, () => sb.mock.requests().find(r => r.messages.some(m => m.text.includes(tag))))
    return req.model
  }
  return { prompt, history, model, roster, tool, turnModel }
}

it(`G20：总管挑模型 / 换模型 / 看板换模型（DSH ${hostVersion}）`, async () => {
  const base = path.join(E2E_WORK, `g19-model-${Date.now()}`)
  const dir = path.join(base, 'w'); fs.mkdirSync(dir, { recursive: true })
  // G23（issue #4）：只给 mock-2 配单价（假模型每次报 10 输入 + 5 输出 ⇒ 每次 0.01 + 0.01）；mock-1 不配 ⇒ 只计 token
  const sb = await createSandbox({ name: 'g19-model', root: E2E_SANDBOX, plugins: [path.join(ROOT, 'packages/dsh-master')],
    pluginConfig: { pricing: { models: { 'mock/mock-2': { input: 1000, cacheRead: 100, output: 2000 } } } } })
  cleanups.push(() => sb.dispose())
  patchProfile(sb.home, true)
  await sb.start()
  const h = helpers(sb)

  const m0 = await h.model('master')
  expect(m0.supported, `宿主 ${hostVersion}`).toBe(perSession)
  expect(m0.default).toEqual(M1)

  // master_models：真宿主上能返回（PR #2 在三个版本上都报 INVALID_TOOL_OUTPUT）
  const models = await h.tool('master', 'master_models', {})
  expect(models).not.toMatch(/invalid output|lossless/i)
  expect(models).toContain('"source":"host"')
  expect(models).toContain('mock-2')
  expect(models).toContain('Mock 2')

  if (!perSession) {
    // ── DSH 0.2.1：建会话之前就拒，不留半成品；看板换模型也拒；默认模型不动 ──
    const r = await h.tool('master', 'master_spawn', { name: 'd', cwd: dir, title: '成员 D', model: 'mock/mock-2' })
    expect(r).toMatch(/升级到 DSH 0\.2\.2/)
    expect((await h.roster()).some(s => s.id === 'exec-d')).toBe(false)
    const hostList = await sb.get('/dsh-master-debug/host-sessions')
    expect(JSON.stringify(hostList)).not.toContain('exec-d')
    await h.tool('master', 'master_spawn', { name: 'b', cwd: dir, title: '成员 B' })
    expect(await h.turnModel('exec-b', 'b-hello-021')).toBe('mock-1')
    const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') })
    cleanups.push(() => chrome.kill())
    const p: CdpPage = await chrome.page(); await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000)
    const res = await p.ev<any>(`fetch('/api/dsh-master/action?session=master',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-dsh-master':'1'},body:JSON.stringify({action:'set-model',session:'exec-b',model:'mock/mock-2'})}).then(async r=>({status:r.status,body:await r.json()}))`)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(res.body)).toMatch(/升级/)
    expect((await h.model('master')).default).toEqual(M1)
    return
  }

  // ── 0.2.2 起 ──
  // 不写 model ⇒ DSH 默认模型：先把总管自己换到 mock-2，新成员仍是 mock-1（证明不是「跟随总管」）
  await h.tool('master', 'master_set_model', { name: 'master', model: 'mock/mock-2' })
  expect(await h.turnModel('master', 'm-hello')).toBe('mock-2')
  await h.tool('master', 'master_spawn', { name: 'b', cwd: dir, title: '成员 B' })
  expect(await h.turnModel('exec-b', 'b-hello')).toBe('mock-1')
  expect((await h.model('master')).default).toEqual(M1)

  // 带 model ⇒ 成员实际用 mock-2；全局默认仍是 mock-1
  const sp = await h.tool('master', 'master_spawn', { name: 'd', cwd: dir, title: '成员 D', model: 'mock/mock-2' })
  expect(sp).toContain('"model":{"provider":"mock","model":"mock-2"}')
  expect((await h.model('exec-d')).current).toEqual(M2)
  expect(await h.turnModel('exec-d', 'd-hello')).toBe('mock-2')
  expect((await h.model('master')).default).toEqual(M1)
  expect((await h.roster()).find(s => s.id === 'exec-d')).toMatchObject({ model: 'mock/mock-2', modelLive: true })

  // 清单外的 ⇒ 拒、不建
  const out = await h.tool('master', 'master_spawn', { name: 'e', cwd: dir, title: '成员 E', model: 'mock/mock-1' })
  expect(out).toMatch(/不在授权清单里.*mock\/mock-2/s)
  expect((await h.roster()).some(s => s.id === 'exec-e')).toBe(false)

  // master_set_model：成员 B 换到 mock-2，下一轮就是 mock-2；默认不变
  const set = await h.tool('master', 'master_set_model', { name: 'b', model: 'mock-2' })
  expect(set).toContain('"from":{"provider":"mock","model":"mock-1"}')
  expect(await h.turnModel('exec-b', 'b-hello-set')).toBe('mock-2')
  expect((await h.model('master')).default).toEqual(M1)

  // 看板「会话」页：B 显示 Mock 2，下拉换回 mock-1（用户选的不受清单限制）
  const chrome = await launchChrome({ port: await freePort(), profileDir: path.join(base, 'chrome') })
  cleanups.push(() => chrome.kill())
  const p: CdpPage = await chrome.page(); await p.size(1280, 860)
  await p.open(`${sb.url}/?token=${tokenOf(sb)}`, 5000)
  await p.ev(`(()=>{const el=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&e.textContent.trim()==='继续');el&&(el.closest('button')||el).click()})()`); await sleep(600)
  await p.waitFor('左侧入口', `!!document.querySelector('[aria-label*="总管看板"]')`)
  await p.ev(`document.querySelector('[aria-label*="总管看板"]').click()`)
  await p.waitFor('看板', `[...document.querySelectorAll('button')].some(b=>/^会话与模型（\\d+）$/.test(b.textContent.trim()))`, 15_000)
  // G23：看板首页（任务列表）顶部的成员小卡旁就有模型下拉，显示的是在用的模型
  await p.waitFor('成员小卡旁 D 的模型下拉', `document.querySelector('[data-testid=dshm-sb-members] [data-model-pick="exec-d"]')?.value==='mock/mock-2'`, 35_000)
  expect(await p.ev(`document.querySelector('[data-testid=dshm-sb-members] [data-model-pick="exec-b"]').value`)).toBe('mock/mock-2')
  await p.shot(path.join(E2E_WORK, `g23-front-${hostVersion}.png`))
  await p.ev(`[...document.querySelectorAll('button')].find(b=>/^会话与模型（\\d+）$/.test(b.textContent.trim())).click()`)
  // G23：页顶写着总管能挑哪些（来自宿主子智能体设置 ⇒ 说明它也限制子智能体）；再点一次按钮还停在这页（以前是开关）
  await p.waitFor('模型提示行', `document.querySelector('[data-testid=dshm-models-hint]')?.dataset.source==='host'`, 35_000)
  expect(await p.ev<string>(`document.querySelector('[data-testid=dshm-models-hint]').innerText`)).toMatch(/总管能挑的模型（来自 DSH 侧栏「插件」→「内置插件配置」里的「子智能体」→「模型选择」，这份清单也限制子智能体）：Mock 2/)
  await p.ev(`[...document.querySelectorAll('button')].find(b=>/^会话与模型（\\d+）$/.test(b.textContent.trim())).click()`); await sleep(500)
  expect(await p.ev(`[...document.querySelectorAll('button')].find(b=>/^会话与模型（\\d+）$/.test(b.textContent.trim())).getAttribute('aria-pressed')`)).toBe('true')
  await p.shot(path.join(E2E_WORK, `g23-sessions-${hostVersion}.png`))
  await p.waitFor('B 的模型行', `!!document.querySelector('[data-session="exec-b"] [data-model="mock/mock-2"]')`, 15_000)
  await p.waitFor('B 的下拉', `!!document.querySelector('[data-model-select="exec-b"] option[value="mock/mock-1"]')`, 35_000)
  expect(await p.ev<string>(`document.querySelector('[data-session="exec-b"] [data-model]').innerText`)).toContain('Mock 2')
  // G23 抽查 ①：总管 master_set_model 把 B 换到 mock-2 之后，看板（卡片 + 顶部小卡）显示的就是 mock-2
  expect(await p.ev(`document.querySelector('[data-testid=dshm-sb-members] [data-model-pick="exec-b"]').value`)).toBe('mock/mock-2')
  await p.shot(path.join(E2E_WORK, `g23-b-switched-by-master-${hostVersion}.png`))
  await p.ev(`(()=>{const s=document.querySelector('[data-model-select="exec-b"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,'mock/mock-1');s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await sb.waitFor('宿主里 B 换回 mock-1', async () => JSON.stringify((await h.model('exec-b')).current) === JSON.stringify(M1) || undefined, 15_000)
  await p.waitFor('看板显示换好了', `!!document.querySelector('[data-session="exec-b"] [data-model="mock/mock-1"]')`, 15_000)
  // G23 抽查 ①：用户在看板把 B 换回 mock-1 之后立刻截（顶部成员小卡的下拉也跟着变）
  await p.waitFor('顶部小卡也是 mock-1', `document.querySelector('[data-testid=dshm-sb-members] [data-model-pick="exec-b"]')?.value==='mock/mock-1'`, 15_000)
  await p.shot(path.join(E2E_WORK, `g23-b-switched-by-user-${hostVersion}.png`))
  expect(await h.turnModel('exec-b', 'b-hello-panel')).toBe('mock-1')
  expect((await h.model('master')).default).toEqual(M1)
  const ev = await sb.get<any[]>('/dsh-master-debug/events?type=session/model')
  expect(ev.map(e => [e.session, e.data.by, e.data.via, e.data.to])).toEqual([['master', 'master', 'set', 'mock/mock-2'], ['exec-d', 'master', 'spawn', 'mock/mock-2'], ['exec-b', 'master', 'set', 'mock/mock-2'], ['exec-b', 'user', 'panel', 'mock/mock-1']])

  // G23（issue #4）：真宿主记的用量读得出来；配了价的有金额，没配价的只计 token
  const ss = JSON.parse(await h.tool('master', 'master_sessions', {}))
  const su = (id: string) => ss.sessions.find((x: any) => x.id === id)?.usage
  expect(su('exec-d')).toMatchObject({ byModel: [{ model: 'mock/mock-2' }] })
  expect(su('exec-d').calls).toBeGreaterThan(0)
  expect(su('exec-d').cost).toBeGreaterThan(0)
  expect(su('exec-d').unpriced).toBeUndefined()
  expect(su('exec-b').unpriced).toEqual(['mock/mock-1'])
  expect(su('exec-b').byModel.find((r: any) => r.model === 'mock/mock-1').cost).toBeUndefined()
  expect(su('exec-b').byModel.find((r: any) => r.model === 'mock/mock-1').inputTokens).toBeGreaterThan(0)
  expect(ss.spent).toMatchObject({ currency: '¥', unpriced: ['mock/mock-1'] })
  expect(ss.spent.cost).toBeGreaterThan(0)
  // 看板：「会话与模型」页每张卡片的用量行 + 项目合计；顶上状态栏的合计
  await p.waitFor('D 的用量行有金额', `/约 ¥/.test(document.querySelector('[data-usage="exec-d"]')?.innerText ?? '')`, 35_000)
  expect(await p.ev<string>(`document.querySelector('[data-usage="exec-d"]').innerText`)).toMatch(/ · 约 ¥\d+\.\d\d$/) // 全配了价：只写「约」，没有「已配价部分」
  await p.waitFor('B 的用量行', `/已配价部分约 ¥\\d+\\.\\d\\d，另有 \\d+ 次调用没配单价（mock.mock-1），只计 token$/.test(document.querySelector('[data-usage="exec-b"]')?.innerText ?? '')`, 35_000)
  expect(await p.ev<string>(`document.querySelector('[data-testid=dshm-usage-total]').innerText`)).toMatch(/^本项目合计：\d+ 次调用 · 输入 .* · 已配价部分约 ¥\d+\.\d\d，另有 \d+ 次调用没配单价（mock.mock-1），只计 token$/)
  expect(await p.ev<string>(`document.querySelector('[data-testid=dshm-sb-cost]').innerText`)).toMatch(/已花约 ¥\d+\.\d\d（另有没配单价的）/)
  await p.shot(path.join(E2E_WORK, `g23-cost-${hostVersion}.png`))

  // G23：回任务列表，在成员小卡旁的下拉把 D 换成 mock-1：只改 D，全局默认不变，记成用户在看板换的
  await p.ev(`[...document.querySelectorAll('[data-testid=dshm-board-tools] button')].find(b=>b.textContent.trim()==='近 7 天').click()`)
  await p.waitFor('首页 D 的下拉', `!!document.querySelector('[data-testid=dshm-sb-members] [data-model-pick="exec-d"] option[value="mock/mock-1"]')`, 35_000)
  await p.ev(`(()=>{const s=document.querySelector('[data-testid=dshm-sb-members] [data-model-pick="exec-d"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,'mock/mock-1');s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await sb.waitFor('宿主里 D 换成 mock-1', async () => JSON.stringify((await h.model('exec-d')).current) === JSON.stringify(M1) || undefined, 15_000)
  await p.waitFor('首页显示换好了', `document.querySelector('[data-testid=dshm-sb-members] [data-model-pick="exec-d"]')?.value==='mock/mock-1'`, 15_000)
  expect((await h.model('master')).default).toEqual(M1)
  expect((await sb.get<any[]>('/dsh-master-debug/events?type=session/model')).map(e => [e.session, e.data.by, e.data.via, e.data.to]).at(-1)).toEqual(['exec-d', 'user', 'panel', 'mock/mock-1'])

  // 重启：各会话的模型保持，默认仍是 mock-1
  await sb.restart()
  expect((await h.model('master')).default).toEqual(M1)
  expect(await h.turnModel('exec-d', 'd-hello-R')).toBe('mock-1')
  expect(await h.turnModel('exec-b', 'b-hello-R')).toBe('mock-1')
}, 300_000)

it(`G20：sessionModel 不改全局默认 + memberModels 优先于宿主设置（DSH ${hostVersion}）`, async () => {
  const base = path.join(E2E_WORK, `g19-model-cfg-${Date.now()}`)
  const dir = path.join(base, 'w'); fs.mkdirSync(dir, { recursive: true })
  const sb = await createSandbox({ name: 'g19-model-cfg', root: E2E_SANDBOX, plugins: [path.join(ROOT, 'packages/dsh-master')],
    pluginConfig: { sessionModel: M2, memberModels: { allowed: [{ provider: 'mock', model: 'mock-1', note: '默认那个', price: { input: 1, output: 2 } }] }, pricing: { currency: '$' } } })
  cleanups.push(() => sb.dispose())
  patchProfile(sb.home, true) // 宿主设置授权的是 mock-2；插件配置写的是 mock-1 ⇒ 总管只能挑 mock-1
  await sb.start()
  const h = helpers(sb)

  const models = await h.tool('master', 'master_models', {})
  expect(models).toContain('"source":"config"')
  expect(models).toContain('"note":"默认那个"')
  expect(models).not.toContain('mock-2')
  // G23：memberModels 里每条可以带 price ⇒ master_models 给 perCall、cheapest，币种照配置
  expect(JSON.parse(models)).toMatchObject({ currency: '$', cheapest: 'mock/mock-1', models: [{ model: 'mock-1', price: { input: 1, output: 2 }, perCall: 0.154 }] })

  await h.tool('master', 'master_spawn', { name: 'c', cwd: dir, title: '成员 C' })
  if (perSession) {
    // 插件建的会话按 sessionModel 用 mock-2，但你的全局默认仍是 mock-1（0.2.4 会被改成 mock-2）
    expect(await h.turnModel('exec-c', 'c-hello')).toBe('mock-2')
    expect((await h.model('master')).default).toEqual(M1)
    // G23：C 跑的是 mock-2，没配单价 ⇒ 只有 token，不出金额
    const ss = JSON.parse(await h.tool('master', 'master_sessions', {}))
    const c = ss.sessions.find((x: any) => x.id === 'exec-c').usage
    expect(c.calls).toBeGreaterThan(0)
    expect(c.inputTokens).toBeGreaterThan(0)
    expect('cost' in c).toBe(false)
    expect(c.unpriced).toEqual(['mock/mock-2'])
  } else {
    // 0.2.1：只能用 selectModel，会顺带改默认（README 已知问题写明）
    expect(await h.turnModel('exec-c', 'c-hello')).toBe('mock-2')
    expect((await h.model('master')).default).toEqual(M2)
  }
}, 180_000)
