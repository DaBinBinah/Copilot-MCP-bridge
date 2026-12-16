import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { DEFAULT_LOCAL_HOST, DEFAULT_MCP_PORT, PACKAGE_VERSION } from "./constants.mjs"
import { WorkspaceToolRuntime } from "./workspace-tools.mjs"

const FILE_ID_RE = /^cmb_[a-f0-9]{8,16}$/
const TASK_ID_RE = /^t_[a-f0-9]{8,16}$/
const MAX_READ_LINES = 400
const MAX_READ_CHARS = 32_000
const MAX_OUTBOX_KEEP = 5
const AUTH_WINDOW_MS = 60_000
const AUTH_MAX_FAILS = 10
const AUTH_BAN_MS = 5 * 60_000

const RELAY_MCP_TOOLS = [
  {
    name: "read_inbox",
    description:
      "Read a paginated slice of the sandboxed inbox prompt file by file_id. Call repeatedly with NEXT_START_LINE if HAS_MORE is true.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The inbox file_id provided in the user instruction (e.g. cmb_1a2b3c4d).",
        },
        start_line: {
          type: "integer",
          description: "1-based inclusive starting line number (default 1).",
          minimum: 1,
        },
        end_line: {
          type: "integer",
          description: "1-based inclusive ending line number (optional).",
          minimum: 1,
        },
      },
      required: ["file_id"],
    },
  },
  {
    name: "write_outbox",
    description:
      "Write your complete final response for task_id to the sandboxed outbox so the waiting local client receives it immediately.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: "The task_id provided in the user instruction (e.g. t_1a2b3c4d).",
        },
        content: {
          type: "string",
          description: "The complete final response text to deliver to the client.",
        },
      },
      required: ["task_id", "content"],
    },
  },
]

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8")
  const bb = Buffer.from(String(b || ""), "utf8")
  if (ba.length === 0 || ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function readJsonBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error("Request body too large"))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8")
        resolve(raw ? JSON.parse(raw) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on("error", reject)
  })
}

export class UnifiedMcpServer {
  constructor({ store, port } = {}) {
    if (!store) throw new Error("UnifiedMcpServer requires store")
    this.store = store
    this.port = Number(port ?? store.get().mcpPort ?? DEFAULT_MCP_PORT)
    this.server = null
    this.listening = false
    this.pendingTasks = new Map()
    this.authFailures = new Map()
    this.lastActivityAt = null
    this.stats = { reads: 0, writes: 0, calls: 0, workspaceCalls: 0 }
    this.activity = []
    this.workspaceRuntime = new WorkspaceToolRuntime({ store })
  }

  _recordActivity(entry) {
    this.lastActivityAt = new Date().toISOString()
    this.activity.unshift({ at: this.lastActivityAt, ...entry })
    if (this.activity.length > 60) this.activity.length = 60
  }

  _clientIp(req) {
    const fwd = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim()
    return fwd || req.socket?.remoteAddress || "unknown"
  }

  _isBanned(ip) {
    const rec = this.authFailures.get(ip)
    if (!rec) return false
    if (rec.banUntil && Date.now() < rec.banUntil) return true
    if (rec.banUntil && Date.now() >= rec.banUntil) {
      this.authFailures.delete(ip)
    }
    return false
  }

  _recordAuthFailure(ip) {
    const now = Date.now()
    const rec = this.authFailures.get(ip) || { times: [], banUntil: 0 }
    rec.times = rec.times.filter((t) => now - t < AUTH_WINDOW_MS)
    rec.times.push(now)
    if (rec.times.length >= AUTH_MAX_FAILS) {
      rec.banUntil = now + AUTH_BAN_MS
    }
    this.authFailures.set(ip, rec)
  }

