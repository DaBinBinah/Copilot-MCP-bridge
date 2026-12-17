import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MODELS,
  NPM_CHAT,
  PROVIDER_ID,
  PROVIDER_NAME,
  toConfigModel,
} from "./lib/constants.mjs"
import {
  buildModelsListResponse,
  buildProtocolErrorResponse,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "./lib/translator.mjs"
import { defaultDataDir, StateStore } from "./lib/store.mjs"
import { CopilotBrowserDriver } from "./lib/browser-driver.mjs"

const VIRTUAL_BASE_URL = "https://copilot-mcp-bridge.local/v1"
const HERE = path.dirname(fileURLToPath(import.meta.url))

let localServerPromise = null
let gatewayWatch = null
let directStoreRef = null
let directDriverRef = null

function getDirectDriver() {
  const dir = defaultDataDir()
  if (!directStoreRef || !directDriverRef || directStoreRef.dataDir !== dir) {
    directStoreRef = new StateStore(dir)
    directDriverRef = new CopilotBrowserDriver({ store: directStoreRef })
  }
  return { store: directStoreRef, driver: directDriverRef }
}

function getOption(magpie, key, fallback) {
  try {
    const val = magpie?.option?.(PROVIDER_ID, key)
    return val === undefined ? fallback : val
  } catch {
    return fallback
  }
}

function getBoolOption(magpie, key, fallback = false) {
  const v = getOption(magpie, key, fallback)
  if (typeof v === "boolean") return v
  if (v === "true" || v === "1") return true
  if (v === "false" || v === "0") return false
  return fallback
}

function getNumberOption(magpie, key, fallback) {
  const n = Number(getOption(magpie, key, fallback))
  return Number.isFinite(n) && n > 0 ? n : fallback
}

async function probeExistingGateway(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return false
    const data = await res.json().catch(() => null)
    return Boolean(data?.ok && data?.service === PROVIDER_ID)
  } catch {
    return false
  }
}

function ensureLocalService(port, { autoStartTunnel = false } = {}) {
  if (!localServerPromise) {
    localServerPromise = (async () => {
      if (await probeExistingGateway(port)) {
        return { port, reused: true, stop: async () => {} }
      }
      const m = await import(pathToFileURL(path.join(HERE, "server.mjs")).href)
      const svc = await m.startServer({
        port,
        autoStartTunnel,
        silentOnBusy: true,
        releaseOnStdinEnd: Boolean(process.env.MAGPIE_PLUGIN_HOST),
      })
      return svc
    })().catch((err) => {
      localServerPromise = null
      console.error(`[${PROVIDER_ID}] failed to start local gateway:`, err?.message || err)
      return null
    })
  }
  return localServerPromise
}

async function stopLocalService() {
  const pending = localServerPromise
  localServerPromise = null
  const svc = await pending?.catch(() => null)
  try {
    await svc?.stop?.()
  } catch {}
}

function isLocalProxyEnabled(magpie, pluginOptions) {
  if (pluginOptions?.localProxy === false || pluginOptions?.local_proxy === false) return false
  if (pluginOptions?.localProxy === true || pluginOptions?.local_proxy === true) return true
  return getBoolOption(magpie, "local_proxy", true)
}

function watchLocalService(magpie, pluginOptions) {
  let seenOn = false
  const tick = async () => {
    const wanted = isLocalProxyEnabled(magpie, pluginOptions)
    const port = getNumberOption(magpie, "port", pluginOptions?.port || DEFAULT_LOCAL_PORT)
    const autoTunnel = getBoolOption(magpie, "auto_tunnel", false)
    if (wanted) {
      seenOn = true
      await ensureLocalService(port, { autoStartTunnel: autoTunnel })
    } else if (seenOn && localServerPromise) {
      await stopLocalService()
    }
  }
  if (gatewayWatch) clearInterval(gatewayWatch)
  gatewayWatch = setInterval(() => tick().catch(() => {}), 2500)
  gatewayWatch.unref?.()
  return tick().catch(() => {})
}

