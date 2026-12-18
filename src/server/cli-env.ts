/**
 * Qoder 桌面宿主会把自己的 `QODER_*`（如 `QODER_CONFIG_DIR`、`QODER_AGENT_SDK_*`、
 * `QODER_SDK_*`、`QODERCLI_RUNTIME_PACKAGING`）导出给子进程；这些宿主污染变量会
 * 让 qodercli 误判登录目录/SDK worker，也会泄漏给其它 CLI、ACP 与健康探针。
 *
 * V22: 所有 provider 的 spawn env 都按大小写不敏感方式剥离这些宿主变量；其余
 * 环境变量原样保留。`QODER_SDK_AUTH_PAYLOAD_FILE` 只按变量名剔除，绝不读取文件内容。
 */
import { HOST_ENV_STRIP_KEYS, HOST_ENV_STRIP_PREFIXES } from "../shared/provider-manifest.js"

export function providerSpawnEnv(
  providerId: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  // providerId is kept for call-site clarity; host hygiene applies to every CLI.
  void providerId
  for (const key of Object.keys(env)) {
    // Windows environment keys are case-insensitive; match the host-injected
    // names case-insensitively so a lowercase `qoder_sdk_*` cannot slip through.
    const upper = key.toUpperCase()
    if (
      HOST_ENV_STRIP_KEYS.some((item) => item === upper) ||
      HOST_ENV_STRIP_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ) {
      delete env[key]
    }
  }
  return env
}
