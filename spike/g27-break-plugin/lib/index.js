// G27 e2e 用：让某个会话「停不掉」（宿主的 cancel 换成抛错），再换回来。只装进沙盒。
export const name = 'g27-break'
export const inject = ['webServer', 'agents']
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/g27-break', auth: 'anonymous', handler: (req, res) => {
    const u = new URL(req.url, 'http://x'); const a = ctx.agents.get(u.searchParams.get('id')); let v = { ok: !!a }
    if (a && u.searchParams.get('on') === '1') a.cancel = () => { throw new Error('G27 故障注入：宿主不让停') }
    else if (a) delete a.cancel
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v))
  } }))
}
