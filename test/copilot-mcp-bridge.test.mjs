import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { execFileSync } from "node:child_process"

import * as pluginModule from "../index.mjs"
import * as opencodeModule from "../opencode.mjs"
import { startServer } from "../server.mjs"
import { DEFAULT_LOCAL_PORT, PACKAGE_VERSION } from "../lib/constants.mjs"
import { StateStore } from "../lib/store.mjs"
import { ToolCallStreamSplitter, extractToolCallsFromText } from "../lib/tool-bridge.mjs"
import { buildClientConfig, formatMcpEndpoint } from "../lib/tunnel.mjs"
import { resolveWorkspacePath } from "../lib/workspace-tools.mjs"

function makeTempDir(prefix = "cmb-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        let json = null
        try {
          json = JSON.parse(text)
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on("error", reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

test("1. Export contract & Magpie plugin metadata", async () => {
  const indexKeys = Object.keys(pluginModule)
  assert.deepEqual(indexKeys, ["CopilotMcpBridgePlugin"])
  assert.equal(typeof pluginModule.CopilotMcpBridgePlugin, "function")

  const ocKeys = Object.keys(opencodeModule)
  assert.deepEqual(ocKeys, ["CopilotMcpBridgePlugin"])
  assert.equal(opencodeModule.CopilotMcpBridgePlugin, pluginModule.CopilotMcpBridgePlugin)

  const hooks = await pluginModule.CopilotMcpBridgePlugin({}, { local_proxy: false })
  assert.equal(hooks.auth.provider, "copilot-mcp-bridge")
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(manifest.version, PACKAGE_VERSION)
  assert.equal(manifest.magpie.page.service.port, DEFAULT_LOCAL_PORT)
  assert.equal(manifest.magpie.options.port, DEFAULT_LOCAL_PORT)
  assert.equal(hooks.auth.options.find(opt => opt.key === "port").default, DEFAULT_LOCAL_PORT)

  // Every option key must match Magpie's OPTION_KEY regex
  for (const opt of hooks.auth.options) {
    assert.match(opt.key, /^[a-z0-9_-]{1,40}$/)
  }

  // config() registers provider matching auth.provider
  const cfg = {}
  await hooks.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider), ["copilot-mcp-bridge"])
  assert.ok(cfg.provider["copilot-mcp-bridge"].models["copilot-web-auto"])

  // provider.models accepts both (provider, { auth }) and (getAuth)
  const m1 = await hooks.provider.models(cfg.provider["copilot-mcp-bridge"], { auth: {} })
  const m2 = await hooks.provider.models(async () => ({ key: "local" }))
  assert.ok(Object.keys(m1).length >= 5)
  assert.equal(Object.keys(m1).length, Object.keys(m2).length)

  // Auth callback returns success
  const loginRes = await hooks.auth.methods[0].callback({ key: "local" })
  assert.equal(loginRes.type, "success")
  assert.equal(loginRes.key, "local")
})

test("Standalone upgrades migrate the legacy gateway default without resetting custom ports or keys", () => {
  const dir = makeTempDir()
  const store = new StateStore(dir)
  const before = store.get()
  store.update({ port: 14330 })
  const migrated = new StateStore(dir)
  assert.equal(migrated.get().port, DEFAULT_LOCAL_PORT)
  assert.ok(migrated.get().apiKey === before.apiKey && migrated.get().mcpKey === before.mcpKey)
  migrated.update({ port: 24567 })
  assert.equal(new StateStore(dir).get().port, 24567)
})

test("2. Gateway security checks (Host, Origin, Content-Type, API key, /health redaction, non-loopback refusal)", async () => {
  const dataDir = makeTempDir("cmb-sec-")
  const fakeDriver = {
    getStatus: async () => ({ cdpConnected: false, hasCopilotTab: false }),
    inspectDom: async () => ({ ok: false, error: "not connected" }),
    ask: async (prompt, opts) => ({ text: `Echo(${opts.model}): ${prompt}`, mode: "dom" }),
  }

  // Refuse non-loopback bind without API key
  const noKeyDir = makeTempDir("cmb-nokey-")
  const noKeyStore = new StateStore(noKeyDir)
  noKeyStore.update({ requireApiKey: false })
  await assert.rejects(
    () => startServer({ host: "0.0.0.0", port: 0, mcpPort: 0, dataDir: noKeyDir, driver: fakeDriver }),
    /Refusing to bind on a non-loopback address/,
  )

  const svc = await startServer({ port: 0, mcpPort: 0, dataDir, driver: fakeDriver })
  try {
    const apiKey = svc.store.get().apiKey
    assert.ok(apiKey.startsWith("cmb_"))

    // Forged Host header rejected
    const badHost = await rawHttpRequest({
      port: svc.port,
      reqPath: "/health",
      headers: { Host: "evil.example.com" },
    })
    assert.equal(badHost.status, 403)

    // Untrusted Origin rejected
    const badOrigin = await rawHttpRequest({
      port: svc.port,
      reqPath: "/v1/models",
      headers: { Origin: "https://evil.example", Authorization: `Bearer ${apiKey}` },
    })
    assert.equal(badOrigin.status, 403)

    // Origin: null rejected on /v1/*, allowed on /health
    const nullOnV1 = await rawHttpRequest({
      port: svc.port,
      reqPath: "/v1/models",
      headers: { Origin: "null", Authorization: `Bearer ${apiKey}` },
    })
    assert.equal(nullOnV1.status, 403)

    const nullOnHealth = await rawHttpRequest({
      port: svc.port,
      reqPath: "/health",
      headers: { Origin: "null" },
    })
    assert.equal(nullOnHealth.status, 200)
    // /health must never leak apiKey, mcpKey, or mcpUrl
    assert.equal(nullOnHealth.text.includes(apiKey), false)
    assert.equal(nullOnHealth.text.includes(svc.store.get().mcpKey), false)
    assert.equal(nullOnHealth.json.mcpUrl, undefined)

    // POST without JSON Content-Type rejected (415)
    const badCt = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "text/plain" },
      body: "{}",
    })
    assert.equal(badCt.status, 415)

    // /v1/models requires API key by default
    const unauth = await rawHttpRequest({ port: svc.port, reqPath: "/v1/models" })
    assert.equal(unauth.status, 401)

    const authed = await rawHttpRequest({
      port: svc.port,
      reqPath: "/v1/models",
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    assert.equal(authed.status, 200)
    assert.ok(authed.json.data.some((m) => m.id === "copilot-web-auto"))

    // UI API requires X-UI-Token
    const uiNoTok = await rawHttpRequest({ port: svc.port, reqPath: "/api/ui/status" })
    assert.equal(uiNoTok.status, 401)
    const uiOk = await rawHttpRequest({
      port: svc.port,
      reqPath: "/api/ui/status",
      headers: { "X-UI-Token": svc.store.uiToken },
    })
    assert.equal(uiOk.status, 200)
    assert.equal(uiOk.json.ok, true)
  } finally {
    await svc.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(noKeyDir, { recursive: true, force: true })
  }
})

