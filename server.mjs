import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MCP_PORT,
  DEFAULT_MODELS,
  PACKAGE_VERSION,
  PROVIDER_ID,
  PROVIDER_NAME,
} from "./lib/constants.mjs"
import { StateStore, maskSecret } from "./lib/store.mjs"
import { UnifiedMcpServer } from "./lib/mcp-server.mjs"
import { TunnelManager, buildClientConfig, findCloudflared } from "./lib/tunnel.mjs"
import { CopilotBrowserDriver, findChromeBinary } from "./lib/browser-driver.mjs"
import {
  buildModelsListResponse,
  buildProtocolErrorResponse,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "./lib/translator.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_HTML_PATH = path.join(HERE, "ui", "index.html")
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || "").toLowerCase())
}

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8")
  const bb = Buffer.from(String(b || ""), "utf8")
  if (ba.length === 0 || ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function readReqBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error(`Request body exceeded ${maxBytes} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function ownOrigins(port) {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`])
}

function ownHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
}

function corsHeaders(req, { port, allowNullOrigin = false } = {}) {
  const origin = req?.headers?.origin
  const headers = { Vary: "Origin" }
  if (!origin) return headers
  const lower = String(origin).toLowerCase()
  if (ownOrigins(port).has(lower) || (origin === "null" && allowNullOrigin)) {
    headers["Access-Control-Allow-Origin"] = origin
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Api-Key, X-UI-Token, Anthropic-Version"
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
  }
  return headers
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  })
  res.end(JSON.stringify(obj))
}

async function pipeWebResponse(res, webRes, extraHeaders = {}) {
  const headers = { ...extraHeaders }
  webRes.headers.forEach((v, k) => {
    headers[k] = v
  })
  res.writeHead(webRes.status, headers)
  if (!webRes.body) {
    res.end()
    return
  }
  const reader = webRes.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) res.write(Buffer.from(value))
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
    res.end()
  }
}

