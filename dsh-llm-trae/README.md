# dsh-llm-trae (TRAE CN / 国内版 `trae-cn`)

> **站点说明**：本插件面向 **TRAE 国内版（`trae.cn` / `trae-cn`）**，不支持 TRAE 国际版（`trae.ai`）。

把 **TRAE CN** 接入为 DeepSeek Harness 的一级模型 provider，在同一个 `trae` 路由与账号池下同时支持 **TRAE CN SOLO 直连** 与 **官方 TRAE CLI ACP（`traecli acp serve`）** 双引擎，并根据账号实际套餐自动决定是否开放 ACP。

## 特性

- **自动套餐检测与 Fail-Closed ACP 门控**：
  - 自动调用 `GET /trae/api/v2/pay/ide_user_pay_status`（与官方 `traecli` 同源）、结合 `web_user_ent_usage` 的 `subscription_extra` 订阅包及 `GetUserInfo.EnterpriseID`，准确识别每个账号的套餐档位（`Free` / `Lite` / `Pro` / `Pro+` / `Ultra` / `Trial` / `Enterprise`）。
  - **自动开放与锁定**：账号池内存在至少 1 个已启用、已登录的 **Lite / Pro / Pro+ / Ultra / Enterprise** 账号且本机检测到 `traecli` 时，自动解锁 ACP 模式；仅含免费版（`Free` / `Trial`）、套餐未确认（`unknown`）或缺少 `traecli` 时，自动锁定回 `SOLO 直连`（`ACP_PLAN_REQUIRED` 硬拒绝越权切换）。
  - **运行期 1005 兜底**：若付费账号到期或上游 `traecli` 返回 `会员可使用 CLI 功能`（`code=1005` / `login_blocked`），立即锁定该账号并过滤失败前警告噪声，自动切换到池内下一个付费账号或锁回 SOLO。
- **双 ACP 执行模式 + SOLO 直连**：
  - **`solo`（SOLO 直连）**：直连 `trae-api-cn.mchost.guru` HTTP + SSE，所有账号（含 Free）开箱即用，无需本机 CLI。
  - **`acp_native`（CLI ACP · 原生工具）**：驱动本机官方 `traecli acp serve`，由 TRAE CLI 执行原生文件/命令工具并按需挂载 DSH 补充 MCP 工具；支持 `auto` / `default` / `ask_risky` / `plan` / `bypass_permissions` 权限模式与 DSH 沙箱策略联动。
  - **`acp_bridge`（CLI ACP · DSH 桥接）**：禁用 TRAE CLI 全部内置读写与 Shell 工具，在隔离临时目录运行并通过本机回环 Streamable HTTP / stdio MCP 桥把所有工具调用与权限审批统一交由 DSH 接管（`session/request_permission` 严格 fail-closed）。
  - **零重复登录**：复用账号池已登录的 OAuth 凭据，按账号自动隔离同步到 `<configDir>/acp-homes/<accountId>/.trae/cli/auth.json`（`0600`），不污染宿主 `~/.trae`。
- **对话框模型菜单直选思考强度与上下文**：
  - 精简「设置 → TRAE」页面，移除冗余的全局默认思考与上下文窗口表单行。
  - 在对话框模型选择器菜单内直接自选 **推理等级（思考强度）** 与 **上下文窗口**（`满血·按模型` / `1M` / `500K` / `200K`）；套餐解锁 ACP 后，菜单内自动浮现 **运行模式** 切换行（锁定时自动隐藏）。
- **双通道登录与多账号池调度**：
  - 支持浏览器 PKCE S256 OAuth 登录（含远程手动粘贴回调 URL）与手动导入 `Cloud-IDE-JWT` / JSON。
  - 混合账号池中，ACP 模式自动只把请求路由给有付费/企业权益的账号，不会触碰 Free 账号；SOLO 模式按优先级、快过期积分优先、余额与会话粘性调度，支持输出前自动换号。
- **可选每日签到**：默认关闭定时自动签到，可在「设置 → TRAE」手动签到或开启定时（按北京时间、UID 去重，识别 `9095` / `9074`）。

## TRAE CLI (`traecli`) 安装

使用 ACP 模式需要本机安装官方 TRAE CN CLI（插件会自动探测 `~/.local/share/traecli/current/traex`、`~/.local/bin/traecli`、`PATH` 与 Homebrew 路径）：

- macOS / Linux：
  ```sh
  sh -c "$(curl -fsSL https://trae.cn/trae-cli/install_v2.sh)"
  ```
- Windows (PowerShell)：
  ```powershell
  irm https://trae.cn/trae-cli/install_v2.ps1 | iex
  ```

免费版（Free）账号无需安装 `traecli`，可直接使用 `SOLO 直连` 模式。

## 推理强度与 Max Mode 映射

| TRAE 档位 | DSH effort | 菜单显示 | SOLO 通道 | ACP 通道 (`set_config_option`) |
| --- | --- | --- | --- | --- |
| `light` | `low` | Low | `reasoning_effort: "light"` | `reasoning_effort: "low"` + `context_window: "standard"` |
| `medium` | `medium` | Medium | `reasoning_effort: "medium"` | `reasoning_effort: "medium"` + `context_window: "standard"` |
| `high` | `high` | High | `reasoning_effort: "high"` | `reasoning_effort: "high"` + `context_window: "standard"` |
| `extra_high` | `xhigh` | Extra High | `reasoning_effort: "extra_high"` | `reasoning_effort: "xhigh"` + `context_window: "standard"` |
| Max Mode | `max` | Max | `extra_high` + `__max` 变体 + `model_auto_selection` | 最高思考档（如 `xhigh`）+ `context_window: "max"` |

- `max` 档代表长上下文 Max Mode，不作为默认思考档位自动开启；普通默认档落在模型实际支持的最高普通思考档。
- `support_thinking: false` 的模型不暴露推理等级行。

## 积分明细的聚合显示

`TraeCreditsReader` 按「套餐名 + 是否可用」合并同名权益包（如连续多日领取的 `每日签到`），保留最早到期日与跨日区间（如 `12-28 → 01-01`），并将「可用」与「客户端专用」分开展示。同时在过滤零积分包之前提取 `product_extra.subscription_extra` 订阅元数据供套餐检测器使用。

## 风险提示

- **SOLO 直连模式**通过非官方接口接入 TRAE CN SOLO 通道；**ACP 模式**驱动官方 `traecli acp serve`（需 Lite 及以上会员或企业版）。
- 仅供个人学习与测试使用，请遵守服务条款并合理控制并发频率。

## 安装

通过社区插件合集（`lili-luo/dsh-plugin-bundle`）安装 **TRAE CN (`trae-cn`)**：

```sh
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-trae"
```

本地开发构建与测试：

```sh
cd dsh-llm-trae
node scripts/build.mjs
node scripts/build.mjs --check
npm test
```
