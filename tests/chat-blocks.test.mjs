import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const abs = (rel) => path.resolve(root, rel).replace(/\\/g, "/")

let bundleDir
let mod

// 构造最小可用的事件与任务夹具；buildChatBlocks 只读取 providerId/providerName/status/events。
const at = (seq) => new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString()
const ev = (seq, type, text, extra = {}) => ({ seq, at: at(seq), type, text, ...extra })
const toolEv = (seq, text = `执行工具 #${seq}`) => ev(seq, "tool", text, { role: "tool" })
const errorEv = (seq, text = `工具报错 #${seq}`) => ev(seq, "error", text, { role: "assistant" })
const assistantEv = (seq, text) => ev(seq, "message", text, { role: "assistant" })
const resultEv = (seq, text) => ev(seq, "result", text, { role: "assistant" })
const statusEv = (seq, text, kind) => ev(seq, "status", text, { role: "system", ...(kind ? { data: { kind } } : {}) })

function makeTask(events, extra = {}) {
  return {
    id: "task-chat-blocks",
    runId: "run-chat-blocks",
    providerId: "qoder",
    providerName: "Qoder",
    status: "succeeded",
    events,
    ...extra,
  }
}

test.before(async () => {
  // chat.ts 顶层未直接调用 document/window（DOM 访问均在函数内部），可在纯 Node 下打包导入。
  bundleDir = await mkdtemp(path.join(os.tmpdir(), "ctc-chat-blocks-"))
  await build({
    stdin: {
      loader: "ts",
      resolveDir: root,
      contents: `export { buildChatBlocks, isPipelineStatusEvent } from ${JSON.stringify(abs("src/ui/components/chat.ts"))};`,
    },
    outfile: path.join(bundleDir, "mod.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  mod = await import(pathToFileURL(path.join(bundleDir, "mod.mjs")).href)
})

test.after(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
})

test("1. 连续 3 条 tool 事件聚合为单个 tool-group，groupKey 基于首事件 seq", () => {
  const { buildChatBlocks } = mod
  const e1 = toolEv(1)
  const blocks = buildChatBlocks(makeTask([e1, toolEv(2), toolEv(3)]))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].kind, "tool-group")
  assert.ok(Array.isArray(blocks[0].events))
  assert.equal(blocks[0].events.length, 3)
  assert.deepEqual(blocks[0].events.map((e) => e.seq), [1, 2, 3])
  assert.ok(blocks[0].groupKey !== undefined && blocks[0].groupKey !== null && blocks[0].groupKey !== "")

  // 改变后续事件 seq 起点不变时 groupKey 不变，且不同首 seq 的组 groupKey 不同
  const shiftedLater = buildChatBlocks(makeTask([toolEv(1, "改名工具调用"), toolEv(9), toolEv(10)]))
  assert.equal(shiftedLater[0].groupKey, blocks[0].groupKey)
  const otherHead = buildChatBlocks(makeTask([toolEv(5), toolEv(6)]))
  assert.notEqual(otherHead[0].groupKey, blocks[0].groupKey)
})

test("2. error 事件永不入组且切分前后 tool 组", () => {
  const { buildChatBlocks } = mod
  const blocks = buildChatBlocks(makeTask([toolEv(1), toolEv(2), errorEv(3), toolEv(4)]))
  assert.deepEqual(blocks.map((b) => b.kind), ["tool-group", "error", "tool-group"])
  assert.deepEqual(blocks[0].events.map((e) => e.seq), [1, 2])
  assert.equal(blocks[1].event.seq, 3)
  assert.deepEqual(blocks[2].events.map((e) => e.seq), [4])
  assert.notEqual(blocks[0].groupKey, blocks[2].groupKey)

  // 首条或末尾为 error 时同样不并入任何工具组
  const edgeBlocks = buildChatBlocks(makeTask([errorEv(10), toolEv(11), toolEv(12), errorEv(13)]))
  assert.deepEqual(edgeBlocks.map((b) => b.kind), ["error", "tool-group", "error"])
  assert.deepEqual(edgeBlocks[1].events.map((e) => e.seq), [11, 12])
})

test("3. 流式追加 tool 时 groupKey 保持稳定但 sig 更新", () => {
  const { buildChatBlocks } = mod
  const beforeBlocks = buildChatBlocks(makeTask([toolEv(1)]))
  const afterBlocks = buildChatBlocks(makeTask([toolEv(1), toolEv(2)]))
  assert.equal(beforeBlocks.length, 1)
  assert.equal(afterBlocks.length, 1)
  assert.equal(beforeBlocks[0].kind, "tool-group")
  assert.equal(afterBlocks[0].kind, "tool-group")
  assert.equal(afterBlocks[0].groupKey, beforeBlocks[0].groupKey)
  assert.notEqual(afterBlocks[0].sig, beforeBlocks[0].sig)
})