export async function startServer({
  host = DEFAULT_LOCAL_HOST,
  port = null,
  mcpPort = null,
  dataDir = null,
  autoStartTunnel = false,
  driver = null,
  silentOnBusy = false,
  releaseOnStdinEnd = false,
} = {}) {
  const store = new StateStore(dataDir || undefined)
  const cfg = store.get()
  const listenPort = Number(port ?? cfg.port ?? DEFAULT_LOCAL_PORT)
  const listenMcpPort = Number(mcpPort ?? cfg.mcpPort ?? DEFAULT_MCP_PORT)

  if (!isLoopbackHost(host) && (!cfg.requireApiKey || !cfg.apiKey)) {
    throw new Error("Refusing to bind on a non-loopback address without API key authentication enabled")
  }

  const mcpServer = new UnifiedMcpServer({ store, port: listenMcpPort })
  await mcpServer.start()

  const tunnel = new TunnelManager({ store, mcpPort: mcpServer.port })
  const activeDriver = driver || new CopilotBrowserDriver({ store, mcpServer, tunnel })
  const recentLogs = []

  const pushLog = (entry) => {
    recentLogs.unshift({ at: new Date().toISOString(), ...entry })
    if (recentLogs.length > 50) recentLogs.length = 50
  }

  if (autoStartTunnel) {
    tunnel.start(mcpServer.port).catch(() => {})
  }

  let actualPort = listenPort

  const checkApiAuth = (req) => {
    const state = store.get()
    if (!state.requireApiKey) return true
    const auth = String(req.headers.authorization || "")
    const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : ""
    const xApiKey = String(req.headers["x-api-key"] || "").trim()
    const token = bearer || xApiKey
    return timingSafeEquals(token, state.apiKey)
  }

  const checkUiAuth = (req) => {
    const token = String(req.headers["x-ui-token"] || "").trim()
    return timingSafeEquals(token, store.uiToken)
  }

  const server = http.createServer(async (req, res) => {
    const baseOrigin = `http://${DEFAULT_LOCAL_HOST}:${actualPort}`
    const rawUrl = String(req.url || "/")
    if (rawUrl.startsWith("//")) {
      return sendJson(res, 400, { error: { message: "Invalid request URL", type: "invalid_request_error" } })
    }
    let urlObj
    try {
      urlObj = new URL(rawUrl, baseOrigin)
    } catch {
      return sendJson(res, 400, { error: { message: "Invalid request URL", type: "invalid_request_error" } })
    }
    if (urlObj.origin !== baseOrigin) {
      return sendJson(res, 400, { error: { message: "Invalid request URL", type: "invalid_request_error" } })
    }
    const pathname = urlObj.pathname

    // Host header DNS-rebinding protection on loopback
    if (isLoopbackHost(host)) {
      const reqHost = String(req.headers.host || "").toLowerCase()
      if (reqHost && !ownHosts(actualPort).has(reqHost)) {
        return sendJson(res, 403, { error: { message: "Forbidden Host header", type: "forbidden_host" } })
      }
    }

    const isHealth = pathname === "/health" || pathname === "/health.svg"
    const isUiApi = pathname.startsWith("/api/ui/")
    const origin = req.headers.origin

    // Origin protection: reject untrusted origins (including null, except /health and authenticated UI API)
    if (origin) {
      const lower = String(origin).toLowerCase()
      const hasValidUiToken = isUiApi && checkUiAuth(req)
      const isLocalOrigin = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(lower)
      const allowed =
        ownOrigins(actualPort).has(lower) ||
        hasValidUiToken ||
        (isHealth && (isLocalOrigin || origin === "null")) ||
        (origin === "null" && hasValidUiToken)
      if (!allowed) {
        return sendJson(res, 403, { error: { message: "Forbidden Origin", type: "forbidden_origin" } })
      }
    }

    const cors = corsHeaders(req, { port: actualPort, allowNullOrigin: isHealth || (isUiApi && checkUiAuth(req)) })

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors)
      res.end()
      return
    }

    if (pathname === "/health.svg" && req.method === "GET") {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store", ...cors })
      res.end(svg)
      return
    }

    if (pathname === "/health" && req.method === "GET") {
      const tStatus = tunnel.getStatus()
      const mStatus = mcpServer.getStatus()
      // Never expose API keys, MCP keys, or public MCP URLs in /health
      return sendJson(
        res,
        200,
        {
          ok: true,
          service: PROVIDER_ID,
          name: PROVIDER_NAME,
          version: PACKAGE_VERSION,
          port: actualPort,
          mcpPort: mcpServer.port,
          tunnel: { running: tStatus.running, mode: tStatus.mode },
          workspaceActive: mStatus.workspaceActive,
          permissionMode: mStatus.permissionMode,
        },
        cors,
      )
    }

    // Serve Console UI
    if ((pathname === "/" || pathname === "/index.html") && req.method === "GET") {
      try {
        const html = fs.readFileSync(UI_HTML_PATH, "utf8").replace("__UI_TOKEN__", store.uiToken)
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        })
        res.end(html)
      } catch (err) {
        sendJson(res, 500, { error: { message: err?.message || "Failed to load console UI" } })
      }
      return
    }

    // Require JSON Content-Type on all POST requests
    if (req.method === "POST") {
      const ct = String(req.headers["content-type"] || "").toLowerCase()
      if (!ct.includes("application/json")) {
        return sendJson(
          res,
          415,
          { error: { message: "Content-Type must be application/json", type: "unsupported_media_type" } },
          cors,
        )
      }
    }

    // UI Control API (requires per-start X-UI-Token)
    if (isUiApi) {
      if (!checkUiAuth(req)) {
        return sendJson(res, 401, { error: { message: "Invalid or missing X-UI-Token", type: "unauthorized" } }, cors)
      }

      if (pathname === "/api/ui/status" && req.method === "GET") {
        const state = store.get()
        const browser = await activeDriver.getStatus().catch((e) => ({ cdpConnected: false, error: e?.message || String(e) }))
        const tStatus = tunnel.getStatus()
        const mStatus = mcpServer.getStatus()
        const activeEndpoint = tStatus.mcpUrl || tStatus.localMcpUrl
        return sendJson(
          res,
          200,
          {
            ok: true,
            version: PACKAGE_VERSION,
            port: actualPort,
            config: {
              ...state,
              apiKeyMasked: maskSecret(state.apiKey),
              mcpKeyMasked: maskSecret(state.mcpKey),
            },
            models: DEFAULT_MODELS,
            browser,
            tunnel: tStatus,
            mcp: mStatus,
            clientConfig: buildClientConfig(activeEndpoint, {
              authMode: state.mcpAuthMode,
              mcpKey: state.mcpKey,
              basicUser: state.mcpBasicUser,
            }),
            activity: mcpServer.getActivity(),
            logs: recentLogs.slice(0, 20),
          },
          cors,
        )
      }

      if (pathname === "/api/ui/config" && req.method === "POST") {
        try {
          const body = JSON.parse((await readReqBody(req)) || "{}")
          const patch = {}
          if (typeof body.enabled === "boolean") patch.enabled = body.enabled
          if (typeof body.copilotUrl === "string" && body.copilotUrl.trim()) patch.copilotUrl = body.copilotUrl.trim()
          if (typeof body.cdpUrl === "string" && body.cdpUrl.trim()) patch.cdpUrl = body.cdpUrl.trim()
          if (typeof body.customMcpBaseUrl === "string") patch.customMcpBaseUrl = body.customMcpBaseUrl.trim()
          if (["dom", "auto", "mcp"].includes(body.bridgeMode)) patch.bridgeMode = body.bridgeMode
          if (["url_token", "path_token", "bearer", "basic"].includes(body.mcpAuthMode)) patch.mcpAuthMode = body.mcpAuthMode
          if (typeof body.mcpBasicUser === "string" && body.mcpBasicUser.trim()) patch.mcpBasicUser = body.mcpBasicUser.trim()
          if (typeof body.workspaceEnabled === "boolean") patch.workspaceEnabled = body.workspaceEnabled
          if (typeof body.workspaceDir === "string") patch.workspaceDir = body.workspaceDir.trim()
          if (["safe", "trusted"].includes(body.permissionMode)) patch.permissionMode = body.permissionMode
          if (typeof body.toolBridge === "boolean") patch.toolBridge = body.toolBridge
          if (typeof body.autoApproveTools === "boolean") patch.autoApproveTools = body.autoApproveTools
          if (typeof body.requireApiKey === "boolean") patch.requireApiKey = body.requireApiKey
          const updated = store.update(patch)
          return sendJson(res, 200, { ok: true, config: updated }, cors)
        } catch (err) {
          return sendJson(res, 400, { error: { message: err?.message || "Invalid config payload" } }, cors)
        }
      }

      if (pathname === "/api/ui/launch-browser" && req.method === "POST") {
        try {
          const browser = await activeDriver.launchBrowser()
          return sendJson(res, 200, { ok: true, browser }, cors)
        } catch (err) {
          return sendJson(res, Number(err?.httpStatus) || 500, { error: { message: err?.message || String(err) } }, cors)
        }
      }

      if (pathname === "/api/ui/tunnel/start" && req.method === "POST") {
        const status = await tunnel.start(mcpServer.port)
        return sendJson(res, 200, { ok: true, tunnel: status }, cors)
      }

      if (pathname === "/api/ui/tunnel/stop" && req.method === "POST") {
        tunnel.stop()
        return sendJson(res, 200, { ok: true, tunnel: tunnel.getStatus() }, cors)
      }

      if (pathname === "/api/ui/rotate-api-key" && req.method === "POST") {
        const next = store.rotateApiKey()
        return sendJson(res, 200, { ok: true, apiKey: next.apiKey }, cors)
      }

      if (pathname === "/api/ui/rotate-mcp-key" && req.method === "POST") {
        const next = store.rotateMcpKey()
        return sendJson(res, 200, { ok: true, mcpKey: next.mcpKey, tunnel: tunnel.getStatus() }, cors)
      }

      if (pathname === "/api/ui/debug-dom" && req.method === "GET") {
        const dom = await activeDriver.inspectDom()
        return sendJson(res, 200, dom, cors)
      }

      if (pathname === "/api/ui/diagnostics" && req.method === "GET") {
        const state = store.get()
        const browser = await activeDriver.getStatus().catch((e) => ({ cdpConnected: false, error: e?.message || String(e) }))
        const wsExists = Boolean(state.workspaceDir && fs.existsSync(state.workspaceDir))
        const wsIsDir = wsExists && fs.statSync(state.workspaceDir).isDirectory()
        const cfBin = findCloudflared()
        const chromeBin = findChromeBinary()
        return sendJson(
          res,
          200,
          {
            ok: true,
            checks: [
              { id: "runtime", label: "Node/Bun Runtime", ok: true, detail: `${process.version} (${process.platform}/${process.arch})` },
              { id: "gateway", label: "Local Gateway", ok: true, detail: `127.0.0.1:${actualPort}` },
              { id: "mcp", label: "MCP Server", ok: mcpServer.listening, detail: `127.0.0.1:${mcpServer.port} (${mcpServer.getStatus().toolCount} tools)` },
              { id: "chrome", label: "Chrome / Edge Binary", ok: Boolean(chromeBin), detail: chromeBin || "Not found" },
              { id: "cdp", label: "Copilot Browser Tab (CDP)", ok: Boolean(browser.cdpConnected && browser.hasCopilotTab), detail: browser.hasCopilotTab ? browser.copilotUrl : browser.error || "Not connected" },
              { id: "cloudflared", label: "cloudflared (Tunnel)", ok: Boolean(cfBin), detail: cfBin || "Not installed (only needed for Quick Tunnel)" },
              {
                id: "workspace",
                label: "Workspace Directory",
                ok: !state.workspaceEnabled || wsIsDir,
                detail: state.workspaceEnabled
                  ? wsIsDir
                    ? `${state.workspaceDir} (${state.permissionMode})`
                    : `Invalid path: ${state.workspaceDir || "(empty)"}`
                  : "Disabled (default)",
              },
            ],
          },
          cors,
        )
      }

      if (pathname === "/api/ui/test-chat" && req.method === "POST") {
        try {
          const state = store.get()
          if (state.enabled === false) {
            return sendJson(
              res,
              503,
              { error: { message: "Copilot MCP Bridge is paused. Enable it in the sidebar console.", type: "service_paused" } },
              cors,
            )
          }
          const body = JSON.parse((await readReqBody(req)) || "{}")
          const prompt = String(body.prompt || "Say OK in 3 words.").trim()
          const model = String(body.model || DEFAULT_MODELS[0].id)
          const started = Date.now()
          const result = await activeDriver.ask(prompt, {
            model,
            mode: state.bridgeMode,
            timeoutMs: state.timeoutMs,
          })
          const ms = Date.now() - started
          pushLog({ path: "/api/ui/test-chat", model, status: 200, ms, mode: result.mode })
          return sendJson(res, 200, { ok: true, text: result.text, mode: result.mode, ms }, cors)
        } catch (err) {
          pushLog({ path: "/api/ui/test-chat", status: Number(err?.httpStatus) || 502, error: err?.message || String(err) })
          return sendJson(res, Number(err?.httpStatus) || 502, { error: { message: err?.message || String(err) } }, cors)
        }
      }

      return sendJson(res, 404, { error: { message: "Unknown UI endpoint" } }, cors)
    }

    // OpenAI / Anthropic /v1/* endpoints (require cmb_ API key by default)
    if (pathname.startsWith("/v1/")) {
      if (!checkApiAuth(req)) {
        return sendJson(
          res,
          401,
          { error: { message: "Invalid or missing API key", type: "authentication_error" } },
          cors,
        )
      }

      if (pathname === "/v1/models" && req.method === "GET") {
        return sendJson(res, 200, buildModelsListResponse(), cors)
      }

      if (
        req.method === "POST" &&
        (pathname === "/v1/chat/completions" || pathname === "/v1/responses" || pathname === "/v1/messages")
      ) {
        let body
        try {
          body = JSON.parse((await readReqBody(req)) || "{}")
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON request body", type: "invalid_request_error" } }, cors)
        }
        const parsed =
          pathname === "/v1/messages"
            ? parseAnthropicRequest(body)
            : pathname === "/v1/responses"
              ? parseResponsesRequest(body)
              : parseChatRequest(body)
        const state = store.get()
        if (state.enabled === false) {
          const pausedRes = buildProtocolErrorResponse(
            parsed.protocol,
            Object.assign(new Error("Copilot MCP Bridge is paused. Enable it in the sidebar console."), {
              httpStatus: 503,
              code: "service_paused",
            }),
          )
          return pipeWebResponse(res, pausedRes, cors)
        }
        const started = Date.now()
        const webRes = await executeProtocolRequest(parsed, activeDriver, {
          mode: state.bridgeMode,
          toolBridge: state.toolBridge,
          timeoutMs: state.timeoutMs,
          onComplete({ model, mode, usage }) {
            pushLog({ path: pathname, model, mode, status: 200, ms: Date.now() - started, usage })
          },
        })
        if (webRes.status >= 400) {
          pushLog({ path: pathname, model: parsed.model, status: webRes.status, ms: Date.now() - started })
        }
        return pipeWebResponse(res, webRes, cors)
      }
    }

    return sendJson(res, 404, { error: { message: "Not found", type: "not_found" } }, cors)
  })

  await new Promise((resolve, reject) => {
    server.once("error", (err) => {
      if (silentOnBusy && err?.code === "EADDRINUSE") {
        resolve()
        return
      }
      reject(err)
    })
    server.listen(listenPort, host, () => {
      const addr = server.address()
      if (addr && typeof addr === "object") actualPort = addr.port
      resolve()
    })
  })

  const stop = async () => {
    tunnel.stop()
    await mcpServer.stop()
    await new Promise((resolve) => server.close(() => resolve()))
  }

  if (releaseOnStdinEnd) {
    process.stdin.resume()
    process.stdin.once("end", () => {
      stop().catch(() => {})
    })
  }

  return {
    server,
    port: actualPort,
    mcpPort: mcpServer.port,
    store,
    mcpServer,
    tunnel,
    driver: activeDriver,
    stop,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const port = process.env.PORT ? Number(process.env.PORT) : null
  const mcpPort = process.env.MCP_PORT ? Number(process.env.MCP_PORT) : null
  const host = process.env.HOST || DEFAULT_LOCAL_HOST
  const autoStartTunnel = process.env.AUTO_TUNNEL === "1" && process.env.NO_TUNNEL !== "1"
  startServer({ host, port, mcpPort, autoStartTunnel })
    .then((svc) => {
      console.log(`[${PROVIDER_ID}] Gateway listening on http://${host}:${svc.port}`)
      console.log(`[${PROVIDER_ID}] MCP server listening on http://${DEFAULT_LOCAL_HOST}:${svc.mcpPort}/mcp`)
    })
    .catch((err) => {
      console.error(`[${PROVIDER_ID}] Failed to start:`, err?.message || err)
      process.exit(1)
    })
}
