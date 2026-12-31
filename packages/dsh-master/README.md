# dsh-master

**English** · [中文](https://github.com/ZhuFrank/dsh-master-plugin/blob/main/README.zh-CN.md)

**A project lead for DeepSeek Harness.** Open a session in a project folder with the *dsh-master 总管* preset, and that session becomes the folder's **master**. It breaks your requests into tasks, hands them to **member sessions**, collects their structured reports, and stops at every **gate** until the work has been checked. It runs as a plain DSH plugin bundle. There is no external service and no cloud component, and its state lives on your own machine.

![The dsh-master board: what needs you, a question with clickable answers, finished work (demo project, mock model)](https://raw.githubusercontent.com/ZhuFrank/dsh-master-plugin/main/docs/images/board.png)

> Status: early. From 0.3.1 one package works with DSH 0.2.x, 0.3.x and 0.4.x. **DSH 0.3.x and 0.4.x themselves are still pre-releases** (rc); if they change something, the plugin will follow with another release. The full test suite passed on DSH `0.4.0-rc.2`, `0.3.0-rc.5` and `0.2.2-rc.5`, and the main tests on `0.4.0-rc.1` and `0.2.1-rc.5`; see [Requirements](#requirements). From 0.2.2 it also works in the official DeepSeek Harness desktop app (0.3.1 was tested on desktop `0.4.0-rc.2`, macOS). From 0.2.3 it also runs on Windows (tested on Windows 11 with DSH `0.2.2-rc.5`, both `dsh web` and the desktop app). On DSH 0.2.2 the host's "read before write" file guard is off by default (see [Requirements](#requirements)). The UI, the role prompts and the tool descriptions are in Chinese, and timestamps are shown in China Standard Time (UTC+8).

## Why

A single DSH session works well for a single task. Once you have several streams of work going in parallel, you become the scheduler: you switch sessions, remember who was doing what, re-read logs to see whether anything stalled, and keep it all in your head. dsh-master moves that bookkeeping into the plugin:

- **One master per project.** The master talks to you and coordinates. Members do the work, each in its own context, and report back to the master rather than to you.
- **Gates instead of "trust me, it's done".** Heavy tasks get a written task spec with acceptance criteria. A member that reaches a gate reports *ready* and stops. The master reviews the products itself, and records a pass or a send-back.
- **Memory that is actually consulted.** Every change gets a devlog entry with tags. Before a member touches a file or topic that has history, the plugin pushes the relevant past entries into its context.
- **A board you can glance at.** It is a native DSH side panel: what needs you, what is in progress, what finished. You can open every task's timeline, products and Q&A. It also works on a phone through dsh-pocket.

## Features

| | |
|---|---|
| **Project-based masters** | Starting a session with the *dsh-master 总管* preset in a folder registers that folder as a project. Each project has its own master, members, database, task specs, handbooks and devlog. The master's preset has no write/edit tools: it dispatches and reviews, and leaves the editing to members. |
| **Structured dispatch & reports** | `master_dispatch`, `master_send`, `master_spawn` and `master_close` handle the master's side; `master_report` (progress / waiting / blocked / failed / ready / done) handles the member's. Messages go straight to the target agent under the plugin's own message source. They never pose as user messages. They are de-duplicated and retried with backoff, and pending deliveries survive a restart. |
| **A model per member** *(0.2.5)* | `master_spawn` takes an optional `model` and `master_models` lists what the master may pick from: the plugin setting `memberModels.allowed`, or else the models you ticked in DSH's sidebar under **Plugins** → **Built-in plugin settings** → **Subagent** → **Model selection** (turn on "Allow agents to choose models for Subagents", then tick them). `master_set_model` changes an existing member's model. At the top of the board each member shows the model it really uses, with a drop-down to change it; the **Sessions & models** view lists every session's model and says which models the master may pick and how to allow some (0.2.7). A choice applies to that session only; your global default model is not touched. Without `model` a member uses DSH's default model. Needs DSH 0.2.2 or later. |
| **See what it costs** *(0.2.7)* | DSH records the tokens of every call (uncached input, cache reads, cache writes, output); put the prices in the plugin settings and the plugin turns them into money. `master_sessions` gives each session's usage and cost plus a project total; the board shows "spent about ¥…" at the top and a usage line on every card in **Sessions & models**. `master_models` gives each model's cost for a typical call and the cheapest one; the master's instructions gained a cost section: estimate before a big assignment and ask you first if it looks expensive. Models without a price show tokens only, never a guessed amount. |
| **Gates & reviews** | Heavy tasks need a task spec first (`task_spec_write`): goal, deliverables, acceptance criteria, red lines, expected duration. Gates appear on the board, and `master_review` records each pass or send-back on the timeline. |
| **Ask the user, on the board** | Members cannot interrupt you. When a decision is yours, the master asks through `master_ask_user`. The question shows up as a "needs you" card with clickable options, and your answer is relayed back. *(0.3.0)* The card marks the option the master recommends and lets you type your own answer. Your choice is kept for **10 seconds before it is sent, so you can undo it**; closing the page or restarting DSH neither loses it nor sends it twice. The master can withdraw a question or ask it again, which retires the old card. Closed questions say whether you chose, the master closed it from what you said in chat, or it was withdrawn. |
| **Devlog memory** | `devlog_add` / `devlog_recall` / `decision_add` / `memory_write` keep a tagged development log, a decision log and memories per project. Recall matches on tags (weighted by IDF), and relevant entries are pushed automatically before a step touches related files or topics. |
| **Guards** | Agents cannot write the plugin's state directly, only through its tools. Members cannot `git add/commit/push` in a shared project root; the master commits after review. When dispatching, the master can claim files and directories for a task; a member writing into another task's claim is blocked. Only the master can read the instance log directory. |
| **Patrol & safety-net schedule** | Every 10 minutes the plugin checks for stalls, overlong turns, failed deliveries and unanswered questions, and tells the master only when the set of findings changes. A host schedule (every 6 h) is the safety net. When nothing new turned up, the plugin skips that run without calling the model. |
| **Pause / resume** | One button on the board. While paused, the project's schedule is removed, patrol only takes backups, and members finishing a turn without reporting no longer trigger reminders. Talking to the master directly still works. |
| **Stop everything / continue** *(0.3.0)* | A red button on the board. It first lists who will be stopped and asks you to confirm. The master, every member and the subagents they started are interrupted at once, and after that **no model is called at all**: what you type, member reports, due reminders, patrols and the scheduled check are all held. It stays stopped after you quit and reopen DSH. Before you continue, the board lists what will run next. Commands already in the background and running heavy jobs cannot be stopped; they finish on their own (no model cost) and the banner says how many. The session that ran a command which finished meanwhile is told when you continue. If a session did not stop, the banner names it and says why. This is not "pause": pausing only keeps the master from waking up by itself, while members go on working. |
| **Heavy-job queue** | `heavy_run` queues renders, transcriptions or local inference behind a free-memory check, one job at a time, and notifies the session when the job finishes. |
| **Reports no longer cost a turn each while the master is busy** *(0.3.0)* | Member reports that arrived while the master was working used to pile up as "queued messages" and then opened one turn each, even when the master already knew. DSH's busy-send setting did not help: it only covers what you type. Reports, idle and due reminders, patrol findings and the end of the master's own heavy jobs now join the turn it is already in; an idle master is still woken. A message it had not read when DSH closed is delivered again on the next start, exactly once. Messages to members still queue. |
| **Notifications without the board open** *(0.3.0)* | One switch on the board, off by default, covers every project. The browser asks the first time: choose Allow. If you refused, the button says so and tells you where to change it. You get a system notification for a new "needs you" question, a session waiting for your click, or a task that needs you; it names the project, and clicking it opens that card or session. It works with the board tab switched away or collapsed, or on another page. Reloading the page or restarting DSH neither misses nor repeats one, and only one of several open pages sends it. Items within 60 seconds are merged. The left-hand "总管看板" entry shows the total across projects. **Limits**: nothing pops up while every DSH page is closed (you get it on the next open); browsers slow down a page left in the background for a few minutes, so it can arrive late (about 50 seconds measured in Chrome, up to roughly a minute); browsers do not allow notifications on a plain-http LAN address; opening the same DSH as both `127.0.0.1` and `localhost` counts as two sites, so each pops up once. |
| **Dreaming: periodic memory clean-up** *(0.3.0)* | "整理记忆" on the board, one switch per project, **off by default because it costs model tokens**. When on, at most once a day and only if there are new memories or dev log entries, a model reads the memories and suggests merging duplicates, shortening wordy ones and marking outdated ones. It only suggests: nothing changes until you tick and click. Changes are backed up, the latest one can be undone, and no memory is ever deleted. Code checks every suggestion first and drops any that lose numbers, links or paths. While switched off, paused or stopped, no model is called; after 3 failures in a row it switches itself off. Each run shows tokens and cost, and counts towards the project total. It sends memories and recent dev log entries (40,000 characters at most), **never conversations**; memories about the user, and ones you marked "以后别动", are sent by name only. |
| **Native board** | A right-side panel with lists, task detail, timeline, products preview, "needs you" and "waiting for your click" banners, and `@task` mentions in the composer. Your turns are attributed to tasks automatically. |
| **Talk to a member directly** *(0.2.0)* | You can talk to a member in its own session without waking the master: a turn you open does not trigger the "no report" reminder, answering a *needs you* card on the board goes straight to the member in charge (the master only gets a note), and patrol tells the master about direct conversations that change a conclusion or need its decision. Set `directToMember: false` for the old behaviour. |
| **Master status bar** *(0.2.0)* | The top of the board shows what the master is doing (tool name plus the model's one-line description, never the full command), when the next safety-net run is due, and three clickable counts: needs you, waiting for your click, blocked. Members on duty are listed with their open tasks. |
| **Focus & date groups** *(0.2.0)* | Star a task to pin it in a ★ Focus group. The default list shows the last 5 days grouped by date, older work is collapsed, and each group can be folded. |
| **Heavy-job queue, smarter** *(0.2.1)* | If the job at the head of the queue needs more free memory than there is, smaller jobs behind it run first. `heavy_cancel` cancels a queued job and `heavy_status` shows the queue and the free memory the plugin sees. A threshold above the machine's total memory is refused, one above current free memory gets a warning, and patrol tells the master about a job stuck for 15 minutes. |
| **Follow-up reminders** *(0.2.1)* | `master_remind` ("2026-11-28 10:00", "3h", "2d") stores a reminder in the project database; when it is due the master is woken with the text. Reminders missed while DSH was off are delivered late, saying how late. The status bar shows the next one. |
| **Board: search, hide, archive, your own names** *(0.2.1)* | Search tasks by ID, title, owner or last report and filter by state or owner. Hide any task, or archive a finished one right away (both undoable for 5 s). Give a task a name you remember; the master and members are told and see it next to the ID in every plugin message. |
| **Windows** *(0.2.3)* | On Windows, DSH gives models a PowerShell tool instead of bash. Heavy jobs now run in PowerShell (they failed on Windows in 0.2.2), and the state-folder guard understands PowerShell: once a command touches a state folder, only read-only commands are allowed. The guard also honours the tools' `workdir` argument, and `heavy_run` applies the caller's role (a member cannot use it to commit or to read the instance logs). Tested on a real Windows 11 machine and in CI on Windows, macOS and Linux. See [Windows](#windows). |
| **Credential guard** *(0.2.4)* | No session — member, master, subagent or an ordinary session in the profile — can read or write DSH's credential files (`$DSH_HOME/.credentials.yaml` holds your model keys and the signing key of the web login cookie; also `.env` and `liveshare/`). Covers the `read` / `grep` tools, bash and PowerShell, wildcards and recursive reads of `$DSH_HOME`. A speed bump, not isolation: see [Known issues](#known-issues). |
| **Works in the official desktop app** *(0.2.2)* | In 0.2.1 the board loaded in the official desktop app, but every button (answering a "needs you" card, pause, hide, archive …) failed with "origin 不是本服务": the desktop app strips the `Origin` header when it forwards requests, and the plugin refused all such requests. From 0.2.2 a request without `Origin` is accepted when it carries the board's own request header and a JSON body; a request with an `Origin` must still be same-origin. Also, from 0.2.2 on, disabling and re-enabling the plugin on the Plugins page, or uninstalling and installing a new version, no longer needs a host restart: open master and member sessions keep working (0.2.1 failed every turn with `database is not open` until a restart, so the upgrade from 0.2.1 itself still needs one restart). |
| **Quieter, more reliable master** *(0.2.1)* | Patrol no longer wakes the master when findings only disappear. Answering a "needs you" card on a closed task goes to the master and wakes it. Late reports on closed tasks are surfaced by patrol. A "needs you" open for more than 2 hours turns red. After a compaction the master or member gets its open tasks, open questions and its handbook's "standard practice" inline. Long report bodies are trimmed for the master (full text kept). `master_ask_close` closes a question you answered in the conversation. |

## Requirements

- DeepSeek Harness **`dsh web`** or the **official desktop app**, version `>=0.2.1-rc.5 <0.5.0-0`, i.e. the 0.2.1, 0.2.2, 0.3.x and 0.4.x lines (declared in `engines.dsh`; DSH refuses to install or load it outside this range). DSH 0.3.x and 0.4.x only have pre-releases so far; this version was tested on macOS with `dsh web`: the full suite on `0.4.0-rc.2`, `0.3.0-rc.5` and `0.2.2-rc.5`; on `0.4.0-rc.1` and `0.2.1-rc.5` only the main tests (dispatch and reports, "stop everything", "needs you"). Other versions in the range are declared but were not tested one by one; **DSH 0.4.1 has not been tested**. The desktop app was tested on `0.4.0-rc.2` (macOS). On DSH 0.4.x you need dsh-master 0.3.1 or later, on DSH 0.3.x you need 0.3.0 or later: DSH refuses to load anything older. Known on 0.2.2: after you answer a question card in the host, the board's "waiting for your click" banner sometimes stays a little longer than it should (the plugin only shows the reminder; the answer itself is handled by DSH). 0.2.0 behaves the same; it is being looked into.
- Node.js **>= 22.19** (the plugin uses the built-in `node:sqlite`). DSH itself needs more: Node >= 24.9 for 0.2.2, and Node 24 (24.22.3 or later) or 26.13.1 and up for 0.3.0-rc.5 and 0.4.0; Node 25 is not accepted.
- On DSH 0.2.2, the host's "read before write" guard (`fs-observation-policy` in the `dsh-base` bundle) is **off by default**. While it is off, two members editing the same file are not stopped by the host, so the plugin's "optimistic lock" conflict notice does not fire. Task claims (a member writing into another task's claimed paths is blocked) are the plugin's own and still work. To turn the guard on, set that entry to `disabled: false` in your profile; this applies to every session in the profile, so the plugin does not change it for you.
- Platforms: developed on macOS; from 0.2.3 also Windows (0.2.3 was tested on Windows 11, see [Windows](#windows) below; 0.3.0 and 0.3.1 have only run the unit tests on Windows in CI, not with a real DSH). Linux runs the unit tests in CI but has not been tried with a real DSH.
- If you put your own reverse proxy in front of DSH, do not let it strip the browser's `Origin` header or answer preflight requests with CORS headers on DSH's behalf; either would defeat the board's cross-site check.

## Install

> **Where to install.** All profiles under one `DSH_HOME` share the session list, schedules and model credentials. If you install into your everyday profile, the master and member sessions appear next to your everyday sessions (see [What it changes](#what-it-changes-in-your-dsh)). To keep them apart, run a separate instance with its own `DSH_HOME` (option B).

**From the plugin market (easiest).** DSH has no official plugin market; the community plugin [dshmarket](https://github.com/dsh-market/dsh-market) adds one. Install it once with `dsh plugin --profile web add dshmarket` and restart `dsh web`. Then open **Plugins → Plugin Market**, search `ZhuFrank`, and click **Install** on dsh-master; reload the page when it asks. The market's catalog refreshes about once a day, so a new release can take a day to show up there; to install a specific release right away, use option A below.

**A. Into your everyday profile (`web`).** Stop `dsh web`, then:

```sh
dsh plugin --profile web add https://github.com/ZhuFrank/dsh-master-plugin/releases/download/v0.3.1/dsh-master-0.3.1.tgz
```

Start `dsh web` again and reload the page. You can also install from npm: `dsh plugin --profile web add dsh-master`.

**Upgrade an existing install (`dsh web`).** Write `@latest`, then restart `dsh web`:

```sh
dsh plugin --profile web add dsh-master@latest
```

Without `@latest` nothing changes: when an older version is already installed, `add dsh-master` keeps that version. A Release URL with the new version number works too. If you use another profile, put its name after `--profile`. Your data is kept; when the database format changes, the plugin first saves a full copy next to it (`master.db.pre-v….bak`).

**If you also upgrade DSH (to 0.4.x, for example), upgrade the plugin first, then DSH.** The other order works too and keeps your data, but until the plugin is upgraded DSH does not load the old one: the page opens as usual without the board and does not say why (the start-up log has a line `skipping profile bundle "dsh-master"`). It is back after you upgrade the plugin and restart. So if DSH is already on 0.4.x and the board is gone, upgrade the plugin to 0.3.1.

**Once you have opened DSH 0.4.x, do not go back to DSH 0.3.x.** The first start of 0.4.0 changes how the workspace list is stored. Older DSH versions do not accept it: the workspace list is empty and the plugin does not start. If you want a way back, copy `$DSH_HOME/storages/workspace.json` and `schedule.json` before upgrading DSH; sessions you continued in 0.4.x still cannot be opened by the older version.

**Official desktop app.** Open **Plugins → Add plugin**, enter `dsh-master` (the npm package) or the Release URL above, click **Install**, then **Enable now**; no restart needed. To upgrade, the desktop app asks you to uninstall the old version first (open the plugin's details, **Uninstall**), then install the new one as above. The plugin's data (tasks, devlog, board settings) lives in `DSH_HOME/dsh-master` (by default `~/.dsh/dsh-master`) and is kept on uninstall. **When upgrading from 0.2.1, restart the desktop app once after installing** (what 0.2.1 leaves behind on uninstall makes an open master session fail every turn with `database is not open`); later upgrades from 0.2.2 need no restart.

**B. A separate instance** (own `DSH_HOME`, own port):

```sh
export DSH_HOME=~/.dsh-master DSH_AGENTS_HOME=~/.dsh-master/agents-home
dsh --profile master --from-default-profile web --dump-config > /dev/null   # create the profile once
dsh plugin --profile master add https://github.com/ZhuFrank/dsh-master-plugin/releases/download/v0.3.1/dsh-master-0.3.1.tgz
dsh --profile master --port 3090                                            # then open http://127.0.0.1:3090
```

In a separate instance, add a model key on its own *Models* settings page.

**From source:**

```sh
git clone https://github.com/ZhuFrank/dsh-master-plugin && cd dsh-master-plugin
pnpm install && pnpm build
dsh plugin --profile web add link:$PWD/packages/dsh-master
```

### Windows

From 0.2.3 the plugin supports Windows, where DSH gives models a PowerShell tool (`pwsh`) instead of `bash`. What is different there:

- **Heavy jobs** (`heavy_run`) run in PowerShell, picked the same way DSH picks it (PowerShell 7 if installed, else Windows PowerShell 5.1), with no console window. Write the command in PowerShell, as in the `pwsh` tool, but note that a heavy job is started by the plugin, not by DSH: it does not run in DSH's sandbox, does not get DSH's `DSH_*` environment variables, and ignores a `pwshPath` you may have set for DSH. PowerShell's own output in the job log is UTF-8 (the log starts with a BOM); native programs write to the log directly and may use the system code page. Read the log with the `read` tool, or `Get-Content -Encoding UTF8` in PowerShell 5.1. If the program cannot even start, the reason is in the log and in the "job finished" message.
- **The state-folder guard** understands PowerShell: once a command touches the plugin's state folders (`$DSH_HOME\dsh-master`, `<project>\.dsh-master`), only read-only commands are let through (`Get-Content`, `ls`, `Select-String`, `Test-Path`, read-only `git` …); the common ways of writing (`Set-Content`, `Remove-Item`, `> file`, .NET writes, method calls, property assignment, `iex`, scripts …) are refused with a hint to use the `read` tool. Case does not matter, and `$env:X`, `Join-Path`, `-Path:value`, `\\?\` paths, wildcards and a preceding `cd` are understood. Paths assembled at run time without the folder name in the command cannot be seen; the out-of-band change check stays as the backstop (see [Known issues](#known-issues)).
- Install notes from a real install (Windows 11, DSH 0.2.2-rc.5):
  - PowerShell may refuse to run `npm` / `dsh` ("running scripts is disabled"): use `npm.cmd` / `dsh.cmd`, or `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
  - npm 11 skips dependency install scripts: install DSH with `npm i -g @deepseek-ai/dsh --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs`.
  - `dsh plugin` needs `pnpm` (`npm i -g pnpm`); npm-installed DSH does not bring it.
  - After installing Node or setting `DSH_HOME`, open a new terminal; an old one still has the old `PATH` / environment.
  - Create the workspace folder from your own (non-admin) account. A folder owned by Administrators makes DSH's sandbox fail to set permissions and every `pwsh` command fails.
  - `dsh web` and the desktop app can share one `DSH_HOME` (they share the model key), but they also share the plugin's state folder: do not run both at the same time, or the second one's plugin will not start.
  - To install a downloaded `.tgz` into the desktop app, use **Plugins → Add plugin** and enter the file's path (for example `E:\Downloads\dsh-master-0.3.1.tgz`); the command line refuses to change the desktop app's profile.
- The guard decides by what is written in the command, so a command that merely mentions a state folder (for example a commit message or a string containing `.dsh-master`) together with anything that is not read-only is refused too. Rephrase, or use the `read` / dsh-master tools.

## Quick start

1. Click **New session**, pick your project folder, and choose the **dsh-master 总管** agent preset. That's it: as soon as the preset is selected, the folder becomes a project and this session becomes its master. You don't need to send a message first; the master runs one short turn on its own to read the opening notice.
2. Tell the master what you want done. It decides whether the work is heavy or light, writes a task spec for heavy work, creates members (`master_spawn`) and dispatches.
3. Open **总管看板** (the "master board"), either from the left sidebar or from the session header, to follow along. Cards under **等你处理** need you: answer the question, or open the session that is waiting for an approval.
4. When a member reaches a gate, the master checks the products and records the review. You decide whether to continue.

![Task detail: gates, claimed paths, products and the report / review timeline (demo project)](https://raw.githubusercontent.com/ZhuFrank/dsh-master-plugin/main/docs/images/task.png)

## Configuration

Settings go in your profile's `cordis.patch.yml`:

```yaml
- id: dsh-master
  config:
    projectMasterPreset: workspace-write   # default; use danger-full-access to let masters write outside the project
    projectMemberPreset: workspace-write   # default
    scheduleEverySeconds: 21600            # safety-net schedule; 0 turns it off
    secretPaths: []                        # default [$DSH_HOME/logs]; directories only the master may read
    credentialPaths: []                    # extra credential files / folders nobody may read (the defaults below always apply)
    memberModels:                          # optional: models the master may give members (else DSH's subagent model selection)
      allowed:
        - { provider: my-provider, model: my-strong-model, note: "strong, for reviews and hard work", price: { input: 4, cacheRead: 0.1, output: 12 } }   # ids as in Settings → Models
    pricing:                               # optional (0.2.7): prices per million tokens; models without one show tokens only
      currency: "$"
      models:
        my-provider/my-cheap-model: { input: 0.14, cacheRead: 0.003, output: 0.55 }
```

| Key | Default | Meaning |
|---|---|---|
| `projectMasterPreset` | `workspace-write` | Permission preset applied to every project master at startup. |
| `projectMemberPreset` | `workspace-write` | Permission preset for members: they can write inside the project root only. |
| `scheduleEverySeconds` | `21600` | Interval of the safety-net host schedule for each master. `0` disables it. |
| `patrol.intervalMs` | `600000` | In-plugin patrol interval. |
| `idleGraceMs` | `120000` | How long after a member's turn ends without a report before the master is reminded. |
| `directToMember` | `true` | Talking to members directly (see *Talk to a member directly*). `false` restores the 0.1.x behaviour: every user turn and board answer goes through the master. |
| `secretPaths` | `[$DSH_HOME/logs]` | Directories that non-master sessions may not read (the DSH log contains the login token). |
| `credentialPaths` | `[]` | Extra credential files or folders that **no session** may read or write, the master included. `$DSH_HOME/.credentials.yaml` (model keys and the signing key of the web login cookie), `$DSH_HOME/.env` and `$DSH_HOME/liveshare/` are always on the list; add the new location here if you moved the credentials file. |
| `allowProgramTools` *(0.3.0)* | `false` | Whether the master and members may use tools that run their own programs: computer use `cua_run_code` (on by default from DSH 0.3.0), `run_code` and `workflow`. **Once you allow them the guard cannot see what a program reads or writes** — credentials, state folders, files claimed by others. Only a program that spells out a credential path is still refused. Your own ordinary sessions are not affected by this setting. |
| `memberModels.allowed` | — | Models the master may give members (`[{ provider, model, note? }]`; the note is shown to the master). When set, only these; when not set, the models ticked in DSH under **Plugins** → **Built-in plugin settings** → **Subagent** → **Model selection**; with neither, the master cannot pick. You can still change any session's model on the board. |
| `pricing` | — | Model prices (0.2.7): `models` maps `provider/model` to `{ input, cacheRead?, cacheWrite?, output }` per million tokens; `currency` is the symbol shown (default `¥`). A `price` on an entry of `memberModels.allowed` wins. A missing cache read / write price falls back to the input price (errs on the expensive side). Used to turn token usage into money in `master_sessions`, `master_models` and the board; models without a price show tokens only. |
| `sessionModel` | — | One model for every session the plugin creates (`{ provider, model }`). From 0.2.5 it applies to those sessions only and no longer changes your global default model (on DSH 0.2.1 it still does). A member's own model wins. |
| `askUndoMs` *(0.3.0)* | `10000` | How long a choice on a "needs you" card waits before it is sent (ms); you can undo it until then. `0` sends at once. |
| `patrol.reviewStallMs` | `2700000` | Report a task that has waited this long for `master_review` (45 minutes; `0` turns it off). Not reported while the task has an open "needs you" question. |
| `stateDir` | `$DSH_HOME/dsh-master` | Plugin state: SQLite databases, docs, backups. One DSH at a time: two profiles that run dsh-master at the same time need different `stateDir`s. Don't put it on a network or sync drive. |
| `legacy` | auto | The pre-project "single master" mode. New installs leave it `off`; set `active` only if you want one global master that is not tied to a project. |
| `autoRecall` | `{ byFile: true, byTopic: true }` | Automatic devlog pushes before writes and before steps. |

## What it changes in your DSH

Before installing, you should know exactly what the plugin touches:

- **Two agent presets** appear in the preset list: *dsh-master 总管* (master) and *dsh-master 执行会话* (member, used by the plugin itself).
- **Sessions:** masters and members are ordinary DSH sessions, so they show up in the sidebar. Sessions that do not belong to a project get no extra tools, prompts or reminders.
- **Guard rules for every session in the profile:** only three rules apply to sessions outside a project. They cannot read `secretPaths`; they cannot read or write DSH's credential files (`$DSH_HOME/.credentials.yaml`, `$DSH_HOME/.env`, `$DSH_HOME/liveshare/` and `credentialPaths`) — this one applies to every session including masters, and to subagents; and they cannot write the plugin's state directories (`$DSH_HOME/dsh-master`, `<project>/.dsh-master/` except `out/`). All other rules apply only to masters and members. If you ask a session to look at your model key, it will be refused; use **Settings → Models** instead.
- **Models:** the plugin changes a session's model only when the master picks one for a member, you pick one on the board, or you set `sessionModel`, and only for that session. It does not change your global default model (on DSH 0.2.1, `sessionModel` still does).
- **Usage** (0.2.7): the plugin only **reads** the records of the project's sessions to take the token counts of each call and work out the cost; it changes nothing there and sends nothing anywhere.
- **Schedules:** one *dsh-master 定时巡检保底* entry per project master in your Automations list.
- **Files:** the plugin's state directory and a `.dsh-master/` folder in each project root (task specs, handbooks, devlog, products). Nothing outside these places is touched.

## Uninstall

Remove the plugin from the **Plugins** page, or run `dsh plugin --profile web remove dsh-master` while `dsh web` is running, then restart. When the profile no longer selects the plugin, the plugin deletes the safety-net schedules it created. If you remove it while DSH is stopped, delete the *dsh-master 定时巡检保底* entries from Automations by hand. Your sessions, `$DSH_HOME/dsh-master` and `<project>/.dsh-master/` are left in place; delete them if you no longer need them.

## Known issues

- **"Stop everything" is enforced by the plugin.** If you disable or uninstall dsh-master while stopped, nothing holds the sessions any more; the same is true when another DSH holds the state directory and the plugin could not start. It covers this project's master, its members and the subagents they started, not ordinary sessions you opened in the same folder. Click Continue before going back to an older plugin version without this feature.
- **Per-member models need DSH 0.2.2 or later.** DSH 0.2.1 can only change a session's model by also changing your global default model, so on 0.2.1 the plugin refuses `master_spawn` with `model`, `master_set_model` and the board drop-down (before anything is created) and asks you to upgrade. Members then use DSH's default model. `sessionModel` on 0.2.1 still changes your default, as in 0.2.4. When the master's list comes from DSH's subagent setting (**Plugins** → **Built-in plugin settings** → **Subagent** → **Model selection**), the same models are also what DSH subagents may use: if you want them to differ, list the master's models in `memberModels.allowed`.
- **One state folder, one DSH.** The plugin locks its state folder. From 0.2.6 a lock left behind by a crashed DSH is taken over automatically, even if its pid now belongs to another process. If another live DSH really holds it, or the owner's start time cannot be read (on Windows this can happen for processes of another user), the board shows who holds it with a **Take over** button, and the `master_*` tools explain the same. Take over only when you are sure no other DSH uses that folder: two hosts writing the same databases corrupt them. On DSH 0.2.5 and earlier: stop DSH and delete `$DSH_HOME/dsh-master/.lock`.
- **Every `git` command inside DSH fails with `missing config key GIT_CONFIG_KEY_0` (exit 128).** This happens when the environment that starts `dsh web` contains `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`: DSH's bash sandbox drops the `GIT_CONFIG_KEY_*` variables but passes the other two. It is not caused by this plugin. Workaround: start DSH with `unset GIT_CONFIG_COUNT` (or `env -u GIT_CONFIG_COUNT dsh web …`).
- **The state-folder guard only sees what is written in the command.** It refuses commands that visibly write into the plugin's state folders (bash and PowerShell, including the `workdir` argument), but not a path assembled at run time from variables, a bash `cd` into the folder followed by a relative path, a script that writes files on its own, 8.3 short names, junctions / symlinks, a `subst` drive, a WSL `/mnt/…` path, or deleting a *parent* folder. The backstop is the out-of-band change check: the next time the plugin writes one of its own documents it notices the change, keeps the outside version in `drift-copies/` and patrol reports it. It cannot undo a deleted file or a changed `master.db` / `memory.db`.

- **The credential guard is a speed bump, not isolation.** From 0.2.4 the guard refuses reading or writing `$DSH_HOME/.credentials.yaml`, `$DSH_HOME/.env` and `$DSH_HOME/liveshare/` with the `read` / `grep` tools, bash and PowerShell — absolute, `$DSH_HOME` / `$env:DSH_HOME` / `~` paths, `cd` or `workdir` followed by a relative path, wildcards (`$DSH_HOME/.cred*`, `$DSH_HOME/*`), `Join-Path`, and recursive reads of `$DSH_HOME` itself (`grep -r`, `rg`, `tar`, `cp -r`, `find -exec`, `Select-String`, `Compress-Archive` …). Subagents opened by a member go through the same guard (tested on DSH 0.2.1-rc.5 and 0.2.2-rc.4). It cannot see: a script that opens the file on its own (`python x.py`), a path built at run time or encoded, a recursive read of a folder *above* `$DSH_HOME` (for example `grep -r sk- ~`), and file tools of other plugins or MCP servers whose path argument has an unusual name. DeepSeek's own documentation says the local credentials file cannot be hidden from agents, because their tools run as your OS user; for real isolation run DSH under a separate OS user. Versions before 0.2.4 do not guard these files at all. **From 0.3.0** it also checks `apply_patch` patches, text typed into terminals, tools that run programs (`run_code`, `workflow`, `cua_run_code`) and tools it has never seen (for example from MCP servers). It cannot see a command typed into a terminal in several pieces, or a path that a program puts together itself. 0.2.7 and earlier check none of these. On DSH 0.2.x the master and members do not have these tools by default. **Ordinary sessions do have `workflow`, and its script can get around DSH's limits and read the credential files** (tried on 0.2.2-rc.5 with a fake file). From 0.3.0 a script that spells out a credential path or `.credentials.yaml` is refused; a path it puts together itself is not caught.

## Relation to DeepSeek's Super-agent design

DeepSeek Harness's team published *Super-agent 设计探索* (Oct 2026) together with [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype). dsh-master is a **personal, single-machine implementation of the Super-agent design**: one person, one computer, running as a plugin inside a local DSH instance. Cloud-hosted state, IM / GitHub / e-mail triggers and remote execution are left out (see below). This is a personal project, not affiliated with DeepSeek. Where it maps to the design:

- **Two layers.** The article separates a resident layer that talks to people and dispatches work from isolated worker sessions that execute and report back. In dsh-master, a project master is that coordinating layer. Its preset has no write/edit tools, and members run tasks in their own contexts and report to it. Our two presets were adapted from the prototype's router and worker presets (MIT).
- **Plugin-delivered messages.** Following the prototype, cross-session messages are delivered to the agent directly under the plugin's own source. They do not go through the user's input box.
- **A watchdog driven by timed messages.** The article runs a separate session on a timer to check whether workers make real progress. dsh-master's patrol and its safety-net schedule play that role for each project, and they stay silent when nothing changed.
- **People move up to decisions and acceptance.** Gates, reviews and *needs you* cards are where dsh-master puts the human.

What dsh-master does **not** do: IM, GitHub or e-mail triggers, cloud-hosted state, or remote execution daemons. It runs inside one local DSH instance.

## Development

```sh
pnpm install
pnpm check          # typecheck + unit tests + build + end-to-end tests
node scripts/mutate.mjs --only <id>   # mutation tests: break one line, the named test must go red
```

The end-to-end tests start a throw-away DSH instance with a mock model, plus a headless Chrome, under `~/dsh-master-e2e` (override with `DSH_E2E_ROOT`). They never touch your real `~/.dsh`.

## License

[MIT](https://github.com/ZhuFrank/dsh-master-plugin/blob/main/LICENSE). The two agent presets in `packages/dsh-master/cordis.patch.yml` are adapted from [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) (MIT).