test("3. OpenAI Chat/Responses & Anthropic Messages (streaming + non-streaming + tool bridge)", async () => {
  const dataDir = makeTempDir("cmb-proto-")
  const fakeDriver = {
    getStatus: async () => ({ cdpConnected: true, hasCopilotTab: true }),
    ask: async (_prompt, { onDelta }) => {
      const reply = 'Checking file... <client_tool_call id="call_9" name="read_file">{"path":"C:\\Users\\demo\\a.txt"}</client_tool_call>'
      if (onDelta) {
        onDelta("Checking file... <client_too")
        onDelta('l_call id="call_9" name="read_file">{"path":"C:\\Users\\demo\\a.txt"}</client_tool_call>')
      }
      return { text: reply, mode: "dom" }
    },
  }

  const svc = await startServer({ port: 0, mcpPort: 0, dataDir, driver: fakeDriver })
  try {
    const apiKey = svc.store.get().apiKey
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }

    // Non-streaming OpenAI Chat Completions with Windows backslash repair
    const chatRes = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers,
      body: JSON.stringify({
        model: "copilot-mcp-bridge/copilot-gpt-deep",
        messages: [{ role: "user", content: "read a.txt" }],
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
      }),
    })
    assert.equal(chatRes.status, 200)
    assert.equal(chatRes.json.choices[0].finish_reason, "tool_calls")
    assert.equal(chatRes.json.choices[0].message.tool_calls[0].function.name, "read_file")
    assert.equal(
      JSON.parse(chatRes.json.choices[0].message.tool_calls[0].function.arguments).path,
      "C:\\Users\\demo\\a.txt",
    )

    // Streaming OpenAI Chat Completions
    const chatSse = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers,
      body: JSON.stringify({
        model: "copilot-web-auto",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(chatSse.status, 200)
    assert.match(chatSse.text, /"name":"read_file"/)
    assert.match(chatSse.text, /data: \[DONE\]/)

    // Non-streaming OpenAI Responses
    const respRes = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/responses",
      headers,
      body: JSON.stringify({ model: "copilot-web-auto", input: "hi" }),
    })
    assert.equal(respRes.status, 200)
    assert.equal(respRes.json.object, "response")
    assert.ok(respRes.json.output.some((i) => i.type === "function_call" && i.name === "read_file"))

    // Streaming Anthropic Messages
    const anthSse = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/messages",
      headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "copilot-claude-sonnet",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(anthSse.status, 200)
    assert.match(anthSse.text, /event: message_start/)
    assert.match(anthSse.text, /"type":"tool_use"/)
    assert.match(anthSse.text, /event: message_stop/)
  } finally {
    await svc.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("4. ToolCallStreamSplitter flushes plain '<' immediately and repairs split tags", () => {
  const splitter = new ToolCallStreamSplitter()
  const e1 = splitter.push("if a < b then ok")
  assert.equal(e1.map((e) => e.text).join(""), "if a < b then ok")

  const e2 = splitter.push("hi <client_tool_ca")
  assert.equal(e2.map((e) => e.text).join(""), "hi ")
  const e3 = splitter.push('ll id="c1" name="ping">{"x":1}</client_tool_call> done')
  assert.equal(e3.some((e) => e.type === "tool_call" && e.toolCall.name === "ping"), true)
  assert.equal(e3.some((e) => e.type === "text" && e.text === " done"), true)

  const parsed = extractToolCallsFromText('<client_tool_call id="1" name="edit">{"file":"C:\\proj\\index.js"}</client_tool_call>')
  assert.equal(parsed.toolCalls.length, 1)
  assert.equal(JSON.parse(parsed.toolCalls[0].arguments).file, "C:\\proj\\index.js")
})

test("5. Coding Tools MCP workspace server: auth modes, Safe vs Trusted, confinement, and inbox/outbox relay", async () => {
  const dataDir = makeTempDir("cmb-mcp-")
  const wsDir = makeTempDir("cmb-ws-")
  const outsideDir = makeTempDir("cmb-outside-")
  fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "Follow repo rules.\n")
  fs.writeFileSync(path.join(wsDir, "hello.txt"), "line1\nline2\nline3\n")
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET")
  fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(wsDir, "escape-link.txt"))
  execFileSync("git", ["init", "-q"], { cwd: wsDir })

  const svc = await startServer({ port: 0, mcpPort: 0, dataDir })
  try {
    const mcpPort = svc.mcpPort
    const mcpKey = svc.store.get().mcpKey
    const rpc = (body, reqPath = `/mcp?token=${mcpKey}`, extraHeaders = {}) =>
      rawHttpRequest({
        port: mcpPort,
        method: "POST",
        reqPath,
        headers: { "Content-Type": "application/json", ...extraHeaders },
        body: JSON.stringify(body),
      })

    // /.well-known/ stays public
    const wk = await rawHttpRequest({ port: mcpPort, reqPath: "/.well-known/oauth-protected-resource" })
    assert.equal(wk.status, 200)

    // Unauthenticated rejected
    const unauth = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "/mcp")
    assert.equal(unauth.status, 401)

    // All 4 auth modes work
    const byUrl = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, `/mcp?token=${mcpKey}`)
    assert.equal(byUrl.status, 200)
    // Workspace is OFF by default: only 2 relay tools
    assert.equal(byUrl.json.result.tools.length, 2)

    const byPath = await rpc({ jsonrpc: "2.0", id: 2, method: "ping" }, `/mcp/${mcpKey}`)
    assert.equal(byPath.status, 200)

    const byBearer = await rpc(
      { jsonrpc: "2.0", id: 3, method: "ping" },
      "/mcp",
      { Authorization: `Bearer ${mcpKey}` },
    )
    assert.equal(byBearer.status, 200)

    const basicCred = Buffer.from(`copilot:${mcpKey}`).toString("base64")
    const byBasic = await rpc(
      { jsonrpc: "2.0", id: 4, method: "ping" },
      "/mcp",
      { Authorization: `Basic ${basicCred}` },
    )
    assert.equal(byBasic.status, 200)

    // Sandboxed read_inbox + write_outbox round trip
    const task = svc.mcpServer.createTask("hello\nworld")
    const readRes = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "read_inbox", arguments: { file_id: task.fileId } },
    })
    assert.match(readRes.json.result.content[0].text, /hello\nworld/)

    const writeRes = await rpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "write_outbox", arguments: { task_id: task.taskId, content: "FINAL_ANSWER" } },
    })
    assert.equal(writeRes.json.result.isError, false)
    assert.equal(await task.promise, "FINAL_ANSWER")
    task.cleanup()

    // Enable Coding Tools MCP workspace in Safe mode
    svc.store.update({ workspaceEnabled: true, workspaceDir: wsDir, permissionMode: "safe" })

    const initRes = await rpc({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })
    assert.match(initRes.json.result.instructions, /Follow repo rules/)

    const listRes = await rpc({ jsonrpc: "2.0", id: 8, method: "tools/list" })
    assert.equal(listRes.json.result.tools.length, 18)

    // Read file & search & git_status work in Safe mode
    const rf = await rpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "hello.txt", line_numbers: true } },
    })
    assert.equal(rf.json.result.isError, false)
    assert.match(rf.json.result.content[0].text, /1: line1/)

    const gs = await rpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "git_status", arguments: {} },
    })
    assert.equal(gs.json.result.isError, false)

    // Path traversal & symlink escape rejected
    assert.throws(() => resolveWorkspacePath(wsDir, "../secret.txt"), /escapes workspace root/)
    assert.throws(() => resolveWorkspacePath(wsDir, "escape-link.txt"), /escapes workspace root/)

    const esc = await rpc({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "escape-link.txt" } },
    })
    assert.equal(esc.json.result.isError, true)
    assert.match(esc.json.result.content[0].text, /escapes workspace root/)

    // Safe mode blocks apply_patch & exec_command
    const deniedPatch = await rpc({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "apply_patch", arguments: { path: "hello.txt", old_text: "line2", new_text: "LINE2" } },
    })
    assert.equal(deniedPatch.json.result.isError, true)
    assert.match(deniedPatch.json.result.content[0].text, /Trusted permission mode/)

    const deniedExec = await rpc({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "exec_command", arguments: { command: "echo hi" } },
    })
    assert.equal(deniedExec.json.result.isError, true)

    // Trusted mode allows apply_patch & exec_command
    svc.store.update({ permissionMode: "trusted" })
    const okPatch = await rpc({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "apply_patch", arguments: { path: "hello.txt", old_text: "line2", new_text: "LINE2" } },
    })
    assert.equal(okPatch.json.result.isError, false)
    assert.match(fs.readFileSync(path.join(wsDir, "hello.txt"), "utf8"), /LINE2/)

    const okExec = await rpc({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "exec_command", arguments: { command: "echo trusted_ok" } },
    })
    assert.equal(okExec.json.result.isError, false)
    assert.match(okExec.json.result.content[0].text, /trusted_ok/)
  } finally {
    await svc.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  }
})

