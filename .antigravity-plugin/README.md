**中文** | [English](README.en.md)

# CLI 团队控制台（Antigravity 插件）

本目录仅保留 **Antigravity 插件规范文件**，源码与技能统一复用仓库根目录的单一主干（`src/`、`dist/`、`skills/cli-team/`）。

## 目录结构

```text
.antigravity-plugin/
├── plugin.json         # Antigravity 插件清单
├── mcp_config.json     # MCP Server 配置（复用根目录 dist/server.mjs）
├── assets/logo.svg     # 插件图标
└── README.md           # 本说明
```

## 构建与本机安装

在仓库根目录执行：

```sh
npm run build
npm run sync:antigravity
```

脚本会把本目录的清单/图标与根目录最新的 `dist/`、`skills/cli-team/` 组装到 `~/.gemini/config/plugins/cli-team-console/`，Antigravity 会自动发现并加载。
