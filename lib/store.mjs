import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  COPILOT_CHAT_URL,
  DEFAULT_CDP_PORT,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MCP_PORT,
  PROVIDER_ID,
} from "./constants.mjs"

export function defaultDataDir() {
  const explicit = String(process.env.COPILOT_MCP_BRIDGE_DIR || "").trim()
  if (explicit) return path.resolve(explicit)
  const xdg = String(process.env.XDG_CONFIG_HOME || "").trim()
  const base = xdg || path.join(os.homedir(), ".config")
  return path.join(base, PROVIDER_ID)
}

export function generateApiKey() {
  return `cmb_${crypto.randomBytes(24).toString("hex")}`
}

export function generateMcpKey() {
  return crypto.randomBytes(24).toString("hex")
}

export function generateUiToken() {
  return crypto.randomBytes(24).toString("hex")
}

export function maskSecret(value, head = 6, tail = 4) {
  const s = String(value || "")
  if (!s) return ""
  if (s.length <= head + tail + 3) return "*".repeat(Math.min(8, s.length))
  return `${s.slice(0, head)}...${s.slice(-tail)}`
}

export class StateStore {
  constructor(dataDir = defaultDataDir()) {
    this.dataDir = path.resolve(dataDir)
    this.stateFile = path.join(this.dataDir, "state.json")
    this.inboxDir = path.join(this.dataDir, "inbox")
    this.outboxDir = path.join(this.dataDir, "outbox")
    this.chromeProfileDir = path.join(this.dataDir, "chrome-profile")
    this.uiToken = generateUiToken()
    this._state = this._load()
  }

  _ensureDirs() {
    fs.mkdirSync(this.dataDir, { recursive: true })
    fs.mkdirSync(this.inboxDir, { recursive: true })
    fs.mkdirSync(this.outboxDir, { recursive: true })
  }

  _defaults() {
    return {
      enabled: true,
      port: DEFAULT_LOCAL_PORT,
      mcpPort: DEFAULT_MCP_PORT,
      cdpUrl: `http://127.0.0.1:${DEFAULT_CDP_PORT}`,
      copilotUrl: COPILOT_CHAT_URL,
      apiKey: generateApiKey(),
      mcpKey: generateMcpKey(),
      mcpBasicUser: "copilot",
      mcpAuthMode: "url_token", // url_token | path_token | bearer | basic
      customMcpBaseUrl: "",
      bridgeMode: "dom", // dom | auto | mcp
      workspaceEnabled: false,
      workspaceDir: "",
      permissionMode: "safe", // safe | trusted
      autoApproveTools: false,
      toolBridge: true,
      requireApiKey: true,
      timeoutMs: 600_000,
    }
  }

  _load() {
    this._ensureDirs()
    const defaults = this._defaults()
    let existing = {}
    try {
      if (fs.existsSync(this.stateFile)) {
        existing = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) || {}
      }
    } catch {
      existing = {}
    }
    const merged = { ...defaults, ...existing }
    // v0.1.0 persisted the gateway default even when no port was configured.
    if (existing.port === 14330) merged.port = DEFAULT_LOCAL_PORT
    if (!merged.apiKey || typeof merged.apiKey !== "string") merged.apiKey = generateApiKey()
    if (!merged.mcpKey || typeof merged.mcpKey !== "string") merged.mcpKey = generateMcpKey()
    if (!["url_token", "path_token", "bearer", "basic"].includes(merged.mcpAuthMode)) {
      merged.mcpAuthMode = "url_token"
    }
    if (!["safe", "trusted"].includes(merged.permissionMode)) {
      merged.permissionMode = "safe"
    }
    if (!["dom", "auto", "mcp"].includes(merged.bridgeMode)) {
      merged.bridgeMode = "dom"
    }
    this._save(merged)
    return merged
  }

  _save(next) {
    this._ensureDirs()
    const tmp = `${this.stateFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, this.stateFile)
  }

  reload() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const disk = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) || {}
        this._state = { ...this._state, ...disk }
      }
    } catch {
      // Keep last known good state on transient read/parse errors
    }
    return this.get()
  }

  get() {
    return { ...this._state }
  }

  update(patch) {
    const next = { ...this._state, ...patch }
    this._state = next
    this._save(next)
    return this.get()
  }

  rotateApiKey() {
    return this.update({ apiKey: generateApiKey() })
  }

  rotateMcpKey() {
    return this.update({ mcpKey: generateMcpKey() })
  }
}
