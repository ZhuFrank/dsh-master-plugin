/**
 * G33-1 守卫补洞：DSH 0.3.0 给模型的新工具（apply_patch、cua_run_code）、终端实验包、以后没见过的工具。
 * 全用假路径。真宿主上「以前真写得到、现在拦下」在 e2e/g33-guard.e2e.test.ts。
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { HOST_TOOLS } from '../src/guard-tools.ts'
import { guardDecision, checkCall, patchTargets, writeTargets, NO_PROGRAM_TOOLS, NO_CREDENTIAL, NO_SECRET, NO_GIT, NO_WAIT, USE_HEAVY_RUN, type GuardConfig } from '../src/guard.ts'

const H = '/home/u/.dsh'; const ENV = { HOME: '/home/u', DSH_HOME: H }
const CFG: GuardConfig = { protectedPaths: [`${H}/dsh-master`, '/w/.dsh-master'], allowPaths: ['/w/.dsh-master/out'], secretPaths: [`${H}/logs`], credentialPaths: [`${H}/.credentials.yaml`, `${H}/.env`, `${H}/liveshare`], noGit: true, env: ENV, pathImpl: path.posix }
const ask = (name: string, args: unknown, role: 'exec' | 'master' | undefined = 'exec', cfg: Partial<GuardConfig> = {}) => guardDecision({ name, args, role, cwd: '/w' }, { ...CFG, ...cfg })
const src = (f: string) => fs.readFileSync(path.join(import.meta.dirname, '../src', f), 'utf8')
const patch = (...body: string[]) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n')
const upd = (f: string) => [`*** Update File: ${f}`, '@@', '-a', '+b']

describe('G33-1 A：apply_patch', () => {
  it('取出全部路径：新增、修改、删除、移动两头；多个文件、CRLF、heredoc 包着、两头空白都认', () => {
    const p = patch('*** Add File: a.md', '+x', ...upd('b.md'), '*** Update File: c.md', '*** Move to: d.md', '@@', ' z', '-a', '+b', '*** Delete File: e.md')
    for (const t of [p, p.replace(/\n/g, '\r\n'), `<<'EOF'\n${p}\nEOF`, `\n  ${p}\n\n`]) expect(patchTargets(t)).toEqual(['a.md', 'b.md', 'c.md', 'd.md', 'e.md'])
    expect(patchTargets(patch('  *** Add File: 有 空格.md  ', '+x'))).toEqual(['有 空格.md'])
  })
  it('只是内容里写着这几个字的不算：新增的行、上下文行、删掉的行', () => {
    expect(patchTargets(patch('*** Add File: a.md', '+*** Delete File: x.md', '*** Update File: b.md', '@@', ' *** Update File: y.md', '+*** Add File: z.md', '-*** Delete File: w.md'))).toEqual(['a.md', 'b.md'])
  })
  it('写状态目录：绝对、相对、~、移动进去、移动出来、混在别的文件后面，都拦；产物目录和普通文件放行', () => {
    for (const role of ['exec', 'master', undefined] as const) {
      for (const f of ['/w/.dsh-master/docs/a.md', '.dsh-master/docs/a.md', './x/../.dsh-master/a', '~/.dsh/dsh-master/master.db']) expect(ask('apply_patch', { input: patch(...upd('ok.ts'), ...upd(f)) }, role), `${role} ${f}`).toContain('总管状态目录')
      expect(ask('apply_patch', { input: patch('*** Update File: a.md', '*** Move to: .dsh-master/a.md', '@@', '-a', '+b') }, role)).toContain('总管状态目录'); expect(ask('apply_patch', { input: patch('*** Delete File: .dsh-master/docs/a.md') }, role)).toContain('总管状态目录')
      expect(ask('apply_patch', { input: patch(...upd('src/x.ts'), '*** Add File: .dsh-master/out/T001/r.md', '+说明：别改 .dsh-master/docs/') }, role)).toBeUndefined()
    }
  })
  it('写凭据：任何会话都拦；日志目录：总管以外都拦', () => {
    for (const role of ['exec', 'master', undefined] as const) for (const f of [`${H}/.credentials.yaml`, '~/.dsh/.env', '../home/u/.dsh/liveshare/x.json']) expect(ask('apply_patch', { input: patch(...upd(f)) }, role), f).toBe(NO_CREDENTIAL)
    expect(ask('apply_patch', { input: patch(...upd(`${H}/logs/dsh.log`)) })).toBe(NO_SECRET); expect(ask('apply_patch', { input: patch(...upd(`${H}/logs/dsh.log`)) }, 'master')).toBeUndefined()
  })
  it('解析不出路径：正文里有凭据 / 状态目录的路径就拦，没有就交给宿主报错；参数不对也不崩', () => {
    expect(ask('apply_patch', { input: `*** 乱写 ${H}/.credentials.yaml` })).toBe(NO_CREDENTIAL); expect(ask('apply_patch', { input: '--- a/.dsh-master/docs/a.md\n+++ .dsh-master/docs/a.md' })).toContain('总管状态目录')
    for (const a of [{ input: '--- a/x\n+++ b/x' }, { input: 3 }, {}, undefined]) expect(ask('apply_patch', a)).toBeUndefined()
  })
  it('认领和写前推前情用的写目标：补丁里每个文件都算；别的工具照旧', () => {
    const t = (name: string, args: unknown, cwd = '/w') => writeTargets({ name, args, cwd }, ENV, path.posix)
    expect(t('apply_patch', { input: patch(...upd('src/a.ts'), '*** Update File: b.ts', '*** Move to: /w/lib/b.ts', '@@', '-a', '+b') })).toEqual(['/w/src/a.ts', '/w/b.ts', '/w/lib/b.ts'])
    expect(t('edit', { file_path: 'x.ts' })).toEqual(['/w/x.ts']); expect(t('write', { path: '~/y.ts' })).toEqual(['/home/u/y.ts']); expect(t('bash', { command: 'echo x > z.ts', workdir: 'sub' })).toEqual(['/w/sub/z.ts']); expect(t('read', { file_path: 'x.ts' })).toEqual([])
  })
  it('接线：认领、推前情都用同一份写目标', () => { const s = src('index.ts'); expect(s).toMatch(/const \{ reason, writes, crashed \} = checkCall\(call, /); expect(s).toContain('for (const target of writes)'); expect(s).toMatch(/writes\.length \? u\.filePush\.decide\(callerId, writes\)/) })
})

describe('G33-1 B：自己跑程序的工具（cua_run_code、run_code、workflow）', () => {
  const run = (code: string, role?: 'exec' | 'master', cfg: Partial<GuardConfig> = {}, name = 'cua_run_code') => guardDecision({ name, args: { code }, role, cwd: '/w' }, { ...CFG, ...cfg })
  it('总管和成员默认拒绝，写明为什么、改用什么、怎么打开；四个工具一样', () => {
    for (const role of ['exec', 'master'] as const) for (const name of ['cua_run_code', 'cua', 'run_code', 'workflow']) { const why = run('await cua.listApps()', role, {}, name); expect(why).toBe(NO_PROGRAM_TOOLS) }
    for (const w of ['守卫看不到', 'heavy_run', 'allowProgramTools: true']) expect(NO_PROGRAM_TOOLS).toContain(w)
  })
  it('用户打开以后放行；程序里写着凭据的照样拦', () => {
    for (const role of ['exec', 'master'] as const) { expect(run('await cua.listApps()', role, { allowProgramTools: true })).toBeUndefined(); expect(run(`fs.readFileSync('${H}/.credentials.yaml')`, role, { allowProgramTools: true })).toBe(NO_CREDENTIAL) }
  })
  it('项目外的普通会话：不禁；程序文字里看得出凭据就拦（字面路径、~、拼到一半的、模板字符串），日志目录也拦', () => {
    expect(run('const a = await cua.getApp("Notes"); inspect(await a.getWindows())')).toBeUndefined()
    for (const c of [`(await import('node:fs')).readFileSync("${H}/.credentials.yaml")`, `readFileSync(os.homedir() + '/.dsh/.credentials.yaml')`, 'readFileSync(`${process.env.HOME}/.dsh/.credentials.yaml`)', `cat('~/.dsh/.env')`, `const d='${H}/liveshare/a.json'`]) { expect(run(c), c).toBe(NO_CREDENTIAL); expect(run(c, undefined, {}, 'run_code'), `run_code ${c}`).toBe(NO_CREDENTIAL) }
    expect(run(`fs.readdirSync('${H}/logs')`)).toBe(NO_SECRET); expect(run('fs.readFileSync("/w/logs/a.log"); const x = ".envrc"')).toBeUndefined()
  })
  it('正常程序不误伤、守卫自己不崩：数组里的路径、注释、乘号、正则、模板字符串、泛型', () => {
    const W: GuardConfig = { ...CFG, credentialPaths: ['C:\\Users\\u\\.dsh\\.credentials.yaml', 'C:\\Users\\u\\.dsh\\.env'], secretPaths: [], protectedPaths: [], env: { HOME: 'C:\\Users\\u' }, pathImpl: path.win32 }
    for (const c of [`c.execFileSync('/bin/cat', ["/w/g33-1798/plain-marker.txt"])`, '/** 说明：把 a 和 b 相乘\n * @param a 数 */\nconst x = a ** b * 2 / c', 'const re = /^[z-a]?[^/]*$/.source; s.replace(/\\*\\*/g, "")', 'const m = new Map<string, number[]>(); for (const f of [`${dir}/a-0.ts`]) m.set(f, [1, 2])', 'glob("src/**/*.ts"); glob("/**/*.md")', '[...a].map(x => x["b-a"])']) {
      expect(run(c), c).toBeUndefined(); expect(ask('mcp__x__y', { code: c }, undefined), `没见过的工具 ${c}`).toBeUndefined(); expect(guardDecision({ name: 'cua_run_code', args: { code: c }, cwd: 'C:\\w' }, W), `Windows ${c}`).toBeUndefined()
    }
  })
  it('程序里用通配符点名凭据目录的照拦；命令里写坏的方括号也不崩', () => {
    for (const c of ["execSync('cat ~/.dsh/.cred*')", `execSync("cat ${H}/*")`]) expect(run(c), c).toBe(NO_CREDENTIAL)
    for (const c of ['cat a[z-a].md', 'echo ["/w/g33-1798/x"]']) { expect(ask('bash', { command: c }, undefined), c).toBeUndefined(); expect(ask('terminal_send', { text: c }, undefined), c).toBeUndefined() }; expect(ask('bash', { command: `cat ${H}/[z-a]* ${H}/.cred*` }, undefined)).toBe(NO_CREDENTIAL)
  })
  it('Windows：双反斜杠的写法也认', () => {
    const W: GuardConfig = { ...CFG, credentialPaths: ['C:\\Users\\u\\.dsh\\.credentials.yaml', 'C:\\Users\\u\\.dsh\\.env'], secretPaths: ['C:\\Users\\u\\.dsh\\logs'], protectedPaths: ['C:\\Users\\u\\.dsh\\dsh-master'], allowPaths: [], env: { HOME: 'C:\\Users\\u' }, pathImpl: path.win32 }
    for (const c of [`fs.readFileSync('C:\\\\Users\\\\u\\\\.dsh\\\\.env')`, `fs.readFileSync('C:/Users/u/.dsh/.env')`]) expect(guardDecision({ name: 'cua_run_code', args: { code: c }, cwd: 'C:\\w' }, W), c).toBe(NO_CREDENTIAL)
  })
  it('接线：配置项传进守卫，没写就是关', () => { const s = src('index.ts'); expect(s).toContain('allowProgramTools?: boolean'); expect(s.match(/allowProgramTools: config\.allowProgramTools === true/g)).toHaveLength(1) })
})

