# dsh-llm-devin-acp

把官方 Devin CLI（`devin acp`）作为 DeepSeek Harness 的一级模型 provider 接入。Devin 原生 agent 在工作目录内执行任务，账号下的全部模型出现在输入框右下角的模型选择器中，与 DeepSeek、GLM、Antigravity、Cursor、CodeBuddy 等 provider 同级使用；会话管理、模式联动、流式输出、多账号调度与 Web 设置面板由 DSH 负责。

## 集成形态

**宿主依赖 / Host requirements**：`llm`、`subprocess`。0.3.2 起只在宿主入口的 `inject` 命名导出声明必需服务；补丁负责挂载原有入口。0.3.3 起支持 DSH `0.4.0-rc.1` 起的 0.4 系列（兼容 `remote:devinAcp` / `remote.devinAcp` 双服务键与 DSH 0.4 图片附件读取参数），同时保留原有 0.2 / 0.3 兼容范围。The provider can start the local Devin CLI, store and use account credentials, and send prompts to Devin. Native mode runs tools through Devin; proxy mode uses DSH tools.

本插件是 **native 引擎集成**，与 Cognition 官方的 Devin Desktop / Zed / JetBrains 集成形态一致：

| 环节 | 做法 |
|---|---|
| 进程 | 每个账号一个 `devin acp --process-model in-process` 进程，由 `ctx.subprocess` 拉起，与官方二进制直接通信；沙盒账号的 `XDG_DATA_HOME` / `XDG_CONFIG_HOME` 与登录助手一致，指向 `<home>/accounts/<id>/` 私有目录 |
| 认证 | `devin acp` 在 ACP 模式下不使用 CLI 自己保存的登录态，要求宿主逐连接认证。插件按官方宿主的方式调用 `authenticate`（`methodId: "windsurf-api-key"`，`_meta: { api_key, api_server_url }`），密钥读自该账号自己的 `credentials.toml` |
| 协议 | `native` 走 ACP v1 over stdio。`proxy` 走 Connect-RPC `ApiServerService/GetChatMessage`，认证头是 `Basic <windsurf_api_key>-<windsurf_api_key>`，同一会话复用稳定的 `trajectory_id` / `cascade_id` / 设备指纹与确定性消息 ID 以保持上游 KV-Cache 粘滞命中；历史 `user`/`tool` 图片会跨步保留以避免前缀失效（超出 20 张或 20 MiB 时通过 `IMAGE_OFFLOAD_REQUIRED` 分批卸载最早图片），并支持按模型 TTL（`TTL - 25s`，自首次响应/Prefill 完成计时，上下文 `>= 16K`）进行轻量缓存保活 |
| 工具 | `native` 由 Devin agent 在工作目录里执行读取、编辑与命令。`proxy` 把工具调用交回 DSH，权限仍跟随输入框旁的 DSH 预设 |
| 引擎 | 设置里的「引擎」从下一条消息起生效。默认「ACP」（`native`，运行本机 `devin acp` 并由 Devin 执行工具，官方 Fusion 组合也在该引擎直接运行并在设置页提供快捷添加器）。「反代」（`proxy`）不启动 `devin acp`，没有安装 CLI 时仍可使用已保存 API Key 并把全部工具交回 DSH；在反代里选择自定义组合（`custom-fusion-*`）或官方 Fusion 组合时，启用插件内置**双上下文 Proxy Fusion**（Lead 旗舰规划/审校 + Sidekick 独立上下文与粘性缓存执行全部 DSH/MCP 工具）。Adaptive 不是聊天接口能直接调用的模型，需要改选具体模型 |
| 模型目录 | 每个账号的 `session/new` 返回实时 `model` 选项（单个账号实测 169 个模型：61 个普通模型 + 108 个 Fusion 组合，目录随账号订阅不同）；插件用一次性探测会话读取目录，读完立即 `session/close` + `session/delete`，目录持久化到 `<home>/catalog.json`，重启后直接显示。列表优先沿用 ACP 提供的独立模型顺序，Adaptive、默认 SWE-2 和 Fusion 组合排在后面 |
| 思考强度 | Devin 每个模型只列一次，选项值末尾带该模型的默认思考强度（`claude-opus-5-5-medium`），其余强度通过随模型变化的 `thought_level` 选项切换。插件以去掉默认强度后缀的模型 ID（`claude-opus-5-5`）发布模型，并把 `thought_level` 映射为 DSH 推理等级（`none` → Off，其余同名），默认等级取模型自身默认值；Fusion 组合保留原 ID。目录读取完成后，插件在后台用一个已删除的探测会话逐个选中尚未记录强度的模型（对外可用模型优先），结果写入 `catalog.json` 的 `thoughtLevels`，之后只补探新出现的模型 |
| Web UI | 设置页提供 Devin 状态卡片（状态/版本、额度、引擎切换、反代「缓存保活」预算、对外可用模型、Proxy 自定义 Fusion 组合 / ACP 官方 Fusion 快捷装配、账号池）；输入框旁提供 Devin 状态胶囊（含本会话服务账号、周额度、基于 `GetCliModelConfigs` 缓存保活窗口的实时缓存过期倒计时与「保活中 / 已续期 N 次」状态，以及 Fusion 会话的 Lead/Sidekick 用量拆分）。会话模式与工具权限不再单独设置，直接跟随输入框旁 DSH 原生权限预设 |

