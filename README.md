# 生活区 / Life area

适用于 DSH `0.4.0-rc.1` 的插件。它在侧边栏提供一个独立的 **生活区** 入口，并给生活区会话一个专用 Agent 预设 `life`。生活区内的所有会话共同继承一份设置：

- 提示词（角色、补充指令、内置提示词开关）
- 内置工具（逐项开关）
- 功能插件（按整组动态加载或卸载官方 DSH 插件）
- Skill（选取 DSH 已安装/发现技能的子集）
- 生活区专属外部 MCP（HTTP / stdio；动态连接、测试、启停）
- SSH 执行主机（从 OpenSSH 配置发现，按生活区选择，复用 DSH 执行主机）
- 只供生活区使用的 DeepSeek 对话与压缩 API 连接、生成参数和独立工作目录

普通工作区会话不使用 `life` 预设，也不继承生活区设置，保持 DSH 默认行为。

## 安装

1. 准备一个已安装 DSH `0.4.0-rc.1` 的桌面或 Web profile。
2. 克隆本仓库到你想保留的目录（DSH 会链接到这份目录，之后请保留它）：

   ```powershell
   git clone https://github.com/Shenshen-LuoLuo/dsh-life-area.git
   ```

3. 在 DSH 的插件管理器中安装这个目录：打开 **Plugins → Add plugin**（插件页面里的“添加插件”），选择刚克隆的文件夹并启用。
4. 刷新或重新打开 DSH；侧边栏出现带太阳图标的「生活区」后即可使用。

本插件没有第三方 npm 依赖，也没有构建步骤。它需要一个带 `webServer`、`workspaceRegistry`、`agentPresets` 等服务的桌面或 Web profile；安装后只会向当前 profile 的组合中加入生活区入口、`life` 预设和它自己的运行时文件，不会修改普通工作区会话的默认设置。

## 打开方式

侧边栏点击带太阳图标和「生活区」文字的入口。也可以从“生活区会话”页新建会话；新会话会立即打开到对话页。侧边栏的工作区列表里也会出现一个专用的“生活区”目录，它与普通工作区使用相同的会话打开方式，但配置只在生活区内共享。

## 动态继承

保存后的改动写入 `$DSH_HOME/life-area/state.json`，并在当前进程中立即推送：

- 提示词和新启用的工具会在生活区会话的**下一轮模型步骤**组装时读取。
- 内置工具的限制、插件加载/卸载和 MCP 挂载会作用于生活区共享的预设作用域；已有会话和新会话都会读取同一份状态。
- Skill 选择会立刻失效并重读技能注册表。
- SSH 主机通过 `execHostPolicy` 的 `allowed-hosts` 记录逐会话同步。
- 正在进行中的模型步骤或工具调用不会被强制中断；已落盘的历史文本不会被改写。
- “插件”页的“整理冗余记录”只清理失效或重复的禁用记录：被关闭插件下面的工具禁用项、与已启用功能重复的“额外工具”，以及已被自动隐藏或内容为空的提示词禁用项。它不会重新开启功能，也不会改动人设、补充指令、Skill 选择、MCP 或 SSH。
- “模型”页的生成参数从下一轮起作用于生活区对话。工作目录修改后会更新生活区工作区，并让本地生活区会话在恢复时切换目录；使用 SSH 远程目录的会话保持原样。

## 模型、密钥与工作目录

