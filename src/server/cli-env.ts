/**
 * Qoder 桌面宿主会把自己的 `QODER_CONFIG_DIR`（通常是 `~/.qoder-cn`）导出给
 * 子进程，但 qodercli 的登录凭据存放在它自己的默认目录（`~/.qoder`）。若原样
 * 继承，qodercli 会到 `.qoder-cn` 下找不到凭据而报告 "Not logged in"，导致
 * 模型列表为空、任务直接失败。对 qoder 提供方在 spawn 时移除该变量，让 CLI
 * 回落到自己的默认配置目录。
 */
export function providerSpawnEnv(providerId: string): NodeJS.ProcessEnv {
  if (providerId !== "qoder") return { ...process.env }
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.QODER_CONFIG_DIR
  return env
}