## 安装

1. 如使用 **ACP**（`native`）引擎，先安装官方 Devin CLI（**反代** `proxy` 引擎配合已保存的 API Key 可免 CLI 运行）：

```sh
curl -fsSL https://cli.devin.ai/install.sh | bash
```

2. 一键从仓库安装到 DSH：

```sh
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-devin-acp"
```

如需本地克隆源码构建安装：

```sh
git clone https://github.com/lili-luo/dsh-plugin-bundle.git
cd dsh-plugin-bundle/dsh-llm-devin-acp
npm run build
dsh plugin --profile web add .
```

Desktop 使用 `--profile desktop`。安装后重启或刷新 DSH Web，在 **设置 → Devin → 账号** 添加账号，然后在模型选择器的 **Devin** 分组中选择模型。

## 多账号

在 **设置 → Devin → 账号** 管理账号。每个账号有三种登录方式：

| 方式 | 做法 |
|---|---|
| 浏览器登录 | 点「添加账号」后插件在该账号的私有目录（`XDG_DATA_HOME` / `XDG_CONFIG_HOME` 指向 `<home>/accounts/<id>/`）以 PTY 运行 `devin auth login --force-manual-token-flow --process-model in-process`，把登录链接（带 `prompt=select_account`，可选择不同 Devin 账号）显示在卡片里；浏览器登录后把页面上的授权码粘回卡片即可。卡片同时给出等价的终端命令作为兜底 |
| API Key | 在未登录的账号卡片上点「API Key」粘贴密钥。插件先用临时 `devin acp` 进程校验并读取模型目录，通过后写入该账号私有目录的 `credentials.toml`（权限 600） |
| 本机登录 | 「使用本机登录」直接复用这台机器的 `~/.local/share/devin/credentials.toml`（或 `$XDG_DATA_HOME/devin/credentials.toml`），每次启动进程时现读，本机重新登录后自动生效 |

调度规则：

- **会话粘性**：同一 DSH 会话固定在一个账号上，保持 ACP 会话增量续聊。
- **优先级与权重**：数值越小的优先级越先使用；同一优先级内按「活跃会话数 / 权重」均衡，再按累计使用次数与最近使用时间排序。
- **账号级模型**：账号编辑框可把账号限定为部分模型；账号自报的目录里没有的模型也不会派给它。
- **自动换号**：只在**尚未输出任何内容**时换号。额度用尽冷却 10 分钟、限流冷却 60 秒、密钥被拒冷却 30 分钟（重新登录或更换密钥后立即解除）；换号后按 DSH 历史转录在新账号上重建会话。所有账号都不可用时，报错逐个列出原因，并携带最短剩余冷却作为 retry-after。
- **进程回收**：只有正在服务的账号持有 `devin acp` 进程，空闲 `idleProcessTtlMs` 后退出。

