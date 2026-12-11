/**
 * Qoder 桌面宿主会把自己的 `QODER_CONFIG_DIR`（通常是 `~/.qoder-cn`）以及
 * SDK worker 相关变量导出给子进程。qodercli 的登录凭据存放在它自己的默认目录
 * （`~/.qoder`）：保留 `QODER_CONFIG_DIR` 会让 CLI 到 `.qoder-cn` 下找不到凭据
 * 而报告 "Not logged in"；保留 `QODER_AGENT_SDK_*` / `QODER_SDK_*` /
 * `QODERCLI_RUNTIME_PACKAGING` 会让 CLI 误判为桌面版拉起的 SDK worker 会话，
 * 直接报 `sdk_worker_removed`。
 *
 * 因此只对 qoder 剔除这些宿主注入变量，让 CLI 回落到自己的默认配置目录和
 * 普通 headless 路径；其它 provider 的 env 原样保留。`QODER_SDK_AUTH_PAYLOAD_FILE`
 * 只按变量名剔除，绝不读取其文件内容。
 */
const QODER_HOST_ENV_KEYS = ["QODER_CONFIG_DIR", "QODERCLI_RUNTIME_PACKAGING"] as const
const QODER_HOST_ENV_PREFIXES = ["QODER_AGENT_SDK_", "QODER_SDK_"] as const

export function providerSpawnEnv(
  providerId: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  if (providerId !== "qoder") return env
  for (const key of Object.keys(env)) {
    // Windows environment keys are case-insensitive; match the host-injected
    // names case-insensitively so a lowercase `qoder_sdk_*` cannot slip through.
    const upper = key.toUpperCase()
    if (
      QODER_HOST_ENV_KEYS.some((item) => item === upper) ||
      QODER_HOST_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ) {
      delete env[key]
    }
  }
  return env
}