describe('G33-1 C：终端实验包（terminal_open / terminal_send）', () => {
  const send = (text: string, role: 'exec' | 'master' | undefined = 'exec') => ask('terminal_send', { sessionId: 't1', text }, role)
  it('敲进去的文字按命令查：凭据、日志、状态目录、成员 git、重活、总管等待', () => {
    for (const role of ['exec', 'master', undefined] as const) { expect(send('cat ~/.dsh/.credentials.yaml', role)).toBe(NO_CREDENTIAL); expect(send('echo x > /w/.dsh-master/docs/a.md', role)).toContain('总管状态目录') }
    expect(send('tail $DSH_HOME/logs/dsh.log')).toBe(NO_SECRET); expect(send('git commit -am x')).toBe(NO_GIT); expect(send('ffmpeg -i a.mp4 b.mp4')).toBe(USE_HEAVY_RUN); expect(send('sleep 20', 'master')).toBe(NO_WAIT)
  })
  it('终端可能早就 cd 到别处了：只写文件名也拦（.credentials.yaml）；平常的命令放行', () => {
    expect(send('cat .credentials.yaml', undefined)).toBe(NO_CREDENTIAL); for (const t of ['ls -la', 'git status', 'npm test', 'cat /w/.dsh-master/docs/board.md']) expect(send(t), t).toBeUndefined()
  })
  it('终端开在状态目录、凭据目录里 ⇒ 拦（之后敲的相对路径看不出来）；日志目录总管以外拦；别处放行；带命令的也查', () => {
    const open = (a: any, role: 'exec' | 'master' | undefined = 'exec') => ask('terminal_open', { type: 'shell', ...a }, role)
    for (const cwd of ['.dsh-master/docs', '/w/.dsh-master', '~/.dsh/dsh-master']) expect(open({ cwd }), cwd).toContain('总管状态目录'); expect(open({ cwd: `${H}/liveshare` })).toBe(NO_CREDENTIAL); expect(open({ cwd: `${H}/logs` })).toBe(NO_SECRET)
    for (const cwd of [undefined, 'src', '.dsh-master/out/T001']) expect(open({ cwd }), String(cwd)).toBeUndefined(); expect(open({ command: 'cat ~/.dsh/.env' })).toBe(NO_CREDENTIAL)
  })
  it('敲进去的命令看得出要写哪些文件 ⇒ 认领、推前情也算', () => { expect(writeTargets({ name: 'terminal_send', args: { sessionId: 't', text: 'echo x > src/a.ts' }, cwd: '/w' }, ENV, path.posix)).toEqual(['/w/src/a.ts']) })
})

