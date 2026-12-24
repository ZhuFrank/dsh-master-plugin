/** G32-1 ② 还没建任务时提问：说明和报错都写清 task 填什么（G31 真模型在这里白花过一次调用）。 */
import { describe, it, expect } from 'vitest'
import { tmpStore, tmpdir, fakeClock, FakeDeliveryPort, FakeSessionPort } from './helpers.ts'
import { Core, MASTER_ID } from '../src/core.ts'
import { Delivery } from '../src/delivery.ts'

async function setup() {
  const store = tmpStore('g32ask'); const clock = fakeClock(); const core = new Core(store, new Delivery(store, new FakeDeliveryPort(), clock), new FakeSessionPort(), clock, { idleGraceMs: 1000 })
  await core.ensureMaster(tmpdir('m')); const tool = core.toolsFor(MASTER_ID).find(t => t.name === 'master_ask_user')!
  const why = async (a: any): Promise<string> => { try { await tool.run(a, MASTER_ID); return '没报错' } catch (e) { return (e as Error).message } }
  return { store, clock, core, tool, why }
}
describe('G32-1 还没建任务时提问', () => {
  it('参数说明写清填什么', async () => {
    const d = (await setup()).tool.parameters as any; expect(d.properties.task.description).toContain('还没建任务也要填'); expect(d.properties.task.description).toContain('L<月日>-<序号>'); expect(d.required).toContain('task')
  })
  it('漏了、写成别的：报错里直接给一个今天能用的编号；照着填就成', async () => {
    const s = await setup(); for (const a of [{}, { task: '' }, { task: 'poster' }]) expect(await s.why({ ...a, question: '用 A3 还是 A4？' }), JSON.stringify(a)).toContain('还没建任务就填 L1103-1')
    expect(await s.why({ question: '？' })).toContain('缺少参数 task'); expect(await s.why({ task: 'poster', question: '？' })).toContain('格式不对')
    expect(await s.why({ task: 'L1103-1', question: '用 A3 还是 A4？' })).toBe('没报错'); expect(s.store.openAsks().map(a => a.task)).toEqual(['L1103-1'])
  })
  it('给的编号跳过用过的：已有的任务、别的提问（答过的也算）；日期按北京时间', async () => {
    const s = await setup(); await s.core.spawn({ name: 'a', cwd: tmpdir('a'), title: 'A' }, MASTER_ID); await s.core.dispatch({ task: 'L1103-1', kind: 'light', title: 't', to: 'a', text: '做' }, MASTER_ID)
    await s.core.askUser({ task: 'L1103-2', question: '？' }); expect(await s.why({ question: '？' })).toContain('L1103-3'); s.store.closeAsk(1, { answer: 'x', by: 'user', at: 'x' }); expect(await s.why({ question: '？' })).toContain('L1103-3')
    await s.core.dispatch({ task: 'L1103-10', kind: 'light', title: 't', to: 'a', text: '做' }, MASTER_ID); expect(await s.why({ question: '？' })).toContain('L1103-11'); s.clock.advance(17 * 3600_000); expect(await s.why({ question: '？' })).toContain('L1104-1')
  })
})