function parseRemoteAuthKey(rawKey) {
  const s = String(rawKey || "").trim()
  if (!s || s.toLowerCase() === "local") return { mode: "local" }
  try {
    const parsed = JSON.parse(s)
    if (parsed && typeof parsed === "object" && parsed.baseUrl) {
      return {
        mode: "remote",
        baseUrl: String(parsed.baseUrl).replace(/\/+$/, ""),
        apiKey: String(parsed.apiKey || ""),
      }
    }
  } catch {}
  if (s.startsWith("http://") || s.startsWith("https://")) {
    return { mode: "remote", baseUrl: s.replace(/\/+$/, ""), apiKey: "" }
  }
  return { mode: "local", apiKey: s }
}

export const CopilotMcpBridgePlugin = async (input = {}, options = {}) => {
  const magpie = input?.magpie
  if (magpie || options?.localProxy === true || options?.local_proxy === true) {
    watchLocalService(magpie, options)
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      options: [
        {
          key: "local_proxy",
          type: "boolean",
          label: "Local Gateway & MCP Console",
          description: "Run local OpenAI/Anthropic gateway, MCP server, and sidebar console on 127.0.0.1",
          default: true,
        },
        {
          key: "port",
          type: "number",
          label: "Local Port",
          description: `Loopback port for the local gateway and console (default ${DEFAULT_LOCAL_PORT})`,
          default: DEFAULT_LOCAL_PORT,
        },
        {
          key: "bridge_mode",
          type: "select",
          label: "Bridge Mode",
          description: "dom (direct Copilot page, default), auto (MCP when tunnel active), or mcp (Sandboxed MCP)",
          default: "dom",
          options: [
            { value: "dom", label: "Direct Browser DOM" },
            { value: "auto", label: "Auto (MCP + DOM fallback)" },
            { value: "mcp", label: "Sandboxed MCP Relay" },
          ],
        },
        {
          key: "tool_bridge",
          type: "boolean",
          label: "Tool Call Bridge",
          description: "Bridge OpenAI/Anthropic function tools via prompt tags for coding agents",
          default: true,
        },
        {
          key: "auto_tunnel",
          type: "boolean",
          label: "Auto-Start Cloudflare Tunnel",
          description: "Automatically start a Quick Tunnel for the MCP server on startup",
          default: false,
        },
      ],
      methods: [
        {
          type: "api",
          label: "一键启用本地 Microsoft 365 Copilot（默认已自动配置）",
          prompts: [
            {
              type: "text",
              key: "key",
              message: '直接回车或输入 "local" 即可启用本地 Copilot（如需连接远程网关，粘贴其地址）',
              placeholder: "local",
            },
          ],
          async callback(inputs = {}) {
            try {
              const raw = String(inputs?.key || "local").trim() || "local"
              return { type: "success", key: raw }
            } catch (err) {
              return { type: "failed", error: err?.message || String(err || "Sign-in failed") }
            }
          },
        },
      ],
      async loader(getAuth) {
        const stored = typeof getAuth === "function" ? await getAuth().catch(() => null) : getAuth
        if (!stored) return {}

        const parsedAuth = parseRemoteAuthKey(stored.key || stored.access || "local")

        return {
          apiKey: parsedAuth.apiKey || "copilot-mcp-bridge-local",
          baseURL: parsedAuth.mode === "remote" ? parsedAuth.baseUrl : VIRTUAL_BASE_URL,
          async fetch(reqInput, init = {}) {
            const url = typeof reqInput === "string" ? reqInput : reqInput?.url || ""
            const signal = init?.signal || (typeof reqInput === "object" ? reqInput?.signal : undefined)

            if (parsedAuth.mode === "remote") {
              const target = url.startsWith(VIRTUAL_BASE_URL)
                ? `${parsedAuth.baseUrl}${url.slice(VIRTUAL_BASE_URL.length)}`
                : url
              const headers = new Headers(init?.headers || {})
              if (parsedAuth.apiKey && !headers.has("authorization")) {
                headers.set("authorization", `Bearer ${parsedAuth.apiKey}`)
              }
              return globalThis.fetch(target, { ...init, headers, signal })
            }

            // Evaluate options dynamically on every request
            const localProxyEnabled = isLocalProxyEnabled(magpie, options)
            const port = getNumberOption(magpie, "port", options?.port || DEFAULT_LOCAL_PORT)
            const bridgeModeOption = getOption(magpie, "bridge_mode", undefined)
            const toolBridge = getBoolOption(magpie, "tool_bridge", true)
            const autoTunnel = getBoolOption(magpie, "auto_tunnel", false)

            const reqMethod = String(init?.method || "GET").toUpperCase()
            const reqPathname = (() => {
              try {
                return new URL(url, `http://${DEFAULT_LOCAL_HOST}:${port}`).pathname
              } catch {
                return "/v1/chat/completions"
              }
            })()

            let activeDriver = null
            let activeStore = null
            if (localProxyEnabled) {
              const svc = await ensureLocalService(port, { autoStartTunnel: autoTunnel })
              if (svc?.reused) {
                const target = `http://${DEFAULT_LOCAL_HOST}:${port}${reqPathname}`
                const localApiKey = new StateStore().get().apiKey
                const headers = new Headers(init?.headers || {})
                if (localApiKey) headers.set("authorization", `Bearer ${localApiKey}`)
                if (!headers.has("content-type")) headers.set("content-type", "application/json")
                return globalThis.fetch(target, { ...init, headers, signal })
              }
              if (!svc?.driver) {
                return buildProtocolErrorResponse(
                  "chat",
                  Object.assign(new Error("Copilot MCP Bridge local service is not running"), {
                    httpStatus: 503,
                    code: "service_unavailable",
                  }),
                )
              }
              activeDriver = svc.driver
              activeStore = svc.store
            } else {
              await stopLocalService()
              if (reqMethod === "GET" && reqPathname.endsWith("/models")) {
                return new Response(JSON.stringify(buildModelsListResponse()), {
                  status: 200,
                  headers: { "Content-Type": "application/json; charset=utf-8" },
                })
              }
              const direct = getDirectDriver()
              activeStore = direct.store
              activeDriver = direct.driver
            }

            if (reqPathname.endsWith("/models") && reqMethod === "GET") {
              return new Response(JSON.stringify(buildModelsListResponse()), {
                status: 200,
                headers: { "Content-Type": "application/json; charset=utf-8" },
              })
            }

            let body = {}
            try {
              const rawBody =
                typeof init?.body === "string"
                  ? init.body
                  : init?.body instanceof Uint8Array
                    ? Buffer.from(init.body).toString("utf8")
                    : ""
              body = rawBody ? JSON.parse(rawBody) : {}
            } catch {
              return buildProtocolErrorResponse(
                "chat",
                Object.assign(new Error("Invalid JSON request body"), { httpStatus: 400, code: "invalid_request_error" }),
              )
            }

            const isMessages = reqPathname.endsWith("/messages")
            const isResponses = reqPathname.endsWith("/responses")
            const parsed = isMessages
              ? parseAnthropicRequest(body)
              : isResponses
                ? parseResponsesRequest(body)
                : parseChatRequest(body)

            const currentState = !localProxyEnabled && activeStore?.reload
              ? activeStore.reload()
              : activeStore?.get?.()
            if (currentState?.enabled === false) {
              return buildProtocolErrorResponse(
                isMessages ? "anthropic" : isResponses ? "responses" : "chat",
                Object.assign(new Error("Copilot MCP Bridge is paused. Enable it in the sidebar console."), {
                  httpStatus: 503,
                  code: "service_paused",
                }),
              )
            }

            const effectiveBridgeMode = String(bridgeModeOption || currentState?.bridgeMode || "dom")
            return executeProtocolRequest(parsed, activeDriver, {
              mode: localProxyEnabled ? effectiveBridgeMode : "dom",
              toolBridge,
              timeoutMs: currentState?.timeoutMs,
              signal,
              onComplete({ model, usage }) {
                if (usage && typeof magpie?.usage === "function") {
                  try {
                    magpie.usage(PROVIDER_ID, {
                      model,
                      inputTokens: usage.inputTokens,
                      outputTokens: usage.outputTokens,
                    })
                  } catch {}
                }
              },
            })
          },
        }
      },
    },

    async config(config) {
      config.provider ??= {}
      const existing = config.provider[PROVIDER_ID] ?? {}
      const defaultMap = Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, toConfigModel(m)]))
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM_CHAT,
        api: VIRTUAL_BASE_URL,
        ...existing,
        models: { ...defaultMap, ...(existing.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(providerOrGetAuth) {
        const provider = typeof providerOrGetAuth === "object" && providerOrGetAuth !== null ? providerOrGetAuth : {}
        const base = Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, toConfigModel(m)]))
        return { ...base, ...(provider.models ?? {}) }
      },
    },
  }
}