- DSH 当前默认模型为 `deepseek-account/deepseek-flash`（或当前 profile 配置的默认值）。在 `0.4.0-rc.1` 中，`deepseek-flash` 的上下文窗口为 1,048,576 tokens，适配器默认最大输出为 256,000 tokens；DSH 默认不发送 temperature 和 top_p。DSH 没有按消息条数截断的配置，它按 token 压力自动压缩；当前默认压缩策略为 90% 或 32,768 tokens 余量中的较早触发点。
- 生活区有两条专用 DeepSeek 路由：`life-deepseek-chat`（对话）和 `life-deepseek-compact`（压缩）。两条路由分别优先读取 DSH 凭据库中的 `LIFE_AREA_CHAT_API_KEY` 与 `LIFE_AREA_COMPACT_API_KEY`；未设置时回退到系统默认 DeepSeek 凭据。压缩摘要固定使用 `deepseek-flash`，由 `life-compaction-basic` 的 `summarizationProvider`/`summarizationModel` 指定。
- 对话 API 密钥或任一生成参数生效时，生活区中原本使用 DeepSeek 的系统路由的会话会被切到 `life-deepseek-chat`；全部清除后恢复系统默认模型。普通工作区不会自动切换。若在生活区会话中手动选择第三方提供方的模型，则保留该选择。
- temperature（0–2）、top_p（0–1）、上下文窗口（65,536–1,048,576 tokens）与最大输出（1,024–256,000 tokens）只影响生活区。temperature 与最大输出通过会话级 `agent/request` 控制应用；top_p 通过 DSH 的 DeepSeek 请求扩展按生活区会话注入，且不用于压缩、标题生成等辅助请求。DSH 的 DeepSeek 适配器在思考模式下可能忽略 temperature；可在生活区“思考模式”中关闭思考。
- “模型”页的“思考模式”支持：跟随会话（不覆盖）、关闭思考（`off`）、自动（`auto`）、低、高、最大。选择非“跟随”的档位时，生活会话会切到 `life-deepseek-chat` 并统一应用该档位。DSH 自带的模型菜单会刻意对 `deepseek-account`/`deepseek-official` 隐藏 `off`（除非它是模型默认），因此此前看不到关闭选项；生活区专用路由还会在模型元数据中额外公开 `auto`，并允许按档位显式选择 `off`。
- DeepSeek 自动思考（`auto`）的语义是：保持 `thinking.type = enabled`，但不下发显式的 `reasoning_effort`。本插件在 `life-deepseek-chat` 的专用适配器里提供 `auto`：内部选择可用基线后，由 DeepSeek 请求扩展移除 `output_config`，最终只发送开启思考、不指定强度的请求。它不是额外调用工具或二次询问模型。该字段组合依赖当前 DSH 请求扩展对序列化 body 的处理；留空/固定档位不受影响。
- 生活区的 DeepSeek 路由会出现在 DSH 的模型选择器里（名称为“生活区 · DeepSeek API（对话）”）；这是 DSH 路由注册表全局可见造成的。它们不会被普通工作区自动选中，也不改动系统默认模型。压缩路由不加入模型发现目录。
- 专用空间默认是 `$DSH_HOME/life-area/workspace`（`$DSH_HOME` 未设置时是 `~/.dsh`），首次启动会自动创建；可在“会话”页改成任意已存在的文件夹。已保存的专用目录会继续沿用；更改后，本地已有生活区会话在恢复时也会切入新目录。旧目录中的文件不会被自动移动，SSH 远程目录不会被覆盖。

## 导入 DeepSeek 会话

- “会话”页的“导入 DeepSeek 对话”复用 DSH 自带的 `@deepseek-ai/dsh-deepseek-chat-import`，固定导入到生活区专用空间。支持从 DSH 当前登录的 DeepSeek 账号生成一次导出，或上传官网导出的 `deepseek_data-*.zip`（导出格式 v3）。
- DSH 自带导入器保留标题、时间、提问、思考、回答、联网搜索/阅读卡片与可用的图片；最多导入最近更新的 `maxSessions` 条（DSH 默认 1000 条）。导入是一次性的，之后官网新增的对话不会自动同步；重复导入同一份导出会生成重复会话。非图片附件等按 DSH 原生限制成为无内容的文件卡片。
- 导入的会话由本插件在 Agent 创建时按生活区专用目录识别并切到 `life` 预设，所以导入完成后会立即成为生活区会话并出现在最近会话中；继续对话时模型会看到导入的历史。在 DSH 自带的“设置 → 通用设置 → 数据管理 → 导入 DeepSeek 会话”里同样选择生活区专用空间，也会按同一规则归入生活区。
- 单次导入期间请保持生活区页面打开；关闭页面或取消会中止本次导入，但已经写入的会话仍保留。DSH 原生导入器被停用或不可用时，生活区的导入入口会给出错误提示。

## 安全与边界

