import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpDir
let adapterFor
let createParseState

function antigravityProvider() {
  return {
    id: "antigravity",
    name: "Antigravity",
    executable: "agy",
    enabled: true,
    model: "",
    color: "#4285F4",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: {
      version: ["--version"],
      auth: ["auth"],
      update: ["update"],
    },
  }
}

before(async () => {
  // 打包 src/server/adapters.ts 到临时目录，不写入 dist/
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "antigravity-adapters-test-"))
  const outfile = path.join(tmpDir, "adapters.mjs")
  await build({
    entryPoints: [path.join(root, "src/server/adapters.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
  })
  const mod = await import(pathToFileURL(outfile).href)
  adapterFor = mod.adapterFor
  createParseState = mod.createParseState
})

after(async () => {
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

describe("Antigravity adapter build", () => {
  test("1. 参数顺序严格正确且 -p <prompt> 在最后", () => {
    const adapter = adapterFor(antigravityProvider())
    const prompt = "实现任务"
    const invocation = adapter.build({
      provider: antigravityProvider(),
      prompt,
      mode: "edit",
      model: "m1",
      reasoningEffort: "xhigh",
      resumeSessionId: "conv-1",
      addDirs: ["d1", "d1"],
      pluginDirs: [],
      antigravity: {
        sandboxAvailable: false,
        sessionSettingsPath: "C:/tmp/s.json",
        disableSlashCommands: true,
        printTimeoutMs: 5000,
        sessionMode: "accept-edits",
      },
    })

    const { args } = invocation
    assert.equal(invocation.command, "agy")
    assert.equal(invocation.resumeMode, "native")
    assert.equal(args[args.length - 2], "-p")
    assert.equal(args[args.length - 1], prompt)

    const promptFlagIdx = args.length - 2
    assert.equal(args.includes("--sandbox"), false)

    const addDirCount = args.filter((item) => item === "--add-dir").length
    assert.equal(addDirCount, 1)

    const settingsIdx = args.indexOf("--settings")
    assert.notEqual(settingsIdx, -1)
    assert.equal(args[settingsIdx + 1], "C:/tmp/s.json")

    const expectedFlagsInOrder = [
      "--output-format",
      "--mode",
      "--settings",
      "--model",
      "--effort",
      "--add-dir",
      "--disable-slash-commands",
      "--print-timeout",
      "--conversation",
    ]
    let prevIdx = -1
    for (const flag of expectedFlagsInOrder) {
      const idx = args.indexOf(flag)
      assert.notEqual(idx, -1, `缺少参数 ${flag}`)
      assert.ok(idx > prevIdx, `参数顺序错误：${flag} 不在预期位置`)
      assert.ok(idx < promptFlagIdx, `参数 ${flag} 必须在 -p 之前`)
      prevIdx = idx
    }

    assert.equal(args[args.indexOf("--output-format") + 1], "stream-json")
    assert.equal(args[args.indexOf("--mode") + 1], "accept-edits")
    assert.equal(args[args.indexOf("--model") + 1], "m1")
    assert.equal(args[args.indexOf("--effort") + 1], "xhigh")
    assert.equal(args[args.indexOf("--add-dir") + 1], "d1")
    assert.equal(args[args.indexOf("--print-timeout") + 1], "5000ms")
    assert.equal(args[args.indexOf("--conversation") + 1], "conv-1")
  })

  test("2. 沙箱可用时 edit 模式使用 auto 并启用 --sandbox，read 模式强制 plan 且无 --sandbox", () => {
    const adapter = adapterFor(antigravityProvider())

    const editInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "edit task",
      mode: "edit",
      model: "",
      addDirs: [],
      pluginDirs: [],
      antigravity: { sandboxAvailable: true },
    })
    const editModeIdx = editInv.args.indexOf("--mode")
    assert.equal(editInv.args[editModeIdx + 1], "auto")
    const sandboxIdx = editInv.args.indexOf("--sandbox")
    assert.ok(sandboxIdx > editModeIdx, "--sandbox 应出现在 --mode 之后")
    assert.ok(sandboxIdx < editInv.args.length - 2, "--sandbox 应在 -p 之前")

    const readInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "read task",
      mode: "read",
      model: "",
      addDirs: [],
      pluginDirs: [],
      antigravity: { sandboxAvailable: true },
    })
    const readModeIdx = readInv.args.indexOf("--mode")
    assert.equal(readInv.args[readModeIdx + 1], "plan")
    assert.equal(readInv.args.includes("--sandbox"), false)
  })

  test("3. effort：max 原样透传，minimal 显式降级为 low 并记录 degradedParams，空字符串不出现", () => {
    const adapter = adapterFor(antigravityProvider())

    const maxInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "p",
      mode: "edit",
      model: "",
      reasoningEffort: "max",
      addDirs: [],
      pluginDirs: [],
    })
    const effortIdx = maxInv.args.indexOf("--effort")
    assert.notEqual(effortIdx, -1)
    assert.equal(maxInv.args[effortIdx + 1], "max")
    assert.equal(maxInv.degradedParams, undefined)

    const minInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "p",
      mode: "edit",
      model: "",
      reasoningEffort: "minimal",
      addDirs: [],
      pluginDirs: [],
    })
    const minIdx = minInv.args.indexOf("--effort")
    assert.notEqual(minIdx, -1)
    assert.equal(minInv.args[minIdx + 1], "low")
    assert.equal(minInv.degradedParams?.length, 1)
    assert.equal(minInv.degradedParams?.[0]?.from, "minimal")
    assert.equal(minInv.degradedParams?.[0]?.to, "low")

    const emptyInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "p",
      mode: "edit",
      model: "",
      reasoningEffort: "",
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(emptyInv.args.includes("--effort"), false)
  })

  test("4. unrestricted：仅显式为 true 时添加 --dangerously-skip-permissions", () => {
    const adapter = adapterFor(antigravityProvider())

    const onInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "p",
      mode: "edit",
      model: "",
      addDirs: [],
      pluginDirs: [],
      antigravity: { unrestricted: true },
    })
    const skipFlags = onInv.args.filter((item) => item === "--dangerously-skip-permissions")
    assert.equal(skipFlags.length, 1)
    assert.ok(onInv.args.indexOf("--dangerously-skip-permissions") < onInv.args.length - 2)

    const falseInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "p",
      mode: "edit",
      model: "",
      addDirs: [],
      pluginDirs: [],
      antigravity: { unrestricted: false },
    })
    assert.equal(falseInv.args.filter((item) => item === "--dangerously-skip-permissions").length, 0)

    const omittedInv = adapter.build({
      provider: antigravityProvider(),
      prompt: "p",
      mode: "edit",
      model: "",
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(omittedInv.args.filter((item) => item === "--dangerously-skip-permissions").length, 0)
  })

  test("V20 preferContinue 无有效会话禁止 -c 且目录合并去重（大小写敏感）", () => {
    const adapter = adapterFor(antigravityProvider())
    const inv = adapter.build({
      provider: antigravityProvider(),
      prompt: "continue",
      mode: "edit",
      model: "",
      preferContinue: true,
      pluginDirs: ["P1", "shared"],
      addDirs: ["shared", "p1", "A1"],
    })

    assert.equal(inv.resumeMode, "none")
    assert.equal(inv.args.includes("-c"), false)
    assert.equal(inv.args.includes("--conversation"), false)

    const dirs = []
    for (let i = 0; i < inv.args.length; i += 1) {
      if (inv.args[i] === "--add-dir") dirs.push(inv.args[i + 1])
    }
    assert.deepEqual(dirs, ["P1", "shared", "p1", "A1"])
  })
})

