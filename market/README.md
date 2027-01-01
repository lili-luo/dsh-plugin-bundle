# DSH plugins · 插件目录

Install only the plugins you want. These are community integrations, not official provider releases. Each folder contains an independent MIT-licensed DSH bundle. The repository root is a workspace, **not** an all-in-one installer.

七个插件均可独立安装。打开 **插件 → 发现 → 添加索引源**，使用下列地址。没有「发现」时先在插件页启用「自定义插件索引」。安装时请核对作者 `lili-luo`、仓库和子目录。

In **Plugins → Discover → Add index source**, paste the URL below. If Discover is missing, enable **Custom plugin indexes**. Confirm the author, repository and subdirectory before installing.

```text
https://raw.githubusercontent.com/lili-luo/dsh-plugin-bundle/main/index.json
```

| Plugin · 插件 | What it does · 用途 | Setup and data · 配置与数据 |
| --- | --- | --- |
| [Antigravity ACP](../dsh-llm-antigravity-acp) | Select Gemini and Claude through the local Antigravity CLI. 通过本机 CLI 选择模型与推理强度。 | Requires `agy` and sign-in. Account and quota checks can read local credentials. 默认原生模式；可选桥接模式会改写部分提示。见插件风险说明。 |
| [Devin ACP](../dsh-llm-devin-acp) | Switch between Devin's ACP execution and DSH-managed tools with a shared model catalog. 切换执行引擎并查看账号配额。 | Native mode requires `devin acp`; proxy mode uses account credentials for direct API requests. 登录信息保存在本机，所选引擎决定工具执行方。 |
| [Baidu DuMate · 百度搭子](../dsh-llm-dumate) | Manage a signed-in DuMate account, model selection and points in DSH. 在设置中登录、选模型和查看积分。 | Uses Baidu services and the account's quota. Browser sign-in stores a local session. 部分任务会发送请求并消耗积分。使用本仓库的子目录，勿按无作用域的同名 npm 包安装。 |
| [Mistral Key Pool](../dsh-mistral-pool) | Configure Mistral Vibe ACP or HTTP and route requests by priority and weight. 按优先级和权重分配密钥。 | Requires your own keys; ACP also needs `vibe-acp`. Direct mode runs a loopback proxy. 密钥保存在本地，代理只应监听回环地址。 |
| [Qoder CN / Intl ACP](../dsh-llm-qoder-acp) | Connect China (`qodercn --acp`) and International (`qoder --acp`) as separate providers with DSH-managed tools. 输入框显示本会话消耗积分与账号剩余额度进度；支持单账号/一键每日签到及可配置自动签到。 | Each site requires its official CLI and separate sign-in. 签到使用未公开社区接口，需单独配置 PAT/Bearer 与本人真实设备信息，自动签到默认关闭；提醒可按站点关闭并恢复。 |
| [TRAE CN (`trae-cn`) · Proxy + CLI ACP](../dsh-llm-trae) | Connect TRAE China (`trae.cn`) via Proxy mode or official `traecli acp serve` (native + DSH bridge) with automatic plan-based ACP gating and composer-inline effort/context selection. 仅支持 TRAE 国内版（`trae-cn`）；支持反代模式与 CLI ACP，自动按账号套餐（Free / Lite+ / 企业版）开放或锁定 ACP，对话框直选思考强度与上下文。 | Free accounts run in Proxy mode without local CLI; ACP modes unlock automatically when a Lite+/Enterprise account and local `traecli` are detected. Credentials stay local (`0600`) with isolated per-account `$TRAE_HOME`. 自动签到默认关闭。 |
| [TokenScope · 用量洞察](../dsh-tokenscope) | See a daily heatmap, group models and compare provider-specific USD estimates. 按日追踪用量、模型来源和估价。 | Local SQLite index, no API key. Optional public price sync contacts models.dev. 估价并非实付账单，默认离线。 |

## Distribution · 分发

The [source index](../index.json) pins a commit for each version. The [latest release](https://github.com/lili-luo/dsh-plugin-bundle/releases/latest) contains seven individual archives plus `SHA256SUMS`. Use one installation source per plugin. Do not enable both the Git bundle and a scoped npm build of the same plugin in one profile.

索引中的版本固定到具体提交。可选下载安装包并核对 `SHA256SUMS`，解压后通过「添加插件」选择含清单的 `package` 目录。旧版 Git 用户继续通过原索引更新即可。请勿同时启用同一插件的 Git 与 npm 两个副本。各目录中的兼容范围以 `engines.dsh` 为准。

## Provider settings · 模型设置

Screenshots of the actual settings components rendered in an offline test host with sample data. These do not represent live accounts, prices or quotas. 下图由插件实际设置组件在离线测试环境中渲染，账号、模型与额度均为示例；不同版本的宿主控件可能略有差异。

| Antigravity ACP · 模型与执行方式 | Devin ACP · 登录与模型选择 |
| --- | --- |
| ![Antigravity settings](shots/dsh-llm-antigravity-acp.png) | ![Devin settings](shots/dsh-llm-devin-acp.png) |
| **DuMate · 账号与模型** | **Mistral · 路由与密钥池** |
| ![DuMate settings](shots/dsh-llm-dumate.png) | ![Mistral routing](shots/dsh-mistral-pool.png) |
| **Qoder Intl · 模型与额度** | |
| ![Qoder Intl settings](shots/dsh-llm-qoder-acp.png) | |

## TokenScope · 公共价目表示例

Public catalog search and peak pricing preview in DSH Web. These are examples, not live quotes. 真实界面的局部截图，仅展示公开价格，已移除同步时间，不含会话或账号数据。

![Public catalog search · 搜索公开价目表](shots/tokenscope-catalog.jpg)

![Peak price preview · 峰谷价预览](shots/tokenscope-peak.jpg)
