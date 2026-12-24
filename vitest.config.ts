import { defineConfig } from 'vitest/config'
// 2026-12-25（0.3.0）：只在 Windows 上把单条时限从 5 秒放到 20 秒。几乎每条单测都新建一个数据库，建库要提交 11 次（0.2.7 是 6 次），
// 条数也从 639 涨到 847；Windows 的 CI 机器写盘慢，几个进程一起跑就排队，每次随机几条超过 5 秒（总用时 72–87 秒 → 110–155 秒）。
// 20 秒还超时就是真有问题，别再放宽。下一版把几次升级并成一次提交以后，收回到 5 秒。
export default defineConfig({ test: { include: ['packages/*/test/**/*.test.ts'], pool: 'forks', testTimeout: process.platform === 'win32' ? 20_000 : 5_000 } })