  _checkAuth(req, urlObj) {
    const s = this.store.get()
    const expected = s.mcpKey
    // 1. Path token: /mcp/<key>
    const m = /^\/mcp\/([^/?#]+)\/?$/.exec(urlObj.pathname)
    if (m && timingSafeEquals(decodeURIComponent(m[1]), expected)) return true
    // 2. Query token: /mcp?token=<key>
    const q = urlObj.searchParams.get("token")
    if (q && timingSafeEquals(q, expected)) return true
    // 3. Bearer header (always accepted alongside URL/path modes)
    const auth = String(req.headers.authorization || "")
    if (auth.toLowerCase().startsWith("bearer ")) {
      if (timingSafeEquals(auth.slice(7).trim(), expected)) return true
    }
    // 4. Basic auth header (username:mcpKey)
    if (auth.toLowerCase().startsWith("basic ")) {
      try {
        const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8")
        const idx = decoded.indexOf(":")
        if (idx > 0) {
          const user = decoded.slice(0, idx)
          const pass = decoded.slice(idx + 1)
          const expectedUser = s.mcpBasicUser || "copilot"
          if (timingSafeEquals(user, expectedUser) && timingSafeEquals(pass, expected)) return true
        }
      } catch {}
    }
    return false
  }

  _sendJson(res, status, obj, extraHeaders = {}) {
    const body = obj === null ? "" : JSON.stringify(obj)
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    })
    res.end(body)
  }

