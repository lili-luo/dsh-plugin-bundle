# dsh-llm-qoder-acp

把本机官方 Qoder CLI 接入为 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的一级模型 provider。一个插件同时挂载**国内站（`qoder`，驱动 `qodercn --acp`）**与**国际站（`qoder-intl`，驱动 `qoder --acp`）**两个独立 provider：模型出现在模型选择器里，与 DeepSeek、GLM 等直连 provider 同级使用；**零反代、零中转地址**：文件读写、终端命令、权限审批、沙箱、子代理与上下文压缩全部由 DSH 负责，模型推理与登录鉴权直接在本机官方 Qoder CLI 内完成。

仓库地址：[lili-luo/dsh-plugin-bundle](https://github.com/lili-luo/dsh-plugin-bundle)（本目录：`dsh-llm-qoder-acp`）。

![Qoder settings](https://raw.githubusercontent.com/lili-luo/dsh-plugin-bundle/main/market/shots/dsh-llm-qoder-acp.png)

## 使用前请先看

**宿主依赖 / Host requirements**：`llm`、`subprocess`。插件只在宿主入口声明 `export const inject = ['llm', 'subprocess']`（补丁不再重复写 `inject`），兼容 DSH `0.2.x`（`>=0.2.0-rc.1`）、`0.3.x`（`>=0.3.0-rc.3`）与 `0.4.x`（`>=0.4.0-rc.1`），支持前端 `remote:<service>` / `remote.<service>` 两种远程服务解析方式。

插件会在本机分别启动并调用官方国内版与国际版 **Qoder CLI**（`qodercn` / `qoder`）的能力：

- `qodercn --acp` / `qoder --acp`：ACP v1 会话与模型推理；
- `qodercn login` / `qoder login`：无头设备授权登录，生成浏览器授权链接；
- 交互式会话内的 `/usage` 斜杠命令（经本机 PTY 只读查询套餐积分与到期时间）与 `qodercn status` / `qoder status`（读取账号邮箱等非敏感身份信息，**绝不读取或回传 token**）。

需要自行准备官方 Qoder CLI 与可用账号。如只需单一站点，可在 `cordis.patch.yml` 中只保留对应实例。国内站账号与配额查询读取 `~/.qoder-cn`（或隔离的 `QODERCN_CONFIG_DIR`）下的本地登录凭据，国际站读取 `~/.qoder`（或隔离的 `QODER_CONFIG_DIR`）；续期与授权均由官方 CLI 处理，两边的登录态、配额与积分互不借用，仅在本地 DSH 与对应官方服务之间流转。

> **代理提醒（`socks5h://`）**：Qoder CLI 的 HTTP 客户端不支持 `socks5h://` scheme。插件在启动前检测到 `socks5h://` 会直接拒绝并提示改用 `http://` 或 `https://` 代理地址（例如把 Clash/Mihomo 混合端口写成 `http://127.0.0.1:7890`）。子进程会自动注入 `NO_PROXY=127.0.0.1,localhost`，避免本地回环 MCP 工具桥被代理劫持。

## 安装

前提：Node.js `>=22.19`。国内站安装 Qoder CN CLI（`npm i -g @qodercn-ai/qoderclicn`，提供 `qodercn` 命令）；国际站安装 Qoder International CLI（`npm i -g @qoder-ai/qodercli` 或 [qoder.com](https://qoder.com) 官方安装器，提供 `qoder` 命令）。两个站点可同时安装使用。

### 方式一：DSH 插件市场索引（推荐）

1. 打开 DSH Web 侧栏 **插件（Plugins）** → 启用 **自定义插件索引（Custom plugin indexes）**；
2. 进入 **发现（Discover）** → **添加索引源（Add index source）**；
3. 填入仓库地址（索引路径与 Git ref 留空）：

```text
https://github.com/lili-luo/dsh-plugin-bundle
```

在列表中找到 **Qoder Model Provider (ACP)** / **Qoder 模型接入（ACP）**（作者 `lili-luo`，目录 `dsh-llm-qoder-acp`）一键安装并更新。

### 方式二：命令行按子目录安装

```sh
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-qoder-acp"
```

### 方式三：本地源码构建安装

```sh
git clone https://github.com/lili-luo/dsh-plugin-bundle.git
cd dsh-plugin-bundle/dsh-llm-qoder-acp
npm install --legacy-peer-deps
npm run build
dsh plugin --profile web add "$(pwd)"
```

安装后重启 Web，模型选择器会出现 **Qoder**（国内）与 **Qoder Intl**（国际）两个分组。在 **设置 → Qoder / Qoder Intl** 对应卡片的账号面板点击 **登录**，会分别生成 `https://qoder.cn/device/selectAccounts?...` 或 `https://qoder.com/device/selectAccounts?...` 官方授权链接——复制到任意设备的浏览器打开确认即可完成登录（本机桌面与无图形界面 VPS 通用）。也可分别使用 `QODERCN_PERSONAL_ACCESS_TOKEN` / `QODERCN_SERVICE_ACCOUNT_KEY`（国内）或 `QODER_PERSONAL_ACCESS_TOKEN` / `QODER_SERVICE_ACCOUNT_KEY`（国际）环境变量认证（同一站点 PAT 与 SAK 互斥，请勿把密钥提交进任何仓库或配置补丁）。

## 实例与站点参数

`cordis.patch.yml` 同时挂载两个独立实例（国内默认 `llm-qoder-acp`，国际 `llm-qoder-intl-acp` 显式指定 `site: intl` / `provider: qoder-intl` / `displayName: Qoder Intl`）。每个实例拥有各自的运行时、模型目录缓存、进程池、并发闸门、账号池与冷却台账：

| 项 | 国内站 | 国际站 |
|---|---|---|
| 实例 id / 设置卡 key | `llm-qoder-acp` | `llm-qoder-intl-acp` |
| 设置页 section id / UsagePill id | `qoder-acp` / `qoder-acp-usage` | `qoder-intl-acp` / `qoder-intl-acp-usage` |
| provider（路由 id） | `qoder` | `qoder-intl` |
| 显示名（设置卡顺序 order） | `Qoder`（45） | `Qoder Intl`（46） |
| Typert 服务（各 10 个直连方法） | `qoderAcp` | `qoderIntlAcp` |
| CLI 二进制 | `qodercn`（回退 `qoderclicn`） | `qoder`（回退 `qodercli`） |
| 设备授权登录域名 | `https://qoder.cn/device/selectAccounts` | `https://qoder.com/device/selectAccounts` |
| 默认登录态目录（隔离变量） | `~/.qoder-cn`（`QODERCN_CONFIG_DIR`） | `~/.qoder`（`QODER_CONFIG_DIR`） |
| 强制文件凭据存储 | `QODERCN_FORCE_FILE_STORAGE=true` | `QODER_FORCE_FILE_STORAGE=true` |
| 凭证环境变量（互斥） | `QODERCN_PERSONAL_ACCESS_TOKEN` / `QODERCN_SERVICE_ACCOUNT_KEY` | `QODER_PERSONAL_ACCESS_TOKEN` / `QODER_SERVICE_ACCOUNT_KEY` |
| 工具命名空间（`_meta`） | `qodercn` | `qoder` |
| 本地缓存根目录 | `$DSH_HOME/storages/qoder-acp` | `$DSH_HOME/storages/qoder-intl-acp` |

## 核心能力

### 1. 原生 ACP v1 + 六层启动隔离（DSH 持有工具）

CLI 以固定参数启动，内置文件/终端工具被关闭，DSH 工具经每会话独立的 loopback MCP 暴露为 `mcp__<server>__<name>`（server 名为随机 `dsh_<16 hex>`）：

```text
<qodercn 或 qoder> --acp --strict-mcp-config --allowed-mcp-server-names <server> \
  --setting-sources local --disable-builtin-skills \
  --settings '{"autoMemoryEnabled":false,"autoMemoryUserScopeEnabled":false,"mcp":{"lazyLoad":false}}' \
  --allowed-tools 'mcp__<server>__*' --system-prompt '<bridge prompt>' --tools ''
```

| 层 | 机制 | 作用 |
|---|---|---|
| 1 | `--tools ""`（argv 末尾） | 剥离 CLI 内置 Bash/Read/Edit 等工具，保留注入的 `mcp__*` |
| 2 | `--strict-mcp-config --allowed-mcp-server-names <server>` + `--setting-sources local` + `--disable-builtin-skills` | 只加载本会话随机的 DSH MCP server，屏蔽外部 MCP/skills 污染，同时保留登录态读取 |
| 3 | `--settings` 关闭 autoMemory 与 MCP lazyLoad + 环境 `QODER_FORCE_FILE_STORAGE=true` | 注入的 DSH 工具直接平铺进一级工具清单，无 `ToolSearch` 二跳，无钥匙串弹窗阻塞 |
| 4 | `--allowed-tools 'mcp__<server>__*'` | 仅预授权本会话 MCP 工具，正常调用 0 次权限弹窗，真实审批与沙箱在 DSH 侧执行 |
| 5 | `--system-prompt <bridge prompt>` | 精简桥接提示词替换 CLI 默认提示词，完整 DSH 系统提示经首条 `<dsh_context>` 传入，避免 `ARG_MAX` 溢出 |
| 6 | 纵深防御权限分类器 `permissionTarget()` | 兜底校验 `session/request_permission`：只放行本会话已声明的 `mcp__<server>__<tool>` 且 `rawInput` 为普通对象；其余一律 `cancel`（失败关闭） |

### 2. 回环 HTTP / stdio 双传输 MCP 桥

- **`auto`（默认）**：`initialize` 宣告 `mcpCapabilities.http === true` 时走 **Streamable HTTP** 直连（`http://127.0.0.1:<port>/mcp/<tenant>`，SSE 流实时转发 keepalive 与工具进度），否则自动降级 stdio 垫片 `lib/mcp-stdio.js`。
- **`http` / `stdio`**：可在设置页实时强制指定传输方式。
- **安全边界**：桥只监听 `127.0.0.1` 临时端口，每会话使用独立 192-bit Bearer secret（`Authorization` 头或 stdio 描述符 `env` 中的 `DSH_MCP_SECRET` 传递），会话结束立即吊销，请求体上限 4 MiB。工具调用挂起时当前 DSH step 以 `finish(tool-calls)` 结束，由 DSH 审批执行后在下一 step 回填，原 ACP turn 继续生成；并行工具按 `parkSettleMs`（默认 250ms）窗口合并。

### 3. 模型倍率徽标与 `/usage` 剩余额度

- **模型倍率徽标**：解析模型描述或 `_meta.credits` 中的积分倍率（如 `0.00x` → `Free` 绿色、`0.3x` 中性、`1x` 信息色、`4x`/`8x` 警示色），通过 DSH 原生 `LlmModelBadge` 直接显示在模型选择器条目旁；支持 `low/medium/high/max` 思考档位映射与写后读回自检（读回不一致抛 `INVALID_MODEL_CONFIG`，绝不带错配置生成）。
- **输入框右侧 UsagePill（`qoder-acp-usage` / `qoder-intl-acp-usage`）**：仅在当前会话选中对应 provider（`qoder` 或 `qoder-intl`）时显示，触发条展示 `Qoder[/ Qoder Intl] · 本会话 <消耗> 积分`（0 消耗明确显示 0，未知显示 `—`）+ 账号剩余额度比例进度条（`remaining / total`，无总额时取有效分组总额，剩余比例 ≤10% 红、≤25% 黄，未知总额不画条）以及「排队中」徽标；上下文占用不再重复显示在药丸触发条上。点击展开双段 Popover 查看账号邮箱、剩余积分与套餐徽标、套餐/附加包/团队包分组进度条、到期时间、刷新按钮，以及状态、模型、上下文占比、缓存命中、本会话消耗积分与更新时间；title 悬浮提示汇总排队、剩余积分、剩余比例、本会话消耗与上下文占比。
- **设置页额度摘要**：顶部卡片直接显示剩余额度并支持展开明细，账号面板每行也有独立「额度」按钮。
- **额度读取口径**：账号剩余积分、套餐与到期时间通过后台 POSIX PTY 驱动官方 CLI `/usage` 读取（2 分钟内存+磁盘缓存、单飞去重；Windows 无 PTY `/usage` 时仍正常显示会话内积分消耗与上下文占用）。
- **本会话消耗口径**：按 DSH 主会话累计已观测积分，同一 ACP 会话只记录累计值的正增量；切模型、账号或重放历史导致 ACP 重建时继续累加，低值或缺失样本不会扣减。暂不合并独立子代理费用，也不跨宿主重启持久化账本。额度刷新失败但保留旧余额时显示「上次额度 / 上次结果」，失败时间不冒充成功更新时间。

### 每日签到（社区接口，默认关闭自动签到）

在 **设置 → Qoder / Qoder Intl → 每日签到** 可对单账号或全部启用账号执行签到，查看每个账号的结果，并保存自动签到开关与北京时间 `HH:MM`（默认关闭，时间 `10:05`）。只有宿主运行期间才执行定时任务；重启后按持久化窗口记录去重，失败退避，不高频重复领取。

- **独立鉴权**：签到需显式配置 PAT 或 Bearer；可复用该账号已经显式配置的站点 PAT 环境变量。不读取或解密加密的 CLI 登录态，CLI 浏览器登录成功不代表签到鉴权已配置。凭据与真实设备头仅存于插件本机私有文件，不返回到状态面板。
- **真实设备**：设备 JSON 仅允许本人对应站点的真实 `Cosy-*` 设备信息；不会生成机器指纹或轮换设备绕过限额。缺少设备信息导致活动未下发时会报告需配置设备，不当作已签到。`BLOCKED` 等设备限制不会计作本账号成功。
- **领取范围**：仅领取当前有效的每日通用 100 Credits 活动，不领取升级券、模型专属额度或执行服务端脚本。奖励有效期与资格由上游决定：双区每轮在 UTC+8 `10:00` 刷新；个人付费/试用账号适用，CN 还含会员卡用户，免费与团队账号可能不适用。
- **接口风险**：这是参考 [Qoder-Daily](https://github.com/L0NE-6/Qoder-Daily)、[auto-checkin](https://github.com/iicookies/auto-checkin) 与 [credit-checkin](https://github.com/tuxinlab/credit-checkin) 的协议事实独立实现，并非 Qoder 公开承诺的 API。接口变更、资格与设备风控均可能导致失败；不保证领取到账，也不通过伪造设备、关闭 TLS 校验或解密凭据规避限制。

官方规则：[国际站每日活动](https://docs.qoder.com/events/100credits.md) · [国内站每日活动](https://docs.qoder.cn/zh/events/100credits)。

多账号提醒与签到风险提示均可单独选择「不再提示」，选择按国内/国际站点保存在当前浏览器；需要时可在对应面板点击「显示提醒」恢复。

### 4. 本机与无头 VPS 通用的授权链接登录

- 点击账号「登录」后，`beginLogin` 在后台以无头模式启动官方 `qodercn login` 或 `qoder login`（隔离账号自动带上该账号的 `QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR`），只把可点击的授权链接返回给前端，不依赖本地弹出浏览器。
- 在任意浏览器确认授权后，点击「检测登录」由 `pollLogin` 轮询完成状态、自动关闭登录面板并拉取最新模型目录；支持取消与过期后重新生成链接。

### 5. `QODER_CONFIG_DIR` 多账号隔离与 10605 防风控护栏

- **多账号隔离**：`accounts` 中每个隔离账号的 `home` 作为独立的 `QODERCN_CONFIG_DIR`（国内）或 `QODER_CONFIG_DIR`（国际）传入子进程，配合 `QODER*_FORCE_FILE_STORAGE=true` 将登录凭据写入各自目录，互不覆盖。支持 `priority`（1..999）与 `weight`（1..100）调度、`visibleModels` 按账号收敛可用模型、`useSystemAccount` 保留本机默认 `~/.qoder-cn` / `~/.qoder` 账号。
- **为什么谨慎多开**：Qoder 的 **`10605` / `p4` 排队风控与设备硬件指纹和出口 IP 绑定**，同一台机器上的多个 `QODER_CONFIG_DIR` 账号共享 `machine_id` 与 IP。单号正常使用不受影响，高频并发与频繁跨号重试容易触发排队甚至级联风控。
- **保守护栏默认值**：
  - 单账号并发上限 `maxConcurrentPerAccount = 2`（设置页可选 `1/2/4/8` 或「关闭（不限单账号并发）」）；`0` 仅取消单账号上限，全局请求/进程上限及风控冷却仍生效，高并发可能增加排队风险；
  - `10605` / `queue_failed` / `p4` / `model_queued` 识别为 `RATE_LIMIT` 并带 `isQueueLimit=true` 与 **10 分钟长冷却**（`providerRetryAfterMs = 600000`），**绝不**在 10605 时自动切换账号重放请求；
  - 普通限流（如 429）的自动换号 `rotateOnRateLimit` 默认 `false`，仅手动开启后、且本轮尚未产出任何内容块时才对非 10605 限流透明切换账号；
  - 会话进程模型为 process-per-session（主对话、子代理独立进程互不干扰），主会话空闲 8 分钟、子代理空闲 45 秒自动回收，插件启动与退出时自动清理孤儿 `--acp` / stdio 桥进程。
- **并发名额、模型切换与配置写入稳定性**：
  - **工具停泊不占模型执行名额**：完整发出 `finish(tool-calls)` 后释放本轮账号并发许可，子代理等其它会话可使用该名额；工具结果回填前按同一账号重新准入，真实生成阶段仍遵守 `maxConcurrentPerAccount`，超时或取消不会绕过限制或泄漏名额。
  - **模型切换重新选账号**：已绑定账号不允许新模型时，按原账号池策略重新选择可服务该模型的账号，避免同一会话反复报 `UNKNOWN_MODEL`。
  - **设置先校验、先落盘再生效**：写入前按合并后的有效配置校验账号布局（包括系统账号 `default` 冲突），成功落盘后才更新运行时；新账号自动 id 与规范化字段在落盘前确定；校验失败、写入失败或设置不可写时保留原运行时状态不变。

## 配置项

所有 `volatile` 字段（`contextWindow`、`defaultEffort`、`mcpTransport`、`maxConcurrentPerAccount`、`visibleModels`、`accounts`、`systemProfile`、`rotateOnRateLimit`）均可在设置页实时修改：先校验并写入 profile patch，落盘成功后应用到运行时，无需重启插件。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `site` | `cn` | 登录区：`cn` 驱动 `qodercn`，`intl` 驱动 `qoder`（国际实例在 patch 中显式写 `intl`） |
| `provider` | `qoder` | 路由 id（国际实例在 patch 中写 `qoder-intl`） |
| `displayName` | `Qoder` | 模型选择器与设置卡片标题（国际实例写 `Qoder Intl`） |
| `command` | `""` | `qodercn` 或 `qoder` 可执行文件绝对路径；空则按当前站点自动探测 entry shim、`PATH` 与常见安装目录（Windows 支持 `.cmd`） |
| `configDir` | `""` | DSH 侧工作区与模型目录缓存根；空则 `$DSH_HOME/storages/qoder-acp`（国际为 `qoder-intl-acp`） |
| `extraEnv` | `{}` | 额外子进程环境变量（不得同时设置 PAT 与 SAK；拒绝 `socks5h://`） |
| `contextWindow` | `0` | 全局上下文窗口覆盖；`0` 使用各模型目录窗口 |
| `defaultEffort` | `high` | 默认思考档位：`low` / `medium` / `high` / `max` |
| `mcpTransport` | `auto` | `auto`（HTTP 优先）/ `http` / `stdio` |
| `maxLiveSessions` | `8` | 常驻 ACP 进程许可上限 |
| `maxConcurrentRequests` | `8` | 实例并发模型请求上限 |
| `maxConcurrentPerAccount` | `2` | `1–16` 为单账号并发上限；`0` 关闭该上限，全局请求/进程限制仍生效 |
| `maxIdleMs` | `900000` | 单轮无进展截止时间（15 分钟），流式输出与工具调用会刷新 |
| `queueNoticeMs` | `45000` | 超过该时长未推进则标记排队疑似，药丸显示提示 |
| `idleSessionTtlMs` / `subagentSessionTtlMs` | `480000` / `45000` | 主会话 / 子代理空闲会话回收时间 |
| `parkSettleMs` | `250` | 并行工具调用归并窗口 |
| `warmup` | `true` | 插件加载时预热探测模型目录 |
| `hiddenModels` / `visibleModels` | `[]` | 隐藏列表（支持 `*` 后缀前缀）与允许清单，`hiddenModels` 优先 |
| `accounts` | `[]` | 隔离账号池列表（`id`/`displayName`/`home`/`env`/`priority`/`weight` 等） |
| `useSystemAccount` | `true` | 是否复用本机默认登录目录（`~/.qoder-cn` 或 `~/.qoder`）作为系统账号 |
| `systemProfile` | `{...}` | 本机默认账号的环境、上下文窗口、可见模型、优先级与权重 |
| `rotateOnRateLimit` | `false` | 非 10605 限流是否自动切换下一账号（默认关闭防风控） |

## 兼容性与限制

- **DSH 版本**：`>=0.2.0-rc.1 <0.3.0-0 || >=0.3.0-rc.3 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`。早期 DSH 0.2 无 `LlmError.fromFailure` 时自动回退构造函数；前端对 `qoderAcp` 与 `qoderIntlAcp` 均优先读取 `remote:<service>`，缺失目标方法时回退 `remote.<service>`；签到工具同时声明 `environment: 'independent'` 与 `host: 'independent'`。
- **无采样参数通道**：ACP 不传 `temperature`、`maxTokens` 等参数；权限一旦拒绝即终止该轮回合（`--allowed-tools` 预授权使正常调用不触发权限请求）。
- **上下文窗口与历史重放**：底层始终静默向 `qodercn` / `qoder` 的 `--acp` 进程传入 `--context-window 1000000` 并默认开启 `QODER_EXPOSE_TOKEN_USAGE=1` 解锁真实 token 与缓存命中计数（Qoder 1.2.4 下支持 1M 的 19 款模型保持百万上下文，仅 `Efficient` 上限 200K）；同时可在输入框模型菜单的「上下文」行实时选择 DSH 档位（`自动 (1M)` / `900K` / `512K` / `256K`），控制上下文占用显示与自动压缩阈值；历史改写/压缩重放预算 1.5 MiB（硬上限 2 MiB），超限显式报错。
- **协议演进**：六层参数与 `_meta` 形状按 Qoder CLI 1.2.x 实测整理，上游变更时可运行 `node tests/probe-real-qoder.mjs` 手动复验。

## 开发

```sh
npm run typecheck   # tsc --noEmit
npm run build       # 编译 src/*.ts → lib/*.js，组合 client.js，拷贝 mcp-stdio.js
npm test            # node --test tests/*.test.mjs（需先 build）
```

测试使用脚本化的假 Qoder ACP agent（`tests/fake-qoder-agent.mjs`）与录制脱敏形状（`tests/fixtures/qoder-acp-shapes.json`）在本地离线运行，不消耗真实积分。

## 社区致谢

本项目在 [LINUX DO](https://linux.do) 社区进行开源推广，感谢社区佬友的交流、反馈与建议。