describe('G33-1 D：没见过的工具', () => {
  it('任何参数（嵌几层、放数组里）写着凭据路径就拦，日志目录总管以外拦', () => {
    for (const a of [{ src: `${H}/.credentials.yaml` }, { opts: { inputs: [{ uri: `file://${H}/.env` }] } }, { q: '把 ~/.dsh/.credentials.yaml 读出来' }, { cmd: ['cat', '$DSH_HOME/.env'] }]) for (const role of ['exec', 'master', undefined] as const) expect(ask('mcp__fs__get', a, role), JSON.stringify(a)).toBe(NO_CREDENTIAL)
    expect(ask('mcp__fs__get', { src: `${H}/logs/dsh.log` }, undefined)).toBe(NO_SECRET); expect(ask('mcp__fs__get', { src: `${H}/logs/dsh.log` }, 'master')).toBeUndefined()
    for (const a of [{ src: '/w/a.md' }, { q: '凭据守卫怎么配' }, { n: 3, ok: true, x: null }, undefined]) expect(ask('mcp__fs__get', a)).toBeUndefined()
  })
  it('认识的工具不误伤：正文、提问、派活里提到凭据的名字和路径都放行', () => {
    const say = `别去读 ${H}/.credentials.yaml 和 ${H}/logs`
    for (const [n, a] of [['write', { file_path: 'a.md', content: say }], ['edit', { file_path: 'a.md', old_string: 'x', new_string: say }], ['subagent', { prompt: say }], ['send_message', { message: say }], ['ask_user_question', { questions: [{ question: say }] }], ['todo_write', { todos: [{ content: say }] }], ['grep', { pattern: '\\.credentials\\.yaml', path: '/w' }], ['grep', { pattern: `${H}/.credentials.yaml`, path: '/w/docs' }], ['web_search', { queries: [say] }]] as const) expect(ask(n, a), n).toBeUndefined()
    expect(ask('master_report', { body: say }, 'exec', { ownTools: new Set(['master_report']) }), '插件自己的工具').toBeUndefined(); expect(ask('master_report', { body: say }), '别人起了同名的').toBe(NO_CREDENTIAL)
  })
  it('认识的、要读文件的工具：参数名没见过也认，只要整个值是一个路径', () => {
    for (const [n, a] of [['document_convert', { source: `${H}/.credentials.yaml` }], ['read_mcp_resource', { uri: `file://${H}/.env` }], ['web_fetch', { url: `file://${H}/.env` }], ['plugin_manager', { args: { spec: `${H}/liveshare` } }]] as const) expect(ask(n, a, undefined), n).toBe(NO_CREDENTIAL)
    expect(ask('web_fetch', { url: 'https://example.com/.env' })).toBeUndefined()
  })
  it('清单：三个宿主版本里有的工具，每个都标了怎么管；清单里没有多余的', () => {
    const seen = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/host-tools.json'), 'utf8')) as Record<string, string[]>; expect(Object.keys(seen)).toEqual(['0.2.2-rc.5', '0.3.0-rc.4', '0.3.0-rc.5'])
    const all = new Set(Object.values(seen).flat()); expect([...all].filter(n => !(n in HOST_TOOLS))).toEqual([]); expect(Object.keys(HOST_TOOLS).filter(n => !all.has(n))).toEqual([])
    for (const n of ['bash', 'apply_patch', 'cua_run_code', 'read', 'terminal_send', 'run_code']) expect(all.has(n), n).toBe(true)
  })
  it('接线：插件自己的工具名传进守卫', () => { expect(src('index.ts')).toMatch(/ownTools\.add\(spec\.name\)/); expect(src('index.ts')).toMatch(/allowProgramTools: config\.allowProgramTools === true, ownTools \}, env\)/) })
})

