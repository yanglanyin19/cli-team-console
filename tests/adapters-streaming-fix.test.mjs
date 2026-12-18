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

function providerStub(id, executable = id) {
  return {
    id,
    name: id,
    executable,
    enabled: true,
    model: "",
    color: "#22c55e",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: {
      version: ["--version"],
      auth: [],
      install: [],
      update: [],
      checkUpdate: [],
      quota: [],
    },
  }
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "adapters-streaming-fix-"))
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
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
})

describe("Qoder adapter", () => {
  test("builds stream-json + permission-mode and places all options before -p", () => {
    const adapter = adapterFor(providerStub("qoder", "qodercli"))
    assert.equal(adapter.outputFormat, "ndjson")
    assert.equal(adapter.supportsResume, true)
    assert.equal(adapter.supportsContinue, true)

    const readCall = adapter.build({
      provider: providerStub("qoder", "qodercli"),
      prompt: "检查仓库",
      mode: "read",
      model: "",
      addDirs: [],
      pluginDirs: [],
    })
    assert.deepEqual(readCall.args, ["-o", "stream-json", "--permission-mode", "dont_ask", "-p", "检查仓库"])
    assert.equal(readCall.resumeMode, "none")

    const editCall = adapter.build({
      provider: providerStub("qoder", "qodercli"),
      prompt: "修改设置页",
      mode: "edit",
      model: "auto",
      reasoningEffort: "high",
      contextWindow: "400k",
      resumeSessionId: "sess-123",
      preferContinue: true,
      pluginDirs: ["D:/plugins/a"],
      addDirs: ["D:/extra/b"],
    })
    assert.deepEqual(editCall.args, [
      "-o",
      "stream-json",
      "--permission-mode",
      "auto",
      "--model",
      "auto",
      "--reasoning-effort",
      "high",
      "--context-window",
      "400000",
      "--plugin-dir",
      "D:/plugins/a",
      "--add-dir",
      "D:/extra/b",
      "-r",
      "sess-123",
      "-p",
      "修改设置页",
    ])
    assert.equal(editCall.resumeMode, "native")

    const contCall = adapter.build({
      provider: providerStub("qoder", "qodercli"),
      prompt: "继续上一步",
      mode: "edit",
      model: "",
      preferContinue: true,
      addDirs: [],
      pluginDirs: [],
    })
    // V20: no valid providerSessionId -> preferContinue must not emit -c/--continue.
    assert.deepEqual(contCall.args, ["-o", "stream-json", "--permission-mode", "auto", "-p", "继续上一步"])
    assert.equal(contCall.resumeMode, "none")
  })

  test("parses Qoder stream-json init, assistant, tool_result, permission_denials and result", () => {
    const adapter = adapterFor(providerStub("qoder", "qodercli"))
    const state = createParseState()

    const initEvents = adapter.parseLine(
      JSON.stringify({ type: "system", subtype: "init", session_id: "qoder-sess-1" }),
      state,
    )
    assert.equal(state.sessionId, "qoder-sess-1")
    assert.equal(initEvents[0].type, "status")
    assert.match(initEvents[0].text, /Qoder 会话已初始化/)

    const assistantEvents = adapter.parseLine(
      JSON.stringify({
        type: "assistant",
        session_id: "qoder-sess-1",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "正在读取文件" },
            { type: "tool_use", name: "Read", input: { file_path: "src/index.ts" } },
          ],
        },
      }),
      state,
    )
    assert.equal(assistantEvents.length, 2)
    assert.equal(assistantEvents[0].type, "message")
    assert.equal(assistantEvents[1].type, "tool")

    const resultEvents = adapter.parseLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "OK",
        session_id: "qoder-sess-1",
        permission_denials: [{ tool: "Bash", command: "rm -rf /" }],
      }),
      state,
    )
    assert.equal(state.sawResult, true)
    assert.equal(state.resultText, "OK")
    assert.equal(resultEvents[0].data?.kind, "permission_denied")
    assert.equal(resultEvents[1].type, "result")
    assert.equal(resultEvents[1].text, "OK")
  })
})

