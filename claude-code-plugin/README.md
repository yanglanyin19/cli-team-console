**中文** | [English](README.en.md)

# CLI 团队控制台（Claude Code 插件）

本目录遵循 **Claude Code** 官方插件规范，直接复用仓库根目录的通用构建产物 `dist/server.mjs`。

## 目录结构

```text
claude-code-plugin/
├── .claude-plugin/
│   └── plugin.json         # Claude Code 插件清单
├── .mcp.json               # MCP Server 配置（通过 ${CLAUDE_PLUGIN_ROOT} 指向根目录 dist/server.mjs）
└── skills/
    └── cli-team/           # cli-team 技能与 bundles（由 Claude Code 自动发现）
```

## 前置条件与加载方式

1. 确保仓库根目录已完成构建（Node `>=22`）：
   ```sh
   npm run build
   ```
2. 本地校验插件结构：
   ```sh
   claude plugin validate ./claude-code-plugin
   ```
3. 以本地插件目录方式启动 Claude Code：
   ```sh
   claude --plugin-dir ./claude-code-plugin
   ```

> 说明：Windows 环境若 PATH 中默认 `node` 低于 22，可将 `.mcp.json` 中的 `"command": "node"` 替换为 Node `>=22` 的绝对路径。
