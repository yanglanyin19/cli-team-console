[中文](README.md) | **English**

# CLI Team Console (Claude Code Plugin)

This directory follows the official **Claude Code** plugin specification and reuses the shared `dist/server.mjs` built at the repository root.

## Directory Structure

```text
claude-code-plugin/
├── .claude-plugin/
│   └── plugin.json         # Claude Code plugin manifest
├── .mcp.json               # MCP server config (${CLAUDE_PLUGIN_ROOT}/../dist/server.mjs)
├── skills/
│   └── cli-team/           # Auto-discovered agent skill and bundles
├── README.md               # Chinese guide
└── README.en.md            # English guide
```

## Setup & Validation

1. Build the shared server at the repository root (Node `>=22`):
   ```sh
   npm run build
   ```
2. Validate the plugin manifest and layout:
   ```sh
   claude plugin validate ./claude-code-plugin
   ```
3. Launch Claude Code with this plugin directory:
   ```sh
   claude --plugin-dir ./claude-code-plugin
   ```

> Note: On Windows, if the default `node` on `PATH` is older than 22, replace `"command": "node"` in `.mcp.json` with the absolute path to Node `>=22`.