describe("Antigravity adapter parseLine", () => {
  test("5. parse init：解析 cwd/tools/permission_mode 并写入 state.permissionMode", () => {
    const adapter = adapterFor(antigravityProvider())
    const state = createParseState()
    const line = JSON.stringify({
      event: "init",
      init: {
        cwd: "C:/w",
        tools: ["a", "b", "c"],
        permission_mode: "request-review",
      },
    })

    const events = adapter.parseLine(line, state)
    assert.equal(events.length, 1)
    assert.equal(events[0].type, "status")
    assert.equal(events[0].text, "Antigravity 会话已初始化（权限模式：request-review）")
    assert.equal(events[0].data?.kind, "session_init")
    assert.equal(events[0].data?.permissionMode, "request-review")
    assert.equal(events[0].data?.toolCount, 3)
    assert.equal(events[0].data?.cwd, "C:/w")
    assert.equal(state.permissionMode, "request-review")
  })

  test("6. parse tool：正常 DONE 返回 1 条 tool；ERROR 命中权限限制追加 permission_denied status", () => {
    const adapter = adapterFor(antigravityProvider())
    const state = createParseState()

    const doneLine = JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: "DONE",
        tool_name: "Bash",
        tool_info: { cmd: "echo ok" },
        duration_seconds: 0.25,
      },
    })
    const doneEvents = adapter.parseLine(doneLine, state)
    assert.equal(doneEvents.length, 1)
    assert.equal(doneEvents[0].type, "tool")
    assert.equal(doneEvents[0].role, "tool")
    assert.equal(doneEvents[0].text, "Bash")
    assert.equal(doneEvents[0].data?.toolName, "Bash")
    assert.equal(doneEvents[0].data?.state, "DONE")
    assert.equal(doneEvents[0].data?.durationMs, 250)

    const longPayload = "x".repeat(2500) + " permission denied"
    const deniedLine = JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: "ERROR",
        tool_name: "Bash",
        tool_info: { message: longPayload },
      },
    })
    const deniedEvents = adapter.parseLine(deniedLine, state)
    assert.equal(deniedEvents.length, 2)
    assert.equal(deniedEvents[0].type, "tool")
    assert.equal(deniedEvents[0].data?.toolName, "Bash")
    assert.equal(deniedEvents[0].data?.state, "ERROR")
    assert.ok(typeof deniedEvents[0].data?.toolInfo === "string" && deniedEvents[0].data.toolInfo.length <= 2000)

    assert.equal(deniedEvents[1].type, "status")
    assert.equal(deniedEvents[1].text, "工具被权限限制：Bash")
    assert.equal(deniedEvents[1].data?.kind, "permission_denied")
    assert.equal(deniedEvents[1].data?.source, "tool")
    assert.equal(deniedEvents[1].data?.tool, "Bash")
  })

  test("7. parse result 假成功：空响应 + denied_actions 不产出 result/message，产出权限限制与无文本输出 status", () => {
    const adapter = adapterFor(antigravityProvider())
    const state = createParseState()
    const line = JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "command", display_name: "Bash" }],
      },
    })

    const events = adapter.parseLine(line, state)
    assert.equal(state.sawResult, true)
    assert.equal(
      events.some((ev) => ev.type === "result" || ev.type === "message"),
      false,
    )

    const deniedEvents = events.filter((ev) => ev.type === "status" && ev.data?.kind === "permission_denied")
    assert.equal(deniedEvents.length, 1)
    assert.equal(deniedEvents[0].data?.source, "result")
    assert.equal(deniedEvents[0].data?.action, "command")
    assert.equal(deniedEvents[0].data?.displayName, "Bash")
    assert.equal(deniedEvents[0].text, "权限限制：command（Bash）")

    const emptyNoticeEvents = events.filter((ev) => ev.type === "status" && ev.text.includes("无文本输出"))
    assert.equal(emptyNoticeEvents.length, 1)
    assert.equal(emptyNoticeEvents[0].text, "回合结束（无文本输出）")
  })

  test("8. parse result 失败：status=ERROR 产出 error 事件且不产出 result，state.errorText 非空", () => {
    const adapter = adapterFor(antigravityProvider())
    const state = createParseState()
    const line = JSON.stringify({
      event: "result",
      result: {
        status: "ERROR",
        error: "execution aborted",
      },
    })

    const events = adapter.parseLine(line, state)
    assert.equal(state.sawResult, true)
    assert.equal(events.some((ev) => ev.type === "result"), false)

    const errorEvents = events.filter((ev) => ev.type === "error")
    assert.equal(errorEvents.length, 1)
    assert.ok(errorEvents[0].text.includes("Antigravity"))
    assert.ok(errorEvents[0].text.includes("ERROR"))
    assert.ok(state.errorText && state.errorText.length > 0)
  })

  test("9. parse result 成功：携带 usage/duration_seconds/num_turns", () => {
    const adapter = adapterFor(antigravityProvider())
    const state = createParseState()
    const usage = { input_tokens: 120, output_tokens: 45 }
    const line = JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "done",
        usage,
        duration_seconds: 1.5,
        num_turns: 1,
      },
    })

    const events = adapter.parseLine(line, state)
    assert.equal(state.sawResult, true)
    assert.equal(state.resultText, "done")
    assert.equal(events.length, 1)
    assert.equal(events[0].type, "result")
    assert.equal(events[0].role, "assistant")
    assert.equal(events[0].text, "done")
    assert.deepEqual(events[0].data?.usage, usage)
    assert.equal(events[0].data?.durationMs, 1500)
    assert.equal(events[0].data?.numTurns, 1)
  })

  test("10. 未知事件不抛错并回退到 genericParse", () => {
    const adapter = adapterFor(antigravityProvider())
    const state = createParseState()
    const line = JSON.stringify({ event: "mystery" })

    const events = adapter.parseLine(line, state)
    assert.ok(Array.isArray(events))
    assert.equal(events.length, 1)
    assert.equal(events[0].type, "raw")
    assert.equal(events[0].data?.provider, "antigravity")
  })

  test("agent_response 与 user_input 解析行为", () => {
    const adapter = adapterFor(antigravityProvider())
    const state = createParseState()

    const userEvents = adapter.parseLine(
      JSON.stringify({ event: "step_update", step_update: { step_type: "user_input", text: "hi" } }),
      state,
    )
    assert.deepEqual(userEvents, [])

    const firstChunk = adapter.parseLine(
      JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Hello" } }),
      state,
    )
    assert.equal(firstChunk.length, 1)
    assert.equal(firstChunk[0].type, "message")
    assert.equal(firstChunk[0].text, "Hello")
    assert.equal(firstChunk[0].data, undefined)

    const secondChunk = adapter.parseLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "agent_response",
          text_delta: " world",
          usage: { output_tokens: 2 },
          duration_seconds: 0.4,
        },
      }),
      state,
    )
    assert.equal(secondChunk.length, 1)
    assert.deepEqual(secondChunk[0].data?.usage, { output_tokens: 2 })
    assert.equal(secondChunk[0].data?.durationMs, 400)
    assert.equal(state.lastAssistantText, "Hello world")
  })
})