删除账号只把它移出列表，私有目录保留在 `<home>/accounts/<id>/`，新增账号总是使用新的目录名。

## 会话语义

- 每个 DSH 会话绑定一个 ACP 会话：同会话增量续聊，历史改写、压缩或换号后自动重建（`<dsh_history>` 转录 + 新会话）。
- **工具在 Devin 侧执行**：请求历史转录给 agent（含此前 user/assistant 文本与工具结果摘要），agent 在 `cwd` 中运行自有工具，`agent_message_chunk` / `agent_thought_chunk` 流式回到 DSH，最终 `stopReason: end_turn` 结束本轮。
- **跟随 DSH 原生权限预设**：会话模式与工具权限不再有插件自己的开关。每轮从请求的 runtime-context 读取 `Current DSH file policy` 与 `Approval prompts are …`，映射到 Devin 会话模式：
  - 仅可查看（read-only）→ `plan`（只读 profile）
  - 工作区内修改（workspace-write）→ `accept-edits`（只自动批准编辑）
  - 完全权限（danger-full-access + approval never）→ `bypass`
  - 自动审查（danger-full-access + approval ask）→ `smart`（Devin 内部快模型判定风险）

  `session/request_permission` 按同一模式应答：`plan` 只放行只读类工具；`accept-edits` 额外放行编辑类；`smart` / `bypass` 全部放行。Devin 的原生命令不经 DSH 沙箱，因此 `accept-edits` 下不自动放行命令；需要跑命令时请选「完全权限」或「自动审查」。
  `defaultMode` / `permissionPolicy` 仅在请求没有 runtime-context（手写一次性调用）时兜底，正常对话不再读取。
- **思考强度**：输入框模型菜单的「推理等级」列出当前模型的全部强度。每轮按请求的等级设置会话的 `thought_level`（模型不提供该等级时取最接近的一档，未指定时回到模型默认值），切换等级沿用同一 ACP 会话。
- **图片输入**：按模型目录的 `cognition.ai/supportsImages` 声明，不支持图片的模型不接收图片块。
- **用量统计**：`session/prompt` 结果与 `usage_chunk` 的真实 token 数上报为 DSH step usage，并按会话、按账号汇总在状态胶囊与账号编辑框中。

## 额度

输入框旁的 Devin 状态胶囊和设置卡里的额度行读取 `SeatManagementService/GetUserStatus` 的 `PlanStatus`，不需要模型额度：

- 套餐、计费周期、日/周配额剩余百分比、日/周重置时间、按量余额（USD micros）来自 `PlanStatus` 的 14–18 号字段。
- 日/周配额按 `PlanInfo.hide_daily_quota` / `hide_weekly_quota` 决定是否展示；`billing_strategy` 区分 credits / quota / ACU。
- proto3 会把 0 写成“字段不存在”：配额计划里缺失的窗口按 **0% 剩余**（已用尽）处理，不当作接口错误；这正是周配额在重置前显示“已用尽”、重置后回到 94% 的原因。
- 按量余额是有符号 int64（负数表示负余额/抵扣），credits 的 `available_prompt_credits = -1` 表示无限。
- 读失败（401/超时/网络）只把额度行标成不可用并给出原因，不影响模型请求。