test("4. provider_switch 生成 divider 并打断 assistant/tool 合并", () => {
  const { buildChatBlocks } = mod
  const sw = statusEv(3, "已切换 CLI", "provider_switch")
  sw.data = { kind: "provider_switch", toProviderId: "antigravity", toProviderName: "Antigravity", carriedTurns: 4 }
  const blocks = buildChatBlocks(makeTask([
    assistantEv(1, "切换前的回答"),
    toolEv(2),
    sw,
    assistantEv(4, "切换后的回答"),
    toolEv(5),
  ]))
  assert.deepEqual(blocks.map((b) => b.kind), ["assistant", "tool-group", "divider", "assistant", "tool-group"])
  const divider = blocks[2]
  assert.match(divider.text, /Antigravity/)
  assert.match(divider.text, /4/)
  // provider_switch 属于管线控制事件，不应额外落入 status-capsule
  assert.equal(blocks.some((b) => b.kind === "status-capsule"), false)
})

test("5. 管线噪音状态事件不污染消息流（isPipelineStatusEvent + buildChatBlocks）", () => {
  const { buildChatBlocks, isPipelineStatusEvent } = mod
  const kinds = ["acp_hot_reused", "startup_arg_retry", "param_degraded", "thread_checkpoint_due"]
  const noiseEvents = kinds.map((kind, i) => statusEv(i + 1, `NOISE_${kind} 专属噪音标记`, kind))
  noiseEvents.push(statusEv(20, "任务已排队"))
  noiseEvents.push(statusEv(21, "复用 ACP 热会话"))

  for (const e of noiseEvents) {
    assert.equal(isPipelineStatusEvent(e), true, `应识别为管线噪音: ${e.text}`)
  }
  assert.equal(isPipelineStatusEvent(assistantEv(30, "正常助手回复")), false)
  assert.equal(isPipelineStatusEvent(toolEv(31)), false)

  // 纯噪音事件序列不产生任何块
  assert.deepEqual(buildChatBlocks(makeTask(noiseEvents)), [])

  // 与真实正文、普通状态行混排时，噪音文本不出现在 status-capsule / live / 正文块中
  const mixed = [
    ...noiseEvents,
    assistantEv(40, "正文回答内容"),
    statusEv(41, "自定义审查阶段进行中"),
  ]
  for (const status of ["succeeded", "running"]) {
    const blocks = buildChatBlocks(makeTask(mixed, { status }))
    const serialized = JSON.stringify(blocks)
    for (const e of noiseEvents) {
      assert.equal(serialized.includes(e.text), false, `输出块不应包含噪音文本: ${e.text}`)
    }
    assert.ok(blocks.some((b) => b.kind === "assistant" && b.text.includes("正文回答内容")))
    const capsules = blocks.filter((b) => b.kind === "status-capsule")
    assert.equal(capsules.length, 1)
    assert.deepEqual(capsules[0].lines, ["自定义审查阶段进行中"])
  }
})

test("6. 幂等稳定性：相同事件数组重复调用输出完全一致且不修改入参", () => {
  const { buildChatBlocks } = mod
  const events = [
    ev(1, "message", "用户问题", { role: "user" }),
    assistantEv(2, "第一段"),
    assistantEv(3, "第二段"),
    toolEv(4),
    toolEv(5),
    statusEv(6, "acp_hot_reused 热复用", "acp_hot_reused"),
    errorEv(7),
    toolEv(8),
    (() => {
      const sw = statusEv(9, "切换", "provider_switch")
      sw.data = { kind: "provider_switch", toProviderId: "codex", toProviderName: "Codex", carriedTurns: 2 }
      return sw
    })(),
    assistantEv(10, "收尾回答"),
    statusEv(11, "普通进度提示"),
  ]
  for (const e of events) Object.freeze(e)
  Object.freeze(events)
  const task = makeTask(events)

  const b1 = buildChatBlocks(task)
  const b2 = buildChatBlocks(task)
  const b3 = buildChatBlocks(task)
  const projection = (blocks) => blocks.map((b) => ({ kind: b.kind, sig: b.sig, groupKey: b.groupKey ?? null }))
  assert.deepEqual(projection(b2), projection(b1))
  assert.deepEqual(projection(b3), projection(b1))
  assert.deepEqual(b2, b1)
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
})

test("7. 相邻 assistant message 合并为 1 块，相同内容的 result 不重复输出", () => {
  const { buildChatBlocks } = mod
  const base = [assistantEv(1, "第一段结论"), assistantEv(2, "第二段结论")]
  const mergedOnly = buildChatBlocks(makeTask(base))
  assert.equal(mergedOnly.length, 1)
  assert.equal(mergedOnly[0].kind, "assistant")
  assert.ok(mergedOnly[0].text.includes("第一段结论") && mergedOnly[0].text.includes("第二段结论"))

  // 与合并文本相同（含空白差异）的 result 均视为重复，不再追加新块
  for (const text of ["第一段结论\n第二段结论", "  第一段结论   第二段结论  "]) {
    const blocks = buildChatBlocks(makeTask([...base, resultEv(3, text)]))
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].kind, "assistant")
    assert.equal(Boolean(blocks[0].isResult), false)
  }

  // 不同内容的 result 仍正常输出；被 tool 打断的非相邻 assistant 不跨组合并
  const distinct = buildChatBlocks(makeTask([...base, resultEv(4, "独立的最终交付摘要")]))
  assert.equal(distinct.length, 2)
  assert.equal(distinct[1].isResult, true)
  const separated = buildChatBlocks(makeTask([assistantEv(5, "前文"), toolEv(6), assistantEv(7, "后文")]))
  assert.deepEqual(separated.map((b) => b.kind), ["assistant", "tool-group", "assistant"])
})
