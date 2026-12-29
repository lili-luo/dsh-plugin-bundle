# dsh-llm-dumate

把本机已登录的百度搭子（DuMate）接入 DeepSeek Harness，作为一级模型 provider。聊天请求走桌面端同款网关 `https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions`，花的是这个百度账号自己的积分。

不必安装百度搭子桌面端。插件提供完整的 **设置 → 百度搭子** 可视化管理面板、**设置 → 模型** 卡片扩展与**对话输入框状态栏**，无需手动改配置文件即可完成登录、签到与模型筛选。

## 面板功能

**宿主依赖 / Host requirements**：`llm`。0.2.2 起只在宿主入口的 `inject` 命名导出声明必需服务；补丁负责挂载原有入口。0.2.3 起支持 DSH `0.4.0-rc.1` 起的 0.4 系列（兼容 `remote:dumate` / `remote.dumate` 双服务键并为 `dumate_login` 声明 `host: 'independent'`），同时保留原有 0.2 / 0.3 兼容范围。The provider uses a Baidu session, can launch a browser for sign-in and stores imported sessions locally. Chat and optional tasks can spend account points.

- **账号与连接**：实时展示登录状态、账号昵称、凭证来源（浏览器 0600 本地会话 / 桌面端只读 / 手动 Cookie / 环境变量）、网关令牌有效期与账号积分总览；支持**浏览器一键登录**（带实时进度条与取消）、**粘贴 Cookie 实时校验并本地 0600 保存**，以及**退出登录**。
- **每日签到**：展示今日签到状态与累计天数，支持**立即签到**与**启动自动签到**开关。
- **成长计划与抽奖**：读取百度搭子「搭子充能计划」任务清单与剩余抽奖次数；支持**一键做任务**（自动完成网页支持的 `QUERY_INPUT` / `USE_SKILL` 任务，使用 `qwen3.5-35b-a3b` 超低耗仅约 `0.01` 积分完成匹配消息）与**手动抽奖**，并自动回读最新奖励与积分余额；需客户端/手动的任务单独折叠展示。
- **对外可用模型**：按实测输出积分费率从低到高展示全部模型，附带 `视觉` / `思考` 标签与 `pt/k` 费率，支持行内快捷删加、搜索弹窗批量勾选、恢复默认与**模型名显示费率**开关。
- **高级连接设置**：折叠收纳自定义网关地址、桌面端数据目录与本地凭证路径诊断。
- **对话状态栏**：选中百度搭子模型时自动在输入框右侧展示账号 / 积分与快捷签到入口，切换其他提供方自动隐藏。

也可以继续在对话里调用 `dumate_login` 工具、设置环境变量 `DUMATE_COOKIE`，或复用已经登录过的桌面端（只读 `~/Library/Application Support/qianfan-desktop-app`，不修改它）。浏览器/粘贴 Cookie 登录保存在 `~/.dsh/storages/dsh-llm-dumate/session.json`（权限 `0600`）。

## 模型

登录后会自动调用搭子网关实时目录接口（`GET /gateway/apis/v1/models`）同步最新模型、上下文/输出上限、图文/工具图片模态与官方 `thinking` 思考档位，并缓存至 `~/.dsh/storages/dsh-llm-dumate/catalog-cache.json`；离线或尚未同步时降级读取桌面端 `opencode.json` 或内置低费率优先名单。

目录会自动过滤内部任务槽、已下线兜底马甲（`glm-5`、`deepseek-v4-flash-0731`、`qwen2.5-vl-32b-instruct`、`ernie-4.5-turbo-vl-32k`、`qwen3.5-397b-a17b`）、表面自动路由马甲（`model-text` / `model-mm` / `dm-auto-model/*`）以及公网高频秒限流模型（`deepseek-v4-pro`、`glm-53`、`glm-53-flash`、`kimi-k3`），只向用户呈现 **8 个实测稳定、全支持视觉与思考的真实模型 ID**：

- **8 个稳定主力模型**：`qwen3.5-35b-a3b`、`qwen3.5-27b`、`qwen38-flash`、`doubao-seed-2-0-pro`、`qwen3.8-max`、`deepseek-v41-flash`、`qwen4-max`、`kimi-k31`（自定义网关模式下仍可放开受限模型）。
- **底层透明路由与 429 双通道切换**：界面只展示真实模型 ID；其中 `deepseek-v41-flash` 底层优先走同后端官方 L0 通道（`dm-auto-model/text.L0`，实跑 `deepseek-v4.1-flash-low-latency-1017`、同费率 `2 pt/k`、不易 429 且支持工具回图），`deepseek-v41-flash` / `qwen4-max` / `kimi-k31` 任一通道遇长冷却 429 时自动无感切换至同后端备用通道。
- **思考强度按后端族精确匹配（全部 8 款均支持可切换思考）**：`kimi-k31`（`off / low / medium / high`）、`deepseek-v41-flash`（`off / high / max`）、`qwen38-flash` / `qwen3.8-max` / `qwen4-max` / `qwen3.5-35b-a3b` / `qwen3.5-27b` / `doubao-seed-2-0-pro`（开关 `off / on`）；关闭思考时显式下发 `reasoning_effort: "none"` + `thinking: { type: "disabled" }`。
- **图文多模态与工具回图**：全部 8 款均支持用户消息图片；7 款实测支持工具结果图片（`qwen3.5-27b`、`qwen38-flash`、`doubao-seed-2-0-pro`、`qwen3.8-max`、`deepseek-v41-flash`、`qwen4-max`、`kimi-k31`），`qwen3.5-35b-a3b` 对工具图片会超时已自动安全降级。

## 配置

| 字段 | 作用 |
| --- | --- |
| `userDataDir` | 桌面端数据目录，留空则按系统默认路径；也可用 `DUMATE_USER_DATA_DIR` |
| `manualCookie` | 没有桌面端时的 Cookie 兜底（推荐在面板中直接登录或粘贴校验，保存至 `0600` 会话文件） |
| `gatewayUrl` | 对话地址，留空用官方网关；也可用 `DUMATE_GATEWAY_URL` |
| `enabledModelIds` | 要显示的模型 id，留空显示全部 |
| `showRateInModelName` | 模型名后面是否带上 `pt/k` |
| `autoCheckin` | 启动后领取当日签到积分 |

网关要求桌面端 User-Agent。请求仍带 `x-dsh-user-agent`，值为 DSH 的产品标识。
