/**
 * G33-1：宿主（DSH 0.2.2-rc.5、0.3.0-rc.4、0.3.0-rc.5）自带的全部工具，守卫怎么管。
 * 不在这里、也不是插件自己的 ⇒ 当没见过的管：所有参数里出现凭据或日志目录的路径就拦。
 * 宿主升级后多出来的工具：端到端 g33-guard 会报红，看清它读写什么再加进来。
 * - shell：跑命令（或往终端里敲字），命令全文按 bash / pwsh 的规则查
 * - program：自己跑程序，默认不给总管和成员用（allowProgramTools）；普通会话里程序文字写着凭据就拦。
 *   依据（2026-12-24 真宿主实测，假标记文件）：cua_run_code、run_code 能直接用 node:fs 和子进程；
 *   workflow 的脚本在 node:vm 里，直接 import / require 不行，但从宿主给的函数能绕出去读到文件，宿主自己也写着「VM 不是安全边界」
 * - patch / file：改文件，按要写的路径查
 * - path：参数里有文件路径或网址；整个值是凭据路径就拦
 * - text：只带文字、编号，不直接碰文件（派出去的子代理自己也过守卫）；里面提到凭据不拦
 */
export type ToolKind = 'shell' | 'program' | 'patch' | 'file' | 'path' | 'text'
const of = (kind: ToolKind, names: string): Array<[string, ToolKind]> => names.split(' ').map(n => [n, kind])
export const HOST_TOOLS: Record<string, ToolKind> = Object.fromEntries([
  ...of('shell', 'bash pwsh terminal_open terminal_send'),
  ...of('program', 'run_code cua_run_code cua workflow'),
  ...of('patch', 'apply_patch'),
  ...of('file', 'write edit str_replace_editor'),
  ...of('path', 'read read_image grep glob present document_convert document_recalculate document_render office_convert office_recalculate office_render working_directory create_worktree enter_worktree read_mcp_resource web_fetch plugin_manager load_workspace_dependencies'),
  ...of('text', 'ask_user_question create_goal get_goal update_goal todo_write exit_plan_mode propose_action skill web_search ralph structured_output'),
  ...of('text', 'subagent subagent_fork send_message session_send_message interrupt_agent list_agents wait_agent list_subagent_models team_task_create team_task_get team_task_list team_task_update'),
  ...of('text', 'job_kill job_list job_output schedule_create schedule_edit schedule_list schedule_view terminal_close terminal_list terminal_read terminal_signal user_terminal_list user_terminal_read'),
  ...of('text', 'session_event_read session_event_search session_event_trace session_search session_trace timeline_pull timeline_read timeline_reply timeline_tasks timeline_tree'),
  ...of('text', 'cordis_inspect cordis_inspect_list cordis_inspect_query list_mcp_resources list_mcp_resource_templates list_host change_host exit_worktree'),
])
export const toolKind = (name: string): ToolKind | undefined => Object.hasOwn(HOST_TOOLS, name) ? HOST_TOOLS[name] : undefined