test("6. Tunnel endpoint & client config formatting + local_proxy toggle", async () => {
  assert.equal(
    formatMcpEndpoint("https://abc.trycloudflare.com", { mcpKey: "k123", authMode: "url_token" }),
    "https://abc.trycloudflare.com/mcp?token=k123",
  )
  assert.equal(
    formatMcpEndpoint("https://abc.trycloudflare.com", { mcpKey: "k123", authMode: "path_token" }),
    "https://abc.trycloudflare.com/mcp/k123",
  )
  assert.equal(
    formatMcpEndpoint("https://abc.trycloudflare.com", { mcpKey: "k123", authMode: "bearer" }),
    "https://abc.trycloudflare.com/mcp",
  )
  const cfgJson = JSON.parse(
    buildClientConfig("https://abc.trycloudflare.com/mcp", { authMode: "bearer", mcpKey: "k123" }),
  )
  assert.equal(cfgJson.mcpServers["copilot-mcp-bridge"].headers.Authorization, "Bearer k123")

  // Turning local_proxy off stops the local server
  let localProxy = true
  const testPort = 18000 + Math.floor(Math.random() * 5000)
  const magpieMock = {
    option(_id, key) {
      if (key === "local_proxy") return localProxy
      if (key === "port") return testPort
      if (key === "auto_tunnel") return false
      return undefined
    },
  }
  const hooks = await pluginModule.CopilotMcpBridgePlugin({ magpie: magpieMock })
  // Wait briefly for local service to start
  let up = false
  for (let i = 0; i < 20; i++) {
    try {
      const r = await rawHttpRequest({ port: testPort, reqPath: "/health" })
      if (r.status === 200) {
        up = true
        break
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.equal(up, true, "local gateway should start when local_proxy=true")

  // Toggle local_proxy=false and invoke loader fetch to stop immediately
  localProxy = false
  const loader = await hooks.auth.loader(async () => ({ key: "local" }))
  const modelsRes = await loader.fetch("https://copilot-mcp-bridge.local/v1/models", { method: "GET" })
  assert.equal(modelsRes.status, 200)

  // Confirm port is now closed
  let down = false
  try {
    await rawHttpRequest({ port: testPort, reqPath: "/health" })
  } catch {
    down = true
  }
  assert.equal(down, true, "local gateway must stop when local_proxy=false")
})

test("7. local_proxy=false serializes concurrent requests via shared module-level driver", async () => {
  const prevDir = process.env.COPILOT_MCP_BRIDGE_DIR
  const dataDir = makeTempDir()
  process.env.COPILOT_MCP_BRIDGE_DIR = dataDir

  let inflight = 0
  let maxInflight = 0
  const events = []

  const fakeCdp = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      inflight++
      if (inflight > maxInflight) maxInflight = inflight
      events.push({ type: "start", t: Date.now() })
      setTimeout(() => {
        events.push({ type: "end", t: Date.now() })
        inflight--
        res.writeHead(200, { "Content-Type": "application/json" })
        // Return empty list so driver fails fast after /json/list without launching Chrome
        res.end("[]")
      }, 60)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => fakeCdp.listen(0, "127.0.0.1", resolve))
  const cdpPort = fakeCdp.address().port

  try {
    const store = new StateStore(dataDir)
    store.update({ cdpUrl: `http://127.0.0.1:${cdpPort}`, autoLaunchBrowser: false })

    const hooks = await pluginModule.CopilotMcpBridgePlugin(
      {
        magpie: {
          option(_id, key) {
            if (key === "local_proxy") return false
            return undefined
          },
        },
      },
      { localProxy: false },
    )
    const loader = await hooks.auth.loader(async () => ({ key: "local" }))
    const makeReq = () =>
      loader.fetch("https://copilot-mcp-bridge.local/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "copilot-web-auto",
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        }),
      })

    const [r1, r2] = await Promise.all([makeReq(), makeReq()])
    assert.ok(r1.status >= 400 && r2.status >= 400)
    assert.equal(maxInflight, 1, `concurrent requests must serialize (maxInflight=${maxInflight})`)
    assert.ok(events.length >= 4, "both requests should hit fake CDP")
    assert.equal(events[0].type, "start")
    assert.equal(events[1].type, "end")
    assert.equal(events[2].type, "start")
  } finally {
    await new Promise((resolve) => fakeCdp.close(resolve))
    if (prevDir === undefined) delete process.env.COPILOT_MCP_BRIDGE_DIR
    else process.env.COPILOT_MCP_BRIDGE_DIR = prevDir
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("8. Enable/disable toggle pauses /v1 requests and boot/UI handle trailing-slash proxy paths", async () => {
  const dataDir = makeTempDir("cmb-toggle-")
  const fakeDriver = {
    getStatus: async () => ({ cdpConnected: true, hasCopilotTab: true, page: { hasInput: true } }),
    inspectDom: async () => ({ ok: true }),
    ask: async () => ({ text: "Ready", mode: "dom" }),
  }
  const svc = await startServer({ port: 0, mcpPort: 0, dataDir, driver: fakeDriver })
  try {
    const apiKey = svc.store.get().apiKey
    const uiToken = svc.store.uiToken

    const pauseRes = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/api/ui/config",
      headers: { "Content-Type": "application/json", "X-UI-Token": uiToken },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(pauseRes.status, 200)
    assert.equal(pauseRes.json.config.enabled, false)

    const pausedChat = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: "copilot-web-auto", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(pausedChat.status, 503)

    const pausedAnthropic = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/messages",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: "copilot-web-auto", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(pausedAnthropic.status, 503)
    assert.equal(pausedAnthropic.json.type, "error")

    const pausedQuickTest = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/api/ui/test-chat",
      headers: { "Content-Type": "application/json", "X-UI-Token": uiToken },
      body: JSON.stringify({ model: "copilot-web-auto", prompt: "hi" }),
    })
    assert.equal(pausedQuickTest.status, 503)

    const peerStore = new StateStore(dataDir)
    assert.equal(peerStore.get().enabled, false)

    const badProtoRel = await rawHttpRequest({ port: svc.port, reqPath: "//attacker.example/" })
    assert.ok(badProtoRel.status === 400 || badProtoRel.status === 404)
    assert.ok(!badProtoRel.text.includes(uiToken))

    // Sandboxed Magpie iframe sends Origin: null on CORS preflight OPTIONS without X-UI-Token
    const preflightNull = await rawHttpRequest({
      port: svc.port,
      method: "OPTIONS",
      reqPath: "/api/ui/status",
      headers: { Origin: "null", "Access-Control-Request-Headers": "x-ui-token" },
    })
    assert.equal(preflightNull.status, 204)
    assert.equal(preflightNull.headers["access-control-allow-origin"], "null")

    const unauthNullStatus = await rawHttpRequest({
      port: svc.port,
      method: "GET",
      reqPath: "/api/ui/status",
      headers: { Origin: "null" },
    })
    assert.equal(unauthNullStatus.status, 401)

    const resumeRes = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/api/ui/config",
      headers: { "Content-Type": "application/json", "X-UI-Token": uiToken },
      body: JSON.stringify({ enabled: true }),
    })
    assert.equal(resumeRes.status, 200)
    assert.equal(peerStore.reload().enabled, true)

    const okChat = await rawHttpRequest({
      port: svc.port,
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: "copilot-web-auto", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(okChat.status, 200)

    const bootSrc = fs.readFileSync(new URL("../page/boot.js", import.meta.url), "utf8")
    assert.match(bootSrc, /let target = serviceBase \|\|/)
    const uiHtml = await rawHttpRequest({ port: svc.port, reqPath: "/" })
    assert.equal(uiHtml.status, 200)
    assert.match(uiHtml.text, /const apiBase =/)
    assert.match(uiHtml.text, /一键启用/)
  } finally {
    await svc.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
