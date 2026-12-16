import { spawn, spawnSync } from "node:child_process"
import { DEFAULT_LOCAL_HOST } from "./constants.mjs"

const TRY_CF_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i

export function findCloudflared(probe = spawnSync) {
  const candidates = [
    process.env.CLOUDFLARED_BIN,
    "cloudflared",
    "/usr/bin/cloudflared",
    "/usr/local/bin/cloudflared",
    "/opt/homebrew/bin/cloudflared",
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      const r = probe(bin, ["--version"], { encoding: "utf8", timeout: 3000 })
      if (r.status === 0) return bin
    } catch {}
  }
  return null
}

export function formatMcpEndpoint(baseUrl, { mcpKey, authMode = "url_token" } = {}) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "")
  if (!clean) return ""
  if (clean.includes("/mcp/") || clean.includes("token=")) return clean
  const endpoint = clean.endsWith("/mcp") ? clean : `${clean}/mcp`
  if (!mcpKey) return endpoint
  if (authMode === "path_token") return `${endpoint}/${encodeURIComponent(mcpKey)}`
  if (authMode === "url_token") return `${endpoint}?token=${encodeURIComponent(mcpKey)}`
  return endpoint
}

export function buildClientConfig(endpointUrl, { authMode = "url_token", mcpKey = "", basicUser = "copilot" } = {}) {
  const server = { type: "http", url: endpointUrl }
  if (authMode === "bearer" && mcpKey) {
    server.headers = { Authorization: `Bearer ${mcpKey}` }
  } else if (authMode === "basic" && mcpKey) {
    const encoded = Buffer.from(`${basicUser || "copilot"}:${mcpKey}`, "utf8").toString("base64")
    server.headers = { Authorization: `Basic ${encoded}` }
  }
  return JSON.stringify(
    {
      mcpServers: {
        "copilot-mcp-bridge": server,
      },
    },
    null,
    2,
  )
}

export class TunnelManager {
  constructor({ store, mcpPort } = {}) {
    this.store = store
    this.mcpPort = mcpPort
    this.child = null
    this.publicBaseUrl = ""
    this.error = ""
    this.startedAt = null
    this._startPromise = null
  }

  buildMcpUrl(baseUrl) {
    const s = this.store.get()
    return formatMcpEndpoint(baseUrl, { mcpKey: s.mcpKey, authMode: s.mcpAuthMode })
  }

  getLocalMcpUrl() {
    const s = this.store.get()
    const base = `http://${DEFAULT_LOCAL_HOST}:${this.mcpPort || s.mcpPort}`
    return formatMcpEndpoint(base, { mcpKey: s.mcpKey, authMode: s.mcpAuthMode })
  }

  getStatus() {
    const s = this.store.get()
    const custom = String(s.customMcpBaseUrl || "").trim()
    const localMcpUrl = this.getLocalMcpUrl()
    if (custom) {
      return {
        mode: "custom",
        running: true,
        publicBaseUrl: custom,
        mcpUrl: this.buildMcpUrl(custom),
        localMcpUrl,
        error: "",
        cloudflaredInstalled: Boolean(findCloudflared()),
      }
    }
    const running = Boolean(this.publicBaseUrl && this.child && !this.child.killed && this.child.exitCode === null)
    return {
      mode: running ? "quick" : "stopped",
      running,
      publicBaseUrl: running ? this.publicBaseUrl : "",
      mcpUrl: running ? this.buildMcpUrl(this.publicBaseUrl) : "",
      localMcpUrl,
      error: this.error,
      startedAt: this.startedAt,
      cloudflaredInstalled: Boolean(findCloudflared()),
    }
  }

  async start(mcpPort = this.mcpPort) {
    if (mcpPort) this.mcpPort = mcpPort
    const custom = String(this.store.get().customMcpBaseUrl || "").trim()
    if (custom) return this.getStatus()
    if (this.child && this.child.exitCode === null && this.publicBaseUrl) {
      return this.getStatus()
    }
    if (this._startPromise) return this._startPromise

    this._startPromise = this._spawnQuickTunnel().finally(() => {
      this._startPromise = null
    })
    return this._startPromise
  }

  async _spawnQuickTunnel(timeoutMs = 20_000) {
    this.stop()
    const bin = findCloudflared()
    if (!bin) {
      this.error = "未找到可运行的 cloudflared，请检查安装路径或设置自定义 MCP 地址。"
      return this.getStatus()
    }

    this.error = ""
    this.publicBaseUrl = ""
    const target = `http://${DEFAULT_LOCAL_HOST}:${this.mcpPort}`

    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(this.getStatus())
      }

      const child = spawn(bin, ["tunnel", "--no-autoupdate", "--url", target], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      this.child = child
      this.startedAt = Date.now()
      let lastLog = ""

      const onData = (buf) => {
        if (this.child !== child || settled) return
        const output = lastLog + buf.toString("utf8")
        const m = TRY_CF_RE.exec(output)
        lastLog = output.slice(-600)
        if (m) {
          this.publicBaseUrl = m[0]
          this.error = ""
          done()
        }
      }

      child.stdout.on("data", onData)
      child.stderr.on("data", onData)
      child.on("error", (err) => {
        if (this.child === child) {
          this.stop()
          this.error = err?.message || String(err)
        }
        done()
      })
      child.on("exit", (code) => {
        if (this.child === child) {
          this.child = null
          this.startedAt = null
          this.error = this.publicBaseUrl
            ? "Cloudflare 隧道已断开，请重新启动。"
            : `cloudflared exited with code ${code}: ${lastLog.trim().slice(-200)}`
          this.publicBaseUrl = ""
        }
        done()
      })

      const timer = setTimeout(() => {
        if (this.child === child) {
          this.stop()
          this.error = "等待 Cloudflare 隧道地址超时，请检查网络后重试。"
        }
        done()
      }, timeoutMs)
    })
  }

  stop() {
    if (this.child) {
      try {
        this.child.kill("SIGTERM")
      } catch {}
      this.child = null
    }
    this.publicBaseUrl = ""
    this.startedAt = null
  }
}
