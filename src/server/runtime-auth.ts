import { randomBytes, timingSafeEqual } from "node:crypto"

const RUNTIME_NONCE = randomBytes(32).toString("hex")
let uiIssued = false

export function runtimeSessionNonce(): string {
  return RUNTIME_NONCE
}

export function markUiNonceIssued(): void {
  uiIssued = true
}

export function isUiNonceIssued(): boolean {
  return uiIssued
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

/**
 * 校验 appOnly 敏感操作携带的运行期 sessionNonce：
 * - 若调用方传了 nonce，必须与当前进程 nonce 精确匹配（恒定时间比较）；
 * - 当 strict=true 或已向 UI 下发过 nonce 或开启 CLI_TEAM_ENFORCE_APP_NONCE=1 时，缺失 nonce 一律拒绝。
 */
export function assertValidAppNonce(
  presented: string | undefined,
  options: { strict?: boolean; toolName?: string } = {},
): void {
  const mustEnforce =
    options.strict === true ||
    uiIssued ||
    process.env.CLI_TEAM_ENFORCE_APP_NONCE === "1"
  const value = typeof presented === "string" ? presented.trim() : ""
  if (!value) {
    if (mustEnforce) {
      throw new Error(`${options.toolName ?? "敏感操作"} 需要有效的运行期 sessionNonce（仅允许通过控制台 UI 触发）`)
    }
    return
  }
  if (!safeEqual(value, RUNTIME_NONCE)) {
    throw new Error(`${options.toolName ?? "敏感操作"} sessionNonce 校验失败，拒绝越权调用`)
  }
}
