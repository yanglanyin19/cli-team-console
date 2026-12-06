[中文](README.md) | **English**

# CLI Team Console (Codex CLI Adapter)

This directory provides the **OpenAI Codex CLI** MCP integration template, reusing the shared `dist/server.mjs` and `skills/cli-team/` from the repository root.

## Integration Steps

1. Build the shared server at the repository root (Node `>=22`):
   ```sh
   npm run build
   ```
2. Merge `[mcp_servers.cli-team-console]` from `config.toml.example` into `~/.codex/config.toml`, replacing `<REPO_ROOT>` with your repository's absolute path.
3. Optionally copy or link `skills/cli-team/` from the repository root into your Codex skills directory.
