**中文** | [English](README.en.md)

# CLI 团队控制台（Codex 适配）

本目录仅保留 **OpenAI Codex CLI** 的接入配置模板，直接复用仓库根目录的单一构建产物 `dist/server.mjs` 与技能 `skills/cli-team/`。

## 接入步骤

1. 在仓库根目录构建（需 Node `>=22`）：
   ```sh
   npm run build
   ```
2. 参考 `config.toml.example`，将 `[mcp_servers.cli-team-console]` 合并进 `~/.codex/config.toml`，并把 `<REPO_ROOT>` 替换为仓库绝对路径。
3. 如需让 Codex 加载团队编排技能，可将仓库根目录 `skills/cli-team/` 复制或链接到 Codex 的 skills 目录。
