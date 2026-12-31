# Changelog

Earlier versions (0.1.0 – 0.2.3): see the notes on each [GitHub Release](https://github.com/ZhuFrank/dsh-master-plugin/releases).

## 0.3.1

### Added
- **Works with DSH 0.4.x** as well as 0.2.x and 0.3.x, from one package. DSH 0.4.0 refused to install or load 0.3.0.
  DSH 0.4.x itself is still a pre-release; DSH 0.4.1 has not been tested.

### Fixed
- **Files open from the board on DSH 0.4.0.** The preview now gets an absolute path; with the relative one the side panel
  stayed empty, without an error.
- After "stop everything", a background command that finished while everything was stopped now reports to the session
  that ran it when you press continue, and the list shown before you continue mentions it. Until now a member that was
  idle when you pressed stop only heard about it the next time someone spoke to it. Not specific to DSH 0.4.0.

### Good to know
- No database changes. Upgrade the plugin first, then DSH; the other order keeps your data too.
- Once DSH 0.4.x has been opened, going back to DSH 0.3.x leaves the workspace list empty. See the README.

## 0.3.0

### Added
- **Works with DSH 0.3.x** as well as 0.2.x, from one package. DSH 0.3.0 itself is still a pre-release.
- **Stop everything / continue**: one red button interrupts the master, its members and their subagents; no model is called
  until you press continue, also across DSH restarts. The confirmation says which project stops and which keep running.
- **"Needs you" cards**: a recommended option, your own answer (Enter while an input method is composing does not send),
  and 10 seconds to undo before the answer goes out. New setting `askUndoMs` (default `10000`; `0` sends at once).
  An answer that DSH dropped because it was closed before the session read it is sent again on the next start.
- **`master_ask_withdraw`**, and `recommend` / `replaces` on `master_ask_user`.
- **Notifications without the board open**, for all projects at once, with a total next to the left-hand entry.
- **Dreaming (memory clean-up)**, off by default because it costs model tokens. When on, at most once a day it sends the
  project's memories and recent dev log entries (at most 40,000 characters, no conversations) to a model, which suggests
  merging, shortening or marking memories outdated. Applied only after you click, with a backup and one-step undo. The
  cost of each run is shown and counted in the project total. If it wants to mark more than half of what it read as
  outdated, those boxes start unticked.
- An answer that could not be delivered is marked "还没送到" (not delivered yet) on the board and retried with growing
  pauses; if the member's session was deleted, the answer goes to the master instead.

### Changed
- **The board loads faster in projects with many tasks**: looking up a task's events now uses an index.
- `master_ask_user` says what to put in `task` when no task exists yet, and the error suggests a free number.
- When a master turn touches several tasks equally, the turn is filed under the one that came first.
- The project database goes to version 11 and the memory database to version 2. The plugin saves full copies first
  (`master.db.pre-v11.bak`, `memory.db.pre-v2.bak`), and older plugin versions can still open the upgraded databases.
  Press "continue" before going back to 0.2.7 if a project is stopped.

### Fixed
- **Reports no longer open one turn each after the master was busy.** They showed up as "queued messages" and DSH's
  busy-send setting could not change that. They now join the turn the master is in. Same for idle and due reminders,
  patrol findings and the end of its own heavy jobs. What it had not read when DSH closed is delivered again, once.
- **The guard covers the new tools in DSH 0.3.x.** `apply_patch` (given to members by default) went past the state-folder,
  credential and claimed-file checks, because its paths are inside the patch text. Tools
  that run their own programs (computer use `cua_run_code`, on by default in DSH 0.3.0, plus `run_code` and `workflow`)
  are now refused to the master and members unless you set `allowProgramTools: true`. Text typed into terminals and tools
  the plugin has never seen are checked too.
- A command with a malformed bracket range (`cat a[z-a].md`) no longer makes the guard itself fail the call.
- "Only what needs me" counts questions whose task does not exist yet, like the status bar does.
- **Board buttons no longer fail behind a reverse proxy that writes the default port into `Host`** (`example.com:443`
  over https, `example.com:80` over http). They answered "origin 不是本服务". Other ports, other hosts and cross-site
  requests are still refused.
- **The README now explains how to upgrade**: `dsh plugin --profile web add dsh-master@latest`, then restart `dsh web`.
  Without `@latest` an installed older version stays as it is.

## 0.2.7

Thanks to [nimeizina](https://github.com/nimeizina) for [issue #4](https://github.com/ZhuFrank/dsh-master-plugin/issues/4):
a 90-minute planning task cost ¥53.84, almost all of it in members, while neither the master nor the user could see a
price or a running total. The report came with per-session data and a proposed fix, which this release follows.

### Added
- **What it costs is visible** ([#4](https://github.com/ZhuFrank/dsh-master-plugin/issues/4)). DSH records the tokens of
  every call (uncached input, cache reads, cache writes, output) but no prices. New setting `pricing` (per million tokens,
  `currency` default `¥`), or a `price` on each entry of `memberModels.allowed`:
  - `master_sessions` gives each session's `usage` (calls, tokens, and `cost` for models with a price) and a project total
    `spent`. Models without a price are listed in `unpriced` and count tokens only.
  - `master_models` gives each priced model `perCall` (an estimate for a typical call: 20k uncached input + 130k cache
    reads + 2k output, from the numbers in #4) and names the `cheapest` usable one.
  - The board shows "spent about ¥…" at the top and a usage line on every card in **Sessions & models**, plus the total.
  - Usage is read from the session records incrementally (only new entries each time), read-only.
  - The master's instructions gained a cost section: compare `perCall` before picking (a "heavy" task usually just means a
    lot to read, which is a job for a cheap model), estimate before a big assignment and ask the user first if it looks
    expensive, keep one model per member and task (switching throws the cache away), point members at line ranges instead
    of whole files, and report the real numbers from `master_sessions`.
- Not in this release: a hard budget per task (the optional fourth point of #4).

### Fixed (correction)
- **The place to allow models for the master was written wrong.** 0.2.5 and 0.2.6 said "DSH **Settings → Subagent →
  model selection**" in the README, this changelog, the master's instructions, the `master_models` hint and its error
  message. DSH 0.2.2 has no such place. It is in the sidebar under **Plugins** → **Built-in plugin settings** →
  **Subagent** → **Model selection**: turn on "Allow agents to choose models for Subagents", tick at least one model and
  save. All of those texts now say so (one shared text, pinned by a test). The 0.2.5 entry below is left as written.

### Changed
- **Each member's model is on the board's front page.** The member chips at the top of the board now show the model each
  member really uses, as a drop-down: pick another one to switch that session only. Before, the drop-down was only in the
  Sessions view, which was easy to miss.
- **"Sessions" (会话) is now "Sessions & models" (会话与模型)** and works like the other view buttons: clicking it again keeps you there
  (it used to toggle back to the task list). Go back with **Last 7 days** (近 7 天).
- **The Sessions & models view says what the master may pick.** A line at the top lists the models the master may give
  members and where the list comes from (plugin setting or DSH's subagent setting, which also limits DSH subagents). With
  no list it says what that means (members use DSH's default model; you can still switch any session) and how to allow
  some.
- **Opening a project tells the master the model situation and to wait.** The opening notice now lists the models the
  master may pick, or explains how to allow some; the master mentions it once at the first assignment if the list is
  empty. It also asks the master to only introduce itself in that first turn and wait for your task, instead of creating
  members or starting on files already in the folder.

## 0.2.6

Thanks to [specteryang](https://github.com/specteryang) for reporting the problem below in
[issue #1](https://github.com/ZhuFrank/dsh-master-plugin/issues/1), with the root cause and a way to reproduce it.

### Fixed
- **dsh-master no longer refuses to start because an unrelated process got the old pid** ([#1](https://github.com/ZhuFrank/dsh-master-plugin/issues/1)).
  When DSH exits without a normal shutdown (crash, killed, power loss), the plugin's lock `$DSH_HOME/dsh-master/.lock` stays on
  disk. Up to 0.2.5 the plugin only asked "is that pid alive?", so once any other process got the same pid, dsh-master refused
  to activate: every `master_*` tool became "unknown tool", the board disappeared and the reason was one line in the host log.
  The lock now also records when its owner process started and the boot time. When the pid in the lock is alive and is not
  this process, the plugin checks whether it is really the owner: a lock written before this boot is stale; otherwise the
  process's start time is compared with the lock (`ps` on macOS, `/proc` on Linux, `Get-Process` on Windows; only on a
  conflict). A process that started after the lock was written cannot be its owner. Locks written by 0.2.4 / 0.2.5 are
  recognized the same way, so you don't need to delete the file by hand after upgrading. Takeovers are recorded as
  `state/lock-takeover` events.

### Changed
- **When the state folder really is in use, the plugin says so instead of disappearing.** If another live DSH holds the lock,
  or the owner's start time cannot be read (so the plugin can't be sure), dsh-master starts in a reduced mode: the board
  shows who holds the lock and a **Take over** button (asks for confirmation, removes only the lock it showed you, then
  reloads the plugin), the `master_*` tools answer with the same explanation, and the host log has it as an error.
  Two profiles that load dsh-master at the same time still need separate `stateDir`s.

## 0.2.5

The idea and the first implementation of the per-member model, and the three fixes below, came from
[YIXINMING](https://github.com/YIXINMING) in [PR #2](https://github.com/ZhuFrank/dsh-master-plugin/pull/2). Thank you!
We reviewed it on real DSH hosts and finished it in the same pull request (see "Review follow-ups").

### Added
- **The master picks a model per member.** `master_spawn` takes an optional `model` (`provider/model`, or a model name
  that appears only once in the list), and the new `master_models` tool lists what the master may choose from:
  1. the plugin setting `memberModels.allowed` (`[{ provider, model, note? }]`, the note is for the master, e.g.
     "expensive, reviews only"), if you set it;
  2. otherwise the models you ticked under DSH **Settings → Subagent → model selection**.
  With neither, the master cannot pick and every member uses DSH's default model. The master is told to stay on the
  default unless the work clearly needs another model. A model outside the list is refused and the allowed ones are named.
  **Without `model` a member uses DSH's default model** (not the master's current model).
- **`master_set_model`** changes the model of an existing member (same list). If the member is running, the next step
  already uses the new model and the prompt cache is lost once; the tool says so.
- **Board → Sessions shows each session's model and lets you change it.** The line shows the model the session really
  uses (read from DSH, so a change made inside the session shows up too). The drop-down lists every model DSH can use
  right now, the master's list first. Your choice is not limited to the master's list, and the master is told to keep it.
- `master_sessions` shows each member's actual model; every change is recorded as a `session/model` event (who, from, to).

Every selection uses `agent.model.select()` and changes **only that session**. `sessionController.selectModel()` (what
the model picker in DSH uses) is avoided on purpose: it also saves the choice as your **global** default model.

### Changed
- **`sessionModel` no longer changes your global default model** (DSH 0.2.2 and later). Up to 0.2.4 the plugin applied
  it with `selectModel`, so configuring `sessionModel` replaced your default model at start-up. On DSH 0.2.1, which has
  no per-session selection, it still does (see Known issues in the README).
- **The state-folder guard no longer refuses commands because of an unrelated folder of the same name.** With a
  variable in the command (`$port=3090; Invoke-RestMethod "http://127.0.0.1:$port/api/dsh-master/sessions"`), the
  `/api/dsh-master` route was treated as the state folder. The guard now only matches the parent folder name together
  with the target name, or a path assembled at run time. Writing into the state folder, and paths built from variables,
  are still refused.

### Fixed
- **A member's report no longer moves a task's gate backwards.** A member that reported an *older* gate (finishing the
  previous one, or naming the wrong one) moved the task back to it, so the board showed the wrong current gate and the
  next `master_review` was recorded against it. A report can still move the gate forward; the gate it names is still
  recorded in the event.
- **Patrol reports a task that has waited too long for a review.** A member that reported "ready" and then waited was
  never seen as stalled (one task collected 39 "ready" reports and 0 reviews). Patrol now reports a task that has been
  waiting for a review for `patrol.reviewStallMs` (default 45 minutes; `0` turns it off). It stays quiet while the task
  has an open "needs you" question, since the master is then waiting for you, not forgetting.

### Review follow-ups (on top of PR #2)
- `master_models` failed on every DSH version (0.2.1-rc.5, 0.2.2-rc.4, 0.2.2-rc.5) with `INVALID_TOOL_OUTPUT: value is
  not lossless JSON`: a model without a description produced an `undefined` field. Tool output now drops `undefined`
  fields for every tool.
- On DSH 0.2.1 (no `agent.model`), `master_spawn` with `model` threw after the session was created, left the chosen
  model in the roster while the member ran on the default one, and skipped the member's permission preset. Now the
  request is refused **before** anything is created, with a hint to upgrade to DSH 0.2.2; the permission preset is
  applied before the model.
- A model is checked against DSH's model catalog before it is selected, so a removed provider is refused at once
  instead of failing on the member's next request.
- The list is read from the `subagentModelSelection` service, falling back to the settings table.
- Tests: unit tests for the host adapter and the board; a real-host end-to-end test (`e2e/g19-model.e2e.test.ts`) on
  DSH 0.2.1-rc.5, 0.2.2-rc.4 and 0.2.2-rc.5 that checks the model DSH really uses and that the global default stays.

### Unchanged
- No database migration.
- A member's own subagents still choose their models through DSH's subagent setting, not this plugin.

## 0.2.4

### Security
- **No session can read DSH's credential files any more.** `$DSH_HOME/.credentials.yaml` holds your model API keys and the
  signing key of the web login cookie (with it, a session could sign its own login cookie and call the DSH API). Up to
  0.2.3 any session could read it — members, masters, subagents and ordinary sessions — because the guard only protected
  `$DSH_HOME/logs`. Now `$DSH_HOME/.credentials.yaml`, `$DSH_HOME/.env` and `$DSH_HOME/liveshare/` are refused for every
  session, the master included (it never needs a key). Covered: the `read` / `grep` tools and other tools' path
  arguments, bash and PowerShell (absolute paths, `$DSH_HOME` / `$env:DSH_HOME` / `~`, `cd` or `workdir` followed by a
  relative path, wildcards, `Join-Path`, `.NET` reads, `cmd /c type`, `python -c "open(…)"`), recursive reads or copies of
  `$DSH_HOME` itself (`grep -r`, `rg`, `tar`, `cp -r`, `find -exec`, `Select-String`, `Compress-Archive` …), and
  `heavy_run`. Subagents opened by a member go through the same guard. Writes are refused too.
- New setting `credentialPaths` adds more files or folders to that list (for example if you moved the credentials file).
- The guard is a speed bump, not isolation; what it cannot see is listed under *Known issues* in the README.

### Unchanged
- `$DSH_HOME/logs` is still readable by the master only (`secretPaths`).
- No database migration. Works with DSH 0.2.1 and 0.2.2.

---

# 更新记录

更早的版本（0.1.0 – 0.2.3）：见各个 [GitHub Release](https://github.com/ZhuFrank/dsh-master-plugin/releases) 的说明。

## 未发布（支持 DSH 0.3.0 那一版的再下一版）

### 新增
- **全部停下 / 继续**：一个红色按钮，中断总管、成员和它们开的子代理；点「继续」之前一次模型都不调，重启 DSH 也一样。确认框写明停的是哪个项目、哪些项目照常跑。
- **「等你定」卡片**：标出总管推荐哪个；能自己写答案（输入法选词时按回车不会发出去）；选了以后 10 秒才发，这段时间可以撤回。新配置 `askUndoMs`（默认 `10000`，`0` = 马上发）。
  答案发出去了、对方还没读 DSH 就关了的，下次打开会补发。
- 总管新工具 **`master_ask_withdraw`**；`master_ask_user` 多了 `recommend`、`replaces`。
- **看板没开着也能通知**，所有项目一起管；左侧「总管看板」旁边显示一共几件。
- **做梦（整理记忆）**，默认关：建议合并、缩短、标过时，你点了才改，改前备份、能撤销最近一次。每次花多少写明，并算进项目合计。
- 答案没送到的，看板写明「还没送到」，隔一会儿再试，越等越久；成员的会话已经删掉的，改交给总管。

### 改了
- 状态库升到第 10 版，记忆库升到第 2 版；升级前插件会各留一份完整备份（`master.db.pre-v10.bak`、`memory.db.pre-v2.bak`），旧版插件也还能打开升级后的库。

### 修了
- 「只看等我」的数把还没建任务的提问也算进去，和状态栏对得上。

## 未发布（下一版，支持 DSH 0.3.0）

### 新增
- **支持 DSH 0.3.x**，同一个包也照样支持 0.2.x。

### 改了
- **任务多的项目，看板刷新更快。** 以前每次刷新，查每个任务的事件都要把整张事件表读一遍，现在走索引。状态库升到第 7 版；升级前插件会先留一份完整备份（`master.db.pre-v7.bak`），旧版插件也还能打开升级后的库。

### 修了
- **反向代理把默认端口写进 `Host` 时，看板按钮不再报错**（https 的 `example.com:443`、http 的 `example.com:80`）。以前会回「origin 不是本服务」。别的端口、别的主机、跨站请求照样拒绝。
- **README 写清楚了怎么升级**：`dsh plugin --profile web add dsh-master@latest`，然后重启 `dsh web`。不写 `@latest`，已经装着的旧版不会变。

## 0.2.7

感谢 [nimeizina](https://github.com/nimeizina) 提的 [issue #4](https://github.com/ZhuFrank/dsh-master-plugin/issues/4)：
一个 90 分钟的方案任务花了 ¥53.84，几乎全花在成员身上，而总管和用户都看不到价格，也看不到累计。报告里附了每个会话的数据和改法，这一版照着做了。

### 新增
- **花了多少钱看得见**（[#4](https://github.com/ZhuFrank/dsh-master-plugin/issues/4)）。DSH 记下每次调用的 token（没命中缓存的输入、缓存读、缓存写、输出），但没有价格。新配置
  `pricing`（每百万 token，`currency` 默认 `¥`），或者在 `memberModels.allowed` 每条里写 `price`：
  - `master_sessions` 给每个会话的 `usage`（调用次数、各类 token，配了价的模型还有 `cost`）和项目合计 `spent`。没配价的模型列在 `unpriced` 里，只计 token。
  - `master_models` 给配了价的模型 `perCall`（一次典型调用的估算：2 万没命中缓存的输入 + 13 万缓存读 + 2 千输出，取自 #4 的数据），并给出现在能用的里最便宜的 `cheapest`。
  - 看板顶上显示「已花约 ¥…」，「会话与模型」页每张卡片一行用量，外加项目合计。
  - 用量从会话记录里按增量读（每次只读新增的），只读不写。
  - 总管守则加了「成本」一节：挑模型先比 `perCall`（「活重」多半只是要读的多，正该用便宜模型）；派大活先算账，估出来贵就先问用户；一个成员一件活一个模型跑到底（换模型缓存全作废）；让成员读到行段而不是整个文件；花了多少照 `master_sessions` 的数说。
- 这一版没做：按任务设预算硬上限（#4 里可选的第 4 条）。

### 更正
- **授权总管挑模型的位置写错了。** 0.2.5、0.2.6 在 README、本更新记录、总管守则、`master_models` 的提示和报错里都写「DSH
  **设置 → 子智能体 → 模型选择**」，DSH 0.2.2 里没有这个位置。实际在侧栏 **插件** → **内置插件配置** → **子智能体** →
  **模型选择**：打开「允许 Agent 为子智能体选择模型」，至少勾一个，点保存。这些地方现在都改成这个位置（只写一份，单测钉住）。
  下面 0.2.5 的条目保留原样。

### 改了
- **每个成员在用的模型放到了看板首页。** 看板顶部的成员小卡旁边直接显示它在用的模型，是个下拉：选别的就换，只改这个会话。
  以前下拉只在「会话」页里，很难找到。
- **「会话」改名「会话与模型」**，和其他视图按钮一样：再点一次还停在这页（以前会切回任务列表）。回任务列表点「近 7 天」。
- **「会话与模型」页顶上写着总管能挑哪些模型。** 列出总管能给成员挑的模型和来源（插件配置，或 DSH 子智能体设置；后者也会限制
  DSH 子智能体自己选模型）。没有清单时说明这意味着什么（成员都用 DSH 默认模型；你照样能给任何会话换），以及怎么开。
- **开张时告诉总管模型情况，并让它先等派活。** 开张通知里列出总管能挑的模型，没有就说明怎么开；清单为空时，总管第一次派活提一次。
  通知还要求总管开张这一轮只报到、等你派活，不自己建成员，也不去处理目录里已有的文件。

## 0.2.6

感谢 [specteryang](https://github.com/specteryang) 在 [issue #1](https://github.com/ZhuFrank/dsh-master-plugin/issues/1)
里报告了下面这个问题，还给出了根因和复现方法。

### 修复
- **不会再因为旧 pid 被一个无关进程用上就拒绝启动**（[#1](https://github.com/ZhuFrank/dsh-master-plugin/issues/1)）。
  DSH 没走正常停机（崩溃、被强杀、断电）时，插件的锁 `$DSH_HOME/dsh-master/.lock` 会留在盘上。0.2.5 及以前只问「这个 pid 活着吗」，
  所以只要别的进程用上了同一个 pid，dsh-master 就拒绝激活：`master_*` 全部变成 unknown tool，看板消失，原因只在宿主日志里一行。
  现在锁里还记持锁进程的启动时间和开机时间。锁里的 pid 活着、又不是本进程时，核一下它是不是真的持锁者：锁写在本次开机之前 ⇒ 陈旧；
  否则比较那个进程的启动时间（macOS 用 `ps`，Linux 读 `/proc`，Windows 用 `Get-Process`；只在冲突时查）——启动晚于写锁时间的进程不可能是持锁者。
  0.2.4 / 0.2.5 写的旧锁也这样识别，升级后不用手动删。接管会记一条 `state/lock-takeover` 事件。

### 改了
- **状态目录真被占着时，插件会说清楚，而不是悄悄消失。** 另一个活着的 DSH 持着锁，或者查不到持锁进程的启动时间（没法确认）时，
  dsh-master 以降级模式启动：看板写明锁被谁占着，给一个「接管」按钮（要二次确认，只删当时给你看的那一把锁，然后重新加载插件）；
  `master_*` 工具回同样的说明；宿主日志按错误级别写。两个 profile 要同时加载 dsh-master，仍然要各配一个 `stateDir`。

## 0.2.5

「给每个成员挑模型」的思路和第一版实现，以及下面三处修复，来自 [YIXINMING](https://github.com/YIXINMING) 的
[PR #2](https://github.com/ZhuFrank/dsh-master-plugin/pull/2)，谢谢！我们在真的 DSH 上审查后，在同一个 PR 里补齐了（见「审查后补的」）。

### 新增
- **总管给每个成员挑模型。** `master_spawn` 多一个可选参数 `model`（`provider/model`，或在清单里只出现一次的模型名）；
  新工具 `master_models` 列出总管能挑的模型：
  1. 插件配置 `memberModels.allowed`（`[{ provider, model, note? }]`，note 写给总管看，比如「贵，只给验收用」），写了就用它；
  2. 没写就用 DSH **设置 → 子智能体 → 模型选择** 里勾的那些。
  两样都没有，总管就不能挑，成员都用 DSH 的默认模型。守则里写了：默认就用默认模型，活明显需要时才挑别的。
  挑清单外的会被拒并列出可选的。**不写 `model` 就用 DSH 的默认模型**（不是总管当前的模型）。
- **`master_set_model`** 给已有成员换模型（同一份清单）。成员正在跑时，下一步就用新模型，提示缓存会掉一次，工具结果里会说明。
- **看板「会话」页显示每个会话的模型，可以直接换。** 显示的是 DSH 里这个会话实际在用的模型（在会话里手动换过也准）。
  下拉列出 DSH 现在能用的全部模型，总管清单里的排前面。你选的不受总管清单限制，总管也会被告知以你选的为准。
- `master_sessions` 显示每个成员实际在用的模型；每次换模型记一条 `session/model` 事件（谁换的、从哪个换到哪个）。

选模型一律用 `agent.model.select()`，**只改那一个会话**。故意不用 `sessionController.selectModel()`（DSH 界面上的模型下拉用的就是它）：
它还会把这次选择存成你的**全局默认模型**。

### 改动
- **`sessionModel` 不再改你的全局默认模型**（DSH 0.2.2 起）。0.2.4 及以前插件用 `selectModel` 设它，配了 `sessionModel`
  的话，插件一启动你的默认模型就被换掉了。DSH 0.2.1 没有单独给会话选模型的接口，那里照旧会改（README 已知问题里写了）。
- **守卫不再因为「同名的别的目录」拦命令。** 命令里有变量时（`$port=3090; Invoke-RestMethod "http://127.0.0.1:$port/api/dsh-master/sessions"`），
  `/api/dsh-master` 这个接口路径会被当成状态目录拦下。现在只认「上级目录名 + 目标名」这一对，或者运行时拼出来的路径。
  往状态目录里写、用变量拼出来的路径，照旧拦。

### 修好
- **成员回报不会再把任务的闸门拉回去。** 成员回报旧闸门（补做上一闸、报错了）时任务会退回那一闸：看板显示的当前闸门是错的，
  下一次 `master_review` 也会记到错的闸门上。回报仍然可以把闸门往后推；回报里写的闸门照样记进事件。
- **巡检会报「任务等验收太久」。** 成员报完「就绪」就等着，以前不算停滞（实测一件任务收了 39 次「就绪」、0 次验收）。
  现在任务等验收超过 `patrol.reviewStallMs`（默认 45 分钟，`0` 关掉）就报出来；任务挂着没答的「等你定」时不报，
  那时总管是在等你拍板，不是忘了验收。

### 审查后补的（在 PR #2 基础上）
- `master_models` 在每个 DSH 版本上都报错（0.2.1-rc.5、0.2.2-rc.4、0.2.2-rc.5：`INVALID_TOOL_OUTPUT: value is not lossless JSON`）：
  模型没写描述时会带出 `undefined` 字段。现在所有工具的输出都会去掉 `undefined` 字段。
- DSH 0.2.1（没有 `agent.model`）上带 `model` 建成员：会话建好之后才报错，花名册里记着指定的模型、成员实际跑的是默认模型，
  而且成员的权限预设没设上。现在在建任何东西**之前**就拒绝，提示升级到 DSH 0.2.2；权限预设先于模型设置。
- 选模型之前先核 DSH 的模型目录：提供方删了的模型当场拒绝，不会等成员下一次请求才报错。
- 授权清单优先读 `subagentModelSelection` 服务，读不到再读设置表。
- 测试：宿主适配层和看板的单测；真宿主端到端测试 `e2e/g19-model.e2e.test.ts` 在 DSH 0.2.1-rc.5、0.2.2-rc.4、0.2.2-rc.5 上核
  DSH 里实际用的模型、全局默认模型不变。

### 没变的
- 不用迁移数据库。
- 成员自己开的子代理仍然按 DSH 的子智能体设置选模型，不归这个插件管。

## 0.2.4

### 安全
- **任何会话都读不到 DSH 的凭据文件了。** `$DSH_HOME/.credentials.yaml` 里存着模型 API key 和网页登录 cookie 的签名密钥（拿到它就能自己签出登录 cookie、直接调 DSH 接口）。0.2.3 及以前守卫只管 `$DSH_HOME/logs`，成员、总管、子代理、普通会话都能读这个文件。现在 `$DSH_HOME/.credentials.yaml`、`$DSH_HOME/.env`、`$DSH_HOME/liveshare/` 对所有会话都拦，总管也不例外（它用不着 key）。覆盖：`read` / `grep` 工具和其他工具的路径参数；bash 和 PowerShell（绝对路径、`$DSH_HOME` / `$env:DSH_HOME` / `~`、先 `cd` 或用 `workdir` 再写相对路径、通配符、`Join-Path`、.NET 读法、`cmd /c type`、`python -c "open(…)"`）；对 `$DSH_HOME` 本身的递归读或复制（`grep -r`、`rg`、`tar`、`cp -r`、`find -exec`、`Select-String`、`Compress-Archive` 等）；`heavy_run`。成员开的子代理走同一个守卫。写也一样拦。
- 新配置 `credentialPaths`：往名单里再加文件或目录（比如改过凭据文件的位置）。
- 守卫只是减速带，不是隔离；看不出来的写法列在 README 的「已知问题」里。

### 没变的
- `$DSH_HOME/logs` 仍然只有总管能读（`secretPaths`）。
- 不用迁移数据库。支持 DSH 0.2.1 和 0.2.2。