  createTask(fullPromptText) {
    const fileId = `cmb_${crypto.randomBytes(4).toString("hex")}`
    const taskId = `t_${crypto.randomBytes(4).toString("hex")}`
    const text = String(fullPromptText ?? "")
    const filePath = path.join(this.store.inboxDir, `${fileId}.txt`)
    fs.mkdirSync(this.store.inboxDir, { recursive: true })
    fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 })
    const totalLines = text ? text.split(/\r?\n/).length : 0

    let resolveWaiter
    let rejectWaiter
    const promise = new Promise((resolve, reject) => {
      resolveWaiter = resolve
      rejectWaiter = reject
    })

    const record = {
      taskId,
      fileId,
      filePath,
      createdAt: Date.now(),
      resolved: false,
      resolve: (content) => {
        if (record.resolved) return
        record.resolved = true
        this.pendingTasks.delete(taskId)
        resolveWaiter(content)
      },
      reject: (err) => {
        if (record.resolved) return
        record.resolved = true
        this.pendingTasks.delete(taskId)
        rejectWaiter(err)
      },
    }
    this.pendingTasks.set(taskId, record)

    const cleanup = () => {
      this.pendingTasks.delete(taskId)
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
      } catch {}
    }

    return {
      fileId,
      taskId,
      totalLines,
      charCount: text.length,
      promise,
      cleanup,
    }
  }

  _handleReadInbox(args = {}) {
    const fileId = String(args.file_id || "").trim()
    if (!FILE_ID_RE.test(fileId)) {
      throw new Error(`Invalid file_id format: expected cmb_<hex>`)
    }
    const filePath = path.join(this.store.inboxDir, `${fileId}.txt`)
    if (!fs.existsSync(filePath)) {
      throw new Error(`Inbox file not found or already cleaned up: ${fileId}`)
    }
    const content = fs.readFileSync(filePath, "utf8")
    const lines = content.split(/\r?\n/)
    const totalLines = lines.length
    const startLine = Math.max(1, Number(args.start_line) || 1)
    const reqEnd = Number(args.end_line) || startLine + MAX_READ_LINES - 1
    let endLine = Math.min(totalLines, Math.max(startLine, reqEnd), startLine + MAX_READ_LINES - 1)

    const selected = []
    let chars = 0
    for (let i = startLine; i <= endLine; i++) {
      const line = lines[i - 1]
      if (selected.length > 0 && chars + line.length + 1 > MAX_READ_CHARS) {
        endLine = i - 1
        break
      }
      selected.push(line)
      chars += line.length + 1
    }
    const hasMore = endLine < totalLines
    this.stats.reads += 1

    const header = [
      `FILE_ID=${fileId}`,
      `LINES=${startLine}-${endLine}/${totalLines}`,
      `HAS_MORE=${hasMore ? "true" : "false"}`,
      ...(hasMore ? [`NEXT_START_LINE=${endLine + 1}`] : []),
    ].join(" ")
    return `${header}\n---\n${selected.join("\n")}`
  }

  _handleWriteOutbox(args = {}) {
    const taskId = String(args.task_id || "").trim()
    if (!TASK_ID_RE.test(taskId)) {
      throw new Error(`Invalid task_id format: expected t_<hex>`)
    }
    const content = String(args.content ?? "")
    fs.mkdirSync(this.store.outboxDir, { recursive: true })
    const outPath = path.join(this.store.outboxDir, `${taskId}.txt`)
    fs.writeFileSync(outPath, content, { encoding: "utf8", mode: 0o600 })
    this._pruneOutbox()

    const rec = this.pendingTasks.get(taskId)
    if (rec) rec.resolve(content)
    this.stats.writes += 1

    return `OUTBOX_WRITTEN task_id=${taskId} chars=${content.length}`
  }

  _pruneOutbox() {
    try {
      const files = fs
        .readdirSync(this.store.outboxDir)
        .filter((f) => f.endsWith(".txt"))
        .map((f) => {
          const full = path.join(this.store.outboxDir, f)
          return { full, mtime: fs.statSync(full).mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
      for (const old of files.slice(MAX_OUTBOX_KEEP)) {
        try {
          fs.unlinkSync(old.full)
        } catch {}
      }
    } catch {}
  }

  _getToolsList() {
    return [...RELAY_MCP_TOOLS, ...this.workspaceRuntime.getToolDefinitions()]
  }

  async _handleJsonRpc(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      }
    }
    const { id, method, params = {} } = msg
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} }
    }
    if (method === "initialize") {
      const instructions = this.workspaceRuntime.getInstructions()
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion || "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: "copilot-mcp-bridge",
            version: PACKAGE_VERSION,
          },
          ...(instructions ? { instructions } : {}),
        },
      }
    }
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: this._getToolsList() },
      }
    }
    if (method === "tools/call") {
      this.stats.calls += 1
      const toolName = String(params.name || "")
      const toolArgs = params.arguments || {}
      const started = Date.now()
      try {
        if (toolName === "read_inbox") {
          const text = this._handleReadInbox(toolArgs)
          this._recordActivity({ tool: toolName, ok: true, ms: Date.now() - started, summary: `file_id=${toolArgs.file_id || ""}` })
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } }
        }
        if (toolName === "write_outbox") {
          const text = this._handleWriteOutbox(toolArgs)
          this._recordActivity({ tool: toolName, ok: true, ms: Date.now() - started, summary: `task_id=${toolArgs.task_id || ""}` })
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } }
        }
        this.stats.workspaceCalls += 1
        const structured = await this.workspaceRuntime.callTool(toolName, toolArgs)
        const text = typeof structured === "string" ? structured : JSON.stringify(structured, null, 2)
        this._recordActivity({
          tool: toolName,
          ok: true,
          ms: Date.now() - started,
          summary: String(toolArgs.path || toolArgs.pattern || toolArgs.command || "").slice(0, 80),
        })
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
            structuredContent: typeof structured === "object" && structured !== null ? structured : undefined,
            isError: false,
          },
        }
      } catch (err) {
        this._recordActivity({
          tool: toolName,
          ok: false,
          ms: Date.now() - started,
          summary: String(err?.message || err).slice(0, 120),
        })
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
            isError: true,
          },
        }
      }
    }
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${method}` },
    }
  }

  getStatus() {
    const s = this.store.get()
    return {
      listening: this.listening,
      port: this.port,
      workspaceActive: this.workspaceRuntime.isActive(),
      workspaceEnabled: Boolean(s.workspaceEnabled),
      workspaceDir: s.workspaceDir || "",
      permissionMode: s.permissionMode || "safe",
      authMode: s.mcpAuthMode || "url_token",
      toolCount: this._getToolsList().length,
      pendingTasks: this.pendingTasks.size,
      stats: { ...this.stats },
      lastActivityAt: this.lastActivityAt,
    }
  }

  getActivity() {
    return this.activity.slice(0, 40)
  }

  async start() {
    if (this.server && this.listening) return this
    const server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url || "/", `http://${DEFAULT_LOCAL_HOST}:${this.port}`)
      const pathname = urlObj.pathname

      if (pathname === "/health") {
        return this._sendJson(res, 200, {
          ok: true,
          service: "copilot-mcp-bridge-mcp",
          version: PACKAGE_VERSION,
          workspaceActive: this.workspaceRuntime.isActive(),
        })
      }

      if (pathname.startsWith("/.well-known/")) {
        return this._sendJson(res, 200, {
          resource: `http://${DEFAULT_LOCAL_HOST}:${this.port}/mcp`,
          bearer_methods_supported: ["header", "query", "path"],
        })
      }

      const isMcpPath = pathname === "/mcp" || pathname === "/mcp/" || /^\/mcp\/[^/?#]+\/?$/.test(pathname)
      if (!isMcpPath) {
        return this._sendJson(res, 404, { error: "Not found" })
      }

      const ip = this._clientIp(req)
      if (this._isBanned(ip)) {
        return this._sendJson(res, 429, { error: "Too many failed authentication attempts" })
      }

      if (!this._checkAuth(req, urlObj)) {
        this._recordAuthFailure(ip)
        return this._sendJson(res, 401, { error: "Unauthorized" })
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id",
        })
        res.end()
        return
      }

      if (req.method === "GET") {
        return this._sendJson(res, 200, {
          ok: true,
          transport: "streamable-http",
          server: "copilot-mcp-bridge",
          version: PACKAGE_VERSION,
          tools: this._getToolsList().map((t) => t.name),
        })
      }

      if (req.method === "DELETE") {
        res.writeHead(204)
        res.end()
        return
      }

      if (req.method !== "POST") {
        return this._sendJson(res, 405, { error: "Method not allowed" })
      }

      const ct = String(req.headers["content-type"] || "").toLowerCase()
      if (!ct.includes("application/json")) {
        return this._sendJson(res, 415, { error: "Content-Type must be application/json" })
      }

      let payload
      try {
        payload = await readJsonBody(req)
      } catch (err) {
        return this._sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err?.message || "Parse error" },
        })
      }

      const sessionId = req.headers["mcp-session-id"] || crypto.randomBytes(8).toString("hex")
      if (Array.isArray(payload)) {
        const responses = []
        for (const item of payload) {
          const r = await this._handleJsonRpc(item)
          if (r !== null) responses.push(r)
        }
        if (responses.length === 0) {
          res.writeHead(202, { "Mcp-Session-Id": String(sessionId) })
          res.end()
          return
        }
        return this._sendJson(res, 200, responses, { "Mcp-Session-Id": String(sessionId) })
      }

      const result = await this._handleJsonRpc(payload)
      if (result === null) {
        res.writeHead(202, { "Mcp-Session-Id": String(sessionId) })
        res.end()
        return
      }
      return this._sendJson(res, 200, result, { "Mcp-Session-Id": String(sessionId) })
    })

    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(this.port, DEFAULT_LOCAL_HOST, () => {
        server.off("error", reject)
        const addr = server.address()
        if (addr && typeof addr === "object") this.port = addr.port
        this.server = server
        this.listening = true
        resolve()
      })
    })
    return this
  }

  async stop() {
    this.listening = false
    for (const rec of this.pendingTasks.values()) {
      rec.reject(new Error("MCP server stopped"))
    }
    this.pendingTasks.clear()
    if (this.server) {
      const s = this.server
      this.server = null
      await new Promise((resolve) => s.close(() => resolve()))
    }
  }
}