## 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider` | `devin` | 路由 ID |
| `displayName` | `""` | 模型菜单分组显示别名（留空显示 `Devin`，仅通过 `cordis.patch.yml` 或配置接口覆盖，无 Web 设置界面） |
| `modelDisplayNames` | `{}` | 模型显示别名映射，键为模型 ID（仅通过 `cordis.patch.yml` 或配置接口覆盖，无 Web 设置界面） |
| `command` | `""` | `devin` 可执行文件绝对路径；留空自动检索 PATH、Homebrew、`~/.local/bin` 与 npm 全局目录 |
| `env` | `{}` | 注入 `devin` 子进程的环境变量（如 `HTTPS_PROXY`） |
| `home` | `""` | 插件目录，存放账号私有目录与模型目录缓存；留空为 `$DSH_HOME/cache/devin-acp` |
| `accounts` | `[]` | 账号列表。每条含 `id`（`A-Z a-z 0-9 . _ -`，留空由插件分配并写回）、`displayName`（备注）、`enabled`、`system`（`true` 表示本机登录）、`visibleModels`（账号级模型子集，空则跟随全局）、`priority`（1–999）、`weight`（1–100）。支持在设置页在线编辑 |
| `configVersion` | `0` | 配置结构版本，启动迁移后写入 `1` |
| `engineMode` | `native` | 推理路径：`native`（运行本机 `devin acp`）或 `proxy`（直连 `GetChatMessage`，DSH 执行全部工具） |
| `cacheKeepalive` | `30m` | 反代模式（`proxy`）空闲时的 Prompt Cache 轻量保活时长预算：`off` / `30m` / `2h` / `always`（上下文 `< 16K` 自动跳过） |
| `defaultMode` | `auto` | 仅在请求没有 DSH runtime-context 时兜底的 ACP 会话模式；正常对话跟随原生权限预设 |
| `permissionPolicy` | `ask-dsh` | 仅在请求没有 DSH runtime-context 时兜底的 `session/request_permission` 响应策略；正常对话按映射后的模式判定 |
| `contextWindow` | `0` | 仅可通过 `cordis.patch.yml` 配置的全局上下文窗口覆盖（tokens，无 Web 设置界面）；`0` 自动按每个模型从 CLI 元数据 / ACP / 模型 ID 获取实际窗口 |
| `visibleModels` | `[]` | 对外暴露模型白名单，留空暴露全部（支持在设置页在线勾选）。条目为模型 ID；写成带强度后缀的 Devin 选项值同样匹配 |
| `fusionPresets` | `[]` | 反代模式（`proxy`）自定义 Fusion 组合列表，每项含 `id`（`custom-fusion-<slug>`，留空自动分配）、`name`、`leadModel`、`leadEffort`、`sidekickModel`、`sidekickEffort`、`sidekickPrompt`（可选副手补充提示词）、`maxSidekickSteps`（默认 `0`，全自动不限步数直达完成；需限制时可通过配置覆盖为 `1–100`）、`enabled`。可在「设置 → Devin」直接增删改启用 |
| `maxLiveSessions` | `8` | 同时保留的 ACP 会话上限 |
| `idleSessionTtlMs` | `1800000` | 空闲会话回收时间（ms） |
| `idleProcessTtlMs` | `120000` | 账号无活跃会话时进程退出时间（ms） |
| `handshakeTimeoutMs` | `20000` | ACP `initialize` 握手超时（ms） |
| `sessionSetupTimeoutMs` | `60000` | `session/new` 建立超时（ms） |
| `warmup` | `true` | 启动时认证所有已登录账号并读取模型目录 |

### 从 0.2.x 升级

模型 ID 去掉了默认思考强度后缀（`claude-opus-5-5-medium` → `claude-opus-5-5`、`swe-2-high` → `swe-2`），思考强度改在模型菜单的「推理等级」中选择。`visibleModels`、账号级 `visibleModels` 与 `modelDisplayNames` 中的旧选项值继续生效，设置页下次保存时改写为新 ID。已选中旧 ID 的 DSH 会话在输入框重新选择一次对应模型后即可继续发送。

### 从 0.1.x 升级

首次启动时插件执行一次配置迁移（`configVersion: 0 → 1`）：账号列表为空时加入本机登录账号；`visibleModels` 只含旧版静态起步目录（`swe-1-6-fast`、`swe-1-6`、`adaptive`、`claude-sonnet-4-6`、`claude-opus-4-6`）时清空，让实时目录完整展示。`env.WINDSURF_API_KEY` 不再参与认证，请改为在账号卡片中粘贴 API Key。

## 使用边界

- BYO-account：使用用户本人拥有或获授权的账号，遵循 Cognition 的服务条款与订阅规范。插件只在本机读写账号自己的 `credentials.toml`，密钥只交给本机官方 `devin acp` 进程，不上传、不记录日志、不写入 DSH 配置。
- 本插件与 Cognition、Anthropic、OpenAI、Google 无隶属或授权关系。ACP 是官方 CLI 公开提供的集成协议（`devin acp`），插件按公开规格适配。
