[中文](README.md) | **English**

# CLI Team Console (Antigravity Plugin)

This directory contains only the **Antigravity plugin specification files**. Source code, build output, and skills are shared from the repository root (`src/`, `dist/`, `skills/cli-team/`).

## Directory Structure

```text
.antigravity-plugin/
├── plugin.json         # Antigravity plugin manifest
├── mcp_config.json     # MCP server config (reuses root dist/server.mjs)
├── assets/logo.svg     # Plugin icon
├── README.md           # Chinese guide
└── README.en.md        # English guide
```

## Build & Local Install

Run from the repository root (Node `>=22`):

```sh
npm run build
npm run sync:antigravity
```

This assembles the manifest, icon, latest `dist/`, and `skills/cli-team/` into `~/.gemini/config/plugins/cli-team-console/`. Antigravity discovers it automatically and exposes **CLI 团队控制台** in both the left sidebar (`global`) and side-pane `+` menu (`aux_pane`).
