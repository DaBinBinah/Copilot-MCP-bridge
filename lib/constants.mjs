import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const PROVIDER_ID = "copilot-mcp-bridge"
export const PROVIDER_NAME = "Copilot MCP Bridge"
export const PACKAGE_NAME = "copilot-mcp-bridge"
export const PACKAGE_VERSION = "0.1.2"

export const DEFAULT_LOCAL_HOST = "127.0.0.1"
export const DEFAULT_LOCAL_PORT = 14332
export const DEFAULT_MCP_PORT = 14331
export const DEFAULT_CDP_PORT = 29230

export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_RESPONSES = "@ai-sdk/openai"
export const NPM_ANTHROPIC = "@ai-sdk/anthropic"

export const COPILOT_CHAT_URL = "https://copilot.cloud.microsoft/chat/"
export const COPILOT_ALT_HOSTS = ["copilot.cloud.microsoft", "m365.cloud.microsoft"]

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
export const SSE_HEARTBEAT_MS = 10_000

export function loadIconDataUri() {
  try {
    const buf = fs.readFileSync(path.join(HERE, "..", "page", "icon.png"))
    return `data:image/png;base64,${buf.toString("base64")}`
  } catch {
    return ""
  }
}

export const ICON_DATA_URI = loadIconDataUri()

export const DEFAULT_MODELS = [
  {
    id: "copilot-web-auto",
    name: "Copilot Web Auto",
    description: "保持 Copilot 网页当前模型选择（自动路由）",
    selectorMode: "auto",
    context: 200_000,
    output: 32_768,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "copilot-gpt-quick",
    name: "Copilot GPT Quick",
    description: "自动切换至 GPT 快速思考 / Quick Response 档位",
    selectorMode: "gpt-quick",
    context: 200_000,
    output: 32_768,
    reasoning: false,
    attachment: true,
    tool_call: true,
  },
  {
    id: "copilot-gpt-deep",
    name: "Copilot GPT Deep Thinking",
    description: "自动切换至 GPT 深度思考 / Think Deeper 档位",
    selectorMode: "gpt-deep",
    context: 200_000,
    output: 65_536,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "copilot-claude-sonnet",
    name: "Copilot Claude Sonnet",
    description: "自动切换至 Claude Sonnet（需租户已启用 Anthropic 模型）",
    selectorMode: "claude-sonnet",
    context: 200_000,
    output: 32_768,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "copilot-claude-opus",
    name: "Copilot Claude Opus",
    description: "自动切换至 Claude Opus（需租户已启用 Anthropic 模型）",
    selectorMode: "claude-opus",
    context: 200_000,
    output: 65_536,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
]

export function stripProviderPrefix(modelId) {
  const s = String(modelId || "").trim()
  if (!s) return DEFAULT_MODELS[0].id
  if (s.startsWith(`${PROVIDER_ID}/`)) return s.slice(PROVIDER_ID.length + 1)
  const slash = s.indexOf("/")
  if (slash > 0 && s.slice(0, slash).includes("copilot")) {
    return s.slice(slash + 1)
  }
  return s
}

export function resolveModelMeta(modelId) {
  const id = stripProviderPrefix(modelId)
  return (
    DEFAULT_MODELS.find((m) => m.id === id) || {
      ...DEFAULT_MODELS[0],
      id,
      name: id,
    }
  )
}

export function toConfigModel(m) {
  return {
    id: m.id,
    name: m.name,
    attachment: Boolean(m.attachment),
    reasoning: Boolean(m.reasoning),
    temperature: true,
    tool_call: Boolean(m.tool_call),
    limit: {
      context: m.context || 200_000,
      output: m.output || 32_768,
    },
    modalities: {
      input: m.attachment ? ["text", "image"] : ["text"],
      output: ["text"],
    },
  }
}
