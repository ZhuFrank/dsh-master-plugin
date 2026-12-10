/**
 * G23（0.2.7）：「总管能挑哪些模型、去哪里开」的文案只在这里写一份，提示词、工具说明、报错、开张通知、看板都引用它。
 * 0.2.5 / 0.2.6 写的是「设置 → 子智能体 → 模型选择」，DSH 0.2.2 里根本没有这个位置（Frank 12-10 在 3090 找不到）。
 * 实际位置（DSH 0.2.2-rc.5 界面实点核过）：侧栏「插件」→「内置插件配置」里的「子智能体」→「模型选择」，
 * 开关文字「允许 Agent 为子智能体选择模型」；英文界面 Plugins → Built-in plugin settings → Subagent → Model selection。
 * 本文件不能引用 node 模块：看板客户端（浏览器）也用它。
 */
export const HOST_MODEL_SELECTION_PATH = '侧栏「插件」→「内置插件配置」里的「子智能体」→「模型选择」'

/** 怎么给总管授权可挑的模型（两种办法 + 宿主那份清单的副作用）。 */
export const HOW_TO_ALLOW_MODELS = `在 DSH ${HOST_MODEL_SELECTION_PATH}，打开「允许 Agent 为子智能体选择模型」、至少勾一个、点保存（这份清单同时限制 DSH 子智能体自己能选的模型）；或者在插件配置里写 memberModels.allowed（[{provider, model, note}]，写了就只用它）`

/** 清单为空时的完整说明（工具结果、报错、开张通知共用）。 */
export const NO_ALLOWED_MODELS = `还没有授权总管可挑的模型：总管派活时不能给成员指定模型，成员都用 DSH 的默认模型。要授权：${HOW_TO_ALLOW_MODELS}。用户自己随时能在看板上给任何会话换模型（顶部成员小卡旁的下拉，或「会话与模型」页）。`
