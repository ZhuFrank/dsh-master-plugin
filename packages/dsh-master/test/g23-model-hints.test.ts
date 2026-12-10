/**
 * G23（0.2.7）：「总管能挑哪些模型、去哪里开」。
 * 0.2.5 / 0.2.6 到处写「设置 → 子智能体 → 模型选择」，DSH 0.2.2 里没有这个位置（Frank 12-10 在 3090 找不到）。
 * 真实位置在 DSH 0.2.2-rc.5 界面里实点核过：侧栏「插件」→「内置插件配置」→「子智能体」→「模型选择」，开关「允许 Agent 为子智能体选择模型」。
 * 这里钉住：① 文案只有一份（model-hints.ts），写的是真实位置；② 源码和公开 README 里不再出现旧位置；③ 总管守则引用它。
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOST_MODEL_SELECTION_PATH, HOW_TO_ALLOW_MODELS, NO_ALLOWED_MODELS } from '../src/model-hints.ts'
import { rolePrompt } from '../src/prompts.ts'

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repo = path.resolve(pkg, '..', '..')
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])
const OLD = /设置\s*→\s*子智能体|Settings\s*→\s*Subagent/

describe('G23 授权模型的说明', () => {
  it('位置是 DSH 0.2.2 界面里真实的那条路径；三段文案都带上', () => {
    expect(HOST_MODEL_SELECTION_PATH).toBe('侧栏「插件」→「内置插件配置」里的「子智能体」→「模型选择」')
    for (const t of [HOW_TO_ALLOW_MODELS, NO_ALLOWED_MODELS]) {
      expect(t).toContain(HOST_MODEL_SELECTION_PATH)
      expect(t).toContain('允许 Agent 为子智能体选择模型')
      expect(t).toContain('memberModels.allowed')
      expect(t).toMatch(/同时限制 DSH 子智能体/)
    }
    // 没授权时也告诉用户：自己在看板上照样能换
    expect(NO_ALLOWED_MODELS).toMatch(/顶部成员小卡旁的下拉/)
  })

  it('源码（插件 + 看板客户端）里不再出现旧位置「设置 → 子智能体」', () => {
    // model-hints.ts 自己的注释里记着旧位置（说明为什么改），不算
    const hits = walk(path.join(pkg, 'src')).filter(f => /\.(ts|tsx)$/.test(f) && path.basename(f) !== 'model-hints.ts' && OLD.test(fs.readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })

  it('公开 README（中英）不再写旧位置；写了真实位置', () => {
    for (const f of ['README.md', 'README.zh-CN.md']) {
      const t = fs.readFileSync(path.join(repo, 'public', f), 'utf8')
      expect(OLD.test(t), f).toBe(false)
    }
    expect(fs.readFileSync(path.join(repo, 'public', 'README.zh-CN.md'), 'utf8')).toContain('**插件** → **内置插件配置** → **子智能体** → **模型选择**')
    expect(fs.readFileSync(path.join(repo, 'public', 'README.md'), 'utf8')).toContain('**Plugins** → **Built-in plugin settings** → **Subagent** → **Model selection**')
  })

  it('总管守则：说清去哪里授权；清单空时第一次派活提一次', () => {
    const p = rolePrompt('master', 'm1', undefined, 'm1', { root: '/tmp/x' })
    expect(p).toContain(HOW_TO_ALLOW_MODELS)
    expect(p).toMatch(/清单是空的、用户又没提模型时，第一次派活顺带提一句/)
    expect(OLD.test(p)).toBe(false)
  })
})