describe("Doubao adapter", () => {
  test("builds stream-json + effort + permission options before -p without headless resume", () => {
    const adapter = adapterFor(providerStub("doubao"))
    assert.equal(adapter.outputFormat, "ndjson")
    assert.equal(adapter.supportsResume, false)
    assert.equal(adapter.supportsContinue, false)

    const call = adapter.build({
      provider: providerStub("doubao"),
      prompt: "完成审查",
      mode: "edit",
      model: "doubao-code",
      reasoningEffort: "high",
      resumeSessionId: "db-sess-9",
      preferContinue: true,
      addDirs: [],
      pluginDirs: [],
    })
    assert.deepEqual(call.args, [
      "--output-format",
      "stream-json",
      "--model",
      "doubao-code",
      "--effort",
      "high",
      "--permission-mode",
      "always_allow",
      "-p",
      "完成审查",
    ])
    assert.ok(!call.args.includes("--resume"), "doubao headless must not pass --resume")
    assert.ok(!call.args.includes("-c"), "doubao headless must not pass -c")
    assert.equal(call.resumeMode, "none")
  })

  test("parses Doubao object result and errors array", () => {
    const adapter = adapterFor(providerStub("doubao"))
    const state = createParseState()

    const deltaEvents = adapter.parseLine(
      JSON.stringify({
        type: "stream_event",
        session_id: "db-1",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } },
      }),
      state,
    )
    assert.equal(deltaEvents[0].type, "message")
    assert.equal(deltaEvents[0].text, "OK")

    const resultEvents = adapter.parseLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "db-1",
        result: { type: "text", content: "OK" },
      }),
      state,
    )
    assert.equal(state.sawResult, true)
    assert.equal(state.resultText, "OK")
    assert.equal(resultEvents[0].type, "result")
    assert.equal(resultEvents[0].text, "OK")

    const errState = createParseState()
    const errEvents = adapter.parseLine(
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["无法识别参数 only"],
      }),
      errState,
    )
    assert.equal(errEvents[0].type, "error")
    assert.match(errState.errorText ?? "", /无法识别参数 only/)
  })
})

describe("Catalog CLI adapters", () => {
  test("places --model before prompt-value flags (-p / -t / --message)", () => {
    for (const [id, expectedPrefix] of [
      ["kimi", []],
      ["stepcode", []],
      ["copilot", []],
      ["goose", ["run"]],
      ["aider", ["--yes"]],
    ]) {
      const adapter = adapterFor(providerStub(id))
      const flag = id === "goose" ? "-t" : id === "aider" ? "--message" : "-p"
      const call = adapter.build({
        provider: providerStub(id),
        prompt: "检查问题",
        mode: "read",
        model: "m-1",
        addDirs: [],
        pluginDirs: [],
      })
      assert.deepEqual(call.args, [...expectedPrefix, "--model", "m-1", flag, "检查问题"], id)
    }
  })

  test("uses ndjson and headless flags for cline, mimo, and droid", () => {
    const cline = adapterFor(providerStub("cline"))
    assert.equal(cline.outputFormat, "ndjson")
    assert.deepEqual(
      cline.build({
        provider: providerStub("cline"),
        prompt: "run task",
        mode: "edit",
        model: "claude-sonnet",
        addDirs: [],
        pluginDirs: [],
      }).args,
      ["--json", "--model", "claude-sonnet", "--", "run task"],
    )
    const clineState = createParseState()
    const clineEvents = cline.parseLine(JSON.stringify({ type: "result", result: "done" }), clineState)
    assert.equal(clineEvents[0].type, "result")
    assert.equal(clineState.resultText, "done")

    for (const [id, prefix] of [
      ["mimo", ["run", "--format", "json"]],
      ["droid", ["exec", "--json"]],
    ]) {
      const adapter = adapterFor(providerStub(id))
      assert.equal(adapter.outputFormat, "ndjson", id)
      assert.deepEqual(
        adapter.build({
          provider: providerStub(id),
          prompt: "do work",
          mode: "edit",
          model: "m-2",
          addDirs: [],
          pluginDirs: [],
        }).args,
        [...prefix, "--model", "m-2", "--", "do work"],
        id,
      )
    }
  })
})
