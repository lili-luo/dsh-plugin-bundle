# dsh-plugin-bundle

基于 DeepSeek Harness（DSH）的插件组合包。每个目录可以用 `path:` 单独安装。

**[安装与功能对照 · English & 中文](./market/README.md)** · [独立安装包 / Downloads](https://github.com/lili-luo/dsh-plugin-bundle/releases/latest) · [插件索引 / Index](https://raw.githubusercontent.com/lili-luo/dsh-plugin-bundle/main/index.json)

本仓库和 LINUX DO 上的介绍帖已经公开。插件默认采用原生 `native`（Antigravity 执行）与 `cli` 额度查询以对齐官方合规边界，在 `bridge`（DSH 执行）模式下默认开启「提示词混淆」（可在设置页关闭）。封号已经出现，请谨慎使用：目前付费套餐暂时还没有封号，活动、赠送一类套餐封号比较集中。细节见 [dsh-llm-antigravity-acp](./dsh-llm-antigravity-acp)。

| 目录 | 内容 |
|---|---|
| [`dsh-tokenscope`](./dsh-tokenscope) | TokenScope 用量洞察：用日历定位用量高峰，按模型展开供应商明细，支持模型归并、峰谷价与渠道美元估价。独立安装，默认离线，无需计费插件。 |
| [`dsh-llm-antigravity-acp`](./dsh-llm-antigravity-acp) | 用本机官方 `agy acp` 接入 Antigravity，支持 Gemini Helium、模型选择与账号额度。0.4.5 起在 agy ≥ 1.5.32 使用官方上下文策略；查询套餐或可选 Cloud Code 额度时读取本机登录凭据，续期交由官方 CLI 处理。 |
| [`dsh-llm-devin-acp`](./dsh-llm-devin-acp) | Cognition Devin 一级模型提供方：支持 ACP（`devin acp` 原生执行）与反代（直连 `GetChatMessage`、DSH 执行工具、双上下文 Proxy Fusion、历史图片前缀保活及轻量缓存续期）双引擎、账号全量模型与推理强度、多账号池（浏览器登录 / API Key / 本机登录）与自动换号、实时周配额监控。 |
| [`dsh-llm-dumate`](./dsh-llm-dumate) | 百度搭子（DuMate）一级模型提供方：精简呈现 8 款实测稳定主力模型（过滤高频秒限流与冗余马甲，全部支持视觉与思考、底层透明路由与双通道 429 自动切换、工具回图）、浏览器一键登录 / Cookie 校验 / 桌面端只读会话、积分余额监控、每日签到及成长计划自动化。 |
| [`dsh-mistral-pool`](./dsh-mistral-pool) | Mistral Vibe 一级模型供应商与多 Key 池插件：支持官方 `vibe-acp`（`$300` Vibe 池）与直连 HTTP（`$30` Studio 池）一键切换、优先级/权重调度、图形化 Key 管理与 9 款主流模型开箱即用。 |
| [`dsh-llm-qoder-acp`](./dsh-llm-qoder-acp) | Qoder 国内版（`qoder` / `qodercn --acp`）与国际版（`qoder-intl` / `qoder --acp`）一级模型提供方：DSH 自有工具经回环 HTTP/stdio MCP 桥执行，输入框显示本会话消耗积分与账号剩余额度进度；可选每日签到使用社区接口且自动签到默认关闭，多账号与签到提醒均可单独关闭并恢复。 |
| [`dsh-llm-trae`](./dsh-llm-trae) | **TRAE CN（国内版 `trae-cn`）**一级模型提供方：同一 `trae` 路由下支持 **SOLO 直连** 与 **官方 `traecli acp serve`（原生工具 + DSH 工具桥接）** 双引擎，自动检测账号套餐（Free / Lite / Pro / Pro+ / Ultra / Enterprise）并按套餐自动开放或锁定 ACP，对话框模型菜单直选思考强度与上下文，支持多账号池、快过期积分优先调度与可选每日签到。 |
| [`agy-context-unlock`](./agy-context-unlock) | 旧版 CLI 可选工具，会改写二进制，不随插件安装。新版 agy 无需此脚本。 |

## 安装

TokenScope 面向 DSH Web，版本要求、统计口径及迁移步骤见[用量洞察说明](./dsh-tokenscope)。

六个模型插件均支持 DSH `0.2.x`（从 `0.2.0-rc.1` 起）、`0.3.x`（从 `0.3.0-rc.3` 起）和 `0.4.x`（从 `0.4.0-rc.1` 起）。在 DSH `0.3.x` / `0.4.x` 上，请刷新插件市场索引并更新至最新版本，或重新运行下方的 Git 安装命令。

### 方式一：通过 DSH 插件市场（发现页）一键浏览与安装（推荐）

本仓库根目录已提供符合 DSH Format 1 规范的 [`index.json`](./index.json)：

1. 打开 DSH Web 侧栏 **插件（Plugins）** → 在 **实验性插件** 下启用 **自定义插件索引（Custom plugin indexes）**；
2. 切换到 **发现（Discover）** 标签页 → 点击 **添加索引源（Add index source）**；
3. 粘贴本仓库地址（**索引文件路径**与 **Git ref** 留空即可）：

```text
https://github.com/lili-luo/dsh-plugin-bundle
```

添加后即可在发现页搜索、查看详情、一键安装并在后续发版时直接点击 **更新（Update）**。

### 方式二：通过命令行直接安装单个插件

```sh
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-tokenscope"
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-antigravity-acp"
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-devin-acp"
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-dumate"
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-mistral-pool"
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-qoder-acp"
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-trae"
```

协议说明：[Agent Client Protocol](https://agentclientprotocol.com/get-started/introduction)。`agy acp` 的产品说明：[Antigravity CLI ACP](https://antigravity.google/docs/cli/acp/)。

## 社区

本项目在 [LINUX DO](https://linux.do) 社区进行开源推广，感谢社区佬友的交流、反馈与建议。
