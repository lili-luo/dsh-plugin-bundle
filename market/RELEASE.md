## DSH 插件合集 · Individual plugins

每个 `.tgz` 都是独立插件，按需选择。无需将整个仓库作为插件安装。建议通过 [DSH 自定义索引](https://raw.githubusercontent.com/lili-luo/dsh-plugin-bundle/main/index.json) 获取兼容的版本。

| Archive | 功能 / Purpose |
| --- | --- |
| `dsh-llm-antigravity-acp.tgz` | Antigravity CLI · Gemini and Claude via ACP |
| `dsh-llm-devin-acp.tgz` | Devin 原生或代理模式 · Native ACP or proxy |
| `dsh-llm-dumate.tgz` | 百度搭子 · Baidu DuMate model provider |
| `dsh-mistral-pool.tgz` | Mistral 密钥池 · Priority and weighted routing |
| `dsh-llm-qoder-acp.tgz` | Qoder 国内 + 国际 · session spend / remaining quota, optional daily community check-in (auto off), dismissible notices |
| `dsh-llm-trae.tgz` | TRAE CN (`trae-cn`) · SOLO direct + official `traecli` ACP (native + DSH bridge), automatic plan-based ACP gating, composer effort/context selection |
| `dsh-tokenscope.tgz` | 用量日历与费用估算 · Usage calendar and local estimates |

`manifest.json` records each package's version, pinned source commit and integrity. Verify the downloads with `shasum -a 256 -c SHA256SUMS` (macOS) or `sha256sum -c SHA256SUMS` (Linux) in a directory containing all seven files. For a single download, compare its SHA-256 with the corresponding line.

解压后在「添加插件」选择含清单的 `package` 子目录。各模型对应的账号、CLI 和订阅仍需自行准备。安装前查看[使用说明和权限](https://github.com/lili-luo/dsh-plugin-bundle/blob/main/market/README.md)。