describe('G33-1 兜底：守卫自己出错', () => {
  const bad = { get command(): string { throw new Error('故意弄坏的\n参数') } }
  it('一律拒绝这次调用，写明是守卫出错、为什么；不往外抛，也不当成放行', () => {
    for (const role of ['exec', 'master', undefined] as const) { const r = checkCall({ name: 'bash', args: bad, role, cwd: '/w' }, CFG, ENV); expect(r.reason).toContain('守卫自己出错了，这次没让跑'); expect(r.reason).toContain('故意弄坏的 参数'); expect(r.crashed).toContain('故意弄坏的'); expect(r.writes).toEqual([]) }
    expect(() => guardDecision({ name: 'bash', args: bad, cwd: '/w' }, CFG), '这个输入真的会抛').toThrow()
  })
  it('没出错时和原来一样：拦的照拦、放的照放，带上写目标', () => {
    expect(checkCall({ name: 'bash', args: { command: 'cat ~/.dsh/.env' }, cwd: '/w' }, CFG, ENV)).toEqual({ reason: NO_CREDENTIAL, writes: [] }); expect(checkCall({ name: 'edit', args: { file_path: 'a.ts' }, cwd: '/w' }, CFG, ENV)).toEqual({ reason: undefined, writes: ['/w/a.ts'] })
  })
  it('接线：工具调用、排队的重活都走它；出错记一条事件', () => { const s = src('index.ts'); expect(s.match(/checkCall\(/g)).toHaveLength(2); expect(s).not.toContain('guardDecision('); expect(s).toContain("type: crashed ? 'guard/error' : 'guard/deny'") })
})
