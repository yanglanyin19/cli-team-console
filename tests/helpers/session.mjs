/**
 * 0.22.0 Batch 1: appOnly 写工具要求控制台 UI 颁发的运行期 sessionNonce。
 * 历史集成测试模拟的是真实控制台 UI 调用路径（先初始化，再调工具），
 * 因此通过共享包装器在首次 tools/call 前读取 UI 资源并注入 _meta.sessionNonce。
 * 专门验证“缺失/伪造 nonce 必须拒绝”的测试不要使用本包装器。
 */
import assert from "node:assert/strict"

export const UI_RESOURCE_URI = "ui://cli-team-console/dashboard.html"

export function extractUiNonce(payload) {
  const html = payload?.contents?.[0]?.text ?? payload?.result?.contents?.[0]?.text ?? ""
  const match = /<meta\s+name="cli-team-nonce"\s+content="([a-f0-9]+)"/i.exec(html)
  return match?.[1] ?? ""
}

/**
 * 包装底层 JSON-RPC request：对 tools/call 懒加载 UI nonce 并合并进 _meta，
 * 保留调用方已提供的 _meta（如 request-context / turnContext）。
 */
export function installSessionNonce(rawRequest) {
  let noncePromise
  const resolveNonce = () => {
    if (!noncePromise) {
      noncePromise = Promise.resolve(rawRequest("resources/read", { uri: UI_RESOURCE_URI })).then((res) => {
        const nonce = extractUiNonce(res)
        assert.ok(nonce, "UI resource must expose the runtime sessionNonce")
        return nonce
      })
    }
    return noncePromise
  }
  return async function request(method, params = {}, ...rest) {
    if (method === "tools/call") {
      const nonce = await resolveNonce()
      params = { ...params, _meta: { ...(params?._meta ?? {}), sessionNonce: nonce } }
    }
    return rawRequest(method, params, ...rest)
  }
}