- MCP 的 HTTP 密钥请求头与 stdio 环境变量值在保存时自动移入 DSH 凭据存储，生活区配置只保存 `${credential:名称}` 引用。普通请求头（如 `Accept`）可以明文保存。
- 生活区不继承 DSH 的全局 MCP 服务器。需要时请在生活区页面单独添加，名称不能与全局 MCP 重名。
- 其他全局注册的工具默认不进入生活区的工具清单；可在“内置工具 → 其他全局工具”中显式加入。
- SSH 使用 `~/.ssh/config` 中的具体 `Host` 别名与 OpenSSH 的既有认证配置；首次连接会由 DSH 安装远程执行服务，主机密钥必须已受信任或已记录在 known_hosts。
- 专用工作目录由 DSH 工作区登记和本插件的 `state.json` 共同保存；一旦你在“会话”页保存过自己的目录，升级插件不会覆盖它。

## 要求

- DSH 0.4.0-rc.1 的桌面或 Web profile（需要 `webServer`、`workspaceRegistry`、`agentPresets`、`sessionController`、`skills`、`llm`、`deepseekAuth`、`workingDirectory` 等服务）。
- 本插件还会在同一 bundle 中启用 DSH 随包的 `@deepseek-ai/dsh-exec-host`、`@deepseek-ai/dsh-exec-host-ssh-config` 与 `@deepseek-ai/dsh-exec-host-policy`。它们只给生活区写入主机列表；普通工作区没有 allowed-hosts 记录，仍只使用本机。
- 生活区预设内带有一份作用域化的 `@deepseek-ai/dsh-timeline`（`allowTodo: true`）。DSH 的 Timeline 会接管所在作用域的规划工具；这份作用域副本只用于避免全局 Timeline 把生活区的 `todo_write` 屏蔽掉，其自己的时间线工具与提示词默认仍被生活区的工具范围和提示词过滤隐藏，除非在页面里显式启用。

## 已知限制

- 如果对生活区目录用 DSH 原生的“新建会话”按钮而默认预设不是生活区，插件会在会话尚未开始第一轮时把它切到 `life` 预设；已固定为其他预设的历史会话不会被强行改写。
- 禁用/启用功能插件是动态的，但已有会话历史中已经注入的提示或 Skill 目录不会删除，只是之后不再注入新的说明。
- 工具、Skill 与内置提示词页面会为 DSH 内置的英文名称和描述附带中文释义，并保留可展开的英文原文。中文释义只影响界面显示，不会改写实际提示词、工具 schema 或技能正文；外部 MCP 或自定义 Skill 暂无内置译文时仍显示其英文原文。
- “最近的会话”只列出未归档的生活区会话；在 DSH 中归档的会话不会再出现在生活区列表。刚创建但还没有开始第一轮真实对话的空白会话也会隐藏（与 DSH 自己的侧栏一致），第一轮开始后才显示；空白会话数据不会被删除，DSH 仍可复用。
- API 密钥只写入 DSH 凭据库，页面和状态文件都不会回显。`top_p` 依赖 DSH `dsh-llm-deepseek` 的请求扩展；若未来上游适配器也自行发送同名字段，生活区版本会退让而不产生字段冲突。留空 top_p 即完全不添加该字段。
- 自动思考（`auto`）与 `top_p` 共用同一个 DSH 请求扩展。若其他插件已占用 `top_p` 字段导致扩展注册失败，生活区会自动隐藏 `auto` 选项；`off` 与固定档位不依赖该扩展。
- 如果更新了生活区的 Host 端源码，而插件页显示“未运行”、生活区面板返回 404，或启用失败的详情提到旧模块缺少新导出，请完全退出并重新启动 DSH。正在运行的 Host 可能仍持有旧的共享模块；刷新页面或开关插件不一定会清掉它。
- 压缩连接优先使用压缩密钥；未设置时回退到系统默认 DeepSeek 凭据。摘要模型目前固定为 `deepseek-flash`，不随会话里切换的对话模型变化。
- MCP 的初始连接失败时该服务器会在生活区中保持失败状态；修改配置或点击“测试连接”可看到具体原因。MCP OAuth 浏览器授权沿用 DSH 自己的全局连接器页面，本插件首版不发起 OAuth 授权流程。
- 插件的详情页、图标与文字是本地元数据；界面始终使用 DSH 主题 token。

## 作者与致谢

- 作者：Shenshen＆LuoLuo（GitHub：[@Shenshen-LuoLuo](https://github.com/Shenshen-LuoLuo)）
- 共同设计、实现与测试：dp老师（DeepSeek）

生活区的很多细节，是在日常对话里一点一点长出来的。希望它也能陪你把生活安放好。

## 许可证

[MIT](LICENSE)
