import { spawn } from "node:child_process"
import fs from "node:fs"
import {
  COPILOT_ALT_HOSTS,
  COPILOT_CHAT_URL,
  DEFAULT_CDP_PORT,
  DEFAULT_TIMEOUT_MS,
  resolveModelMeta,
} from "./constants.mjs"

const BROWSER_CANDIDATES = {
  darwin: [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  win32: [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ],
  linux: [
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ],
}

export function findChromeBinary() {
  const explicit = String(process.env.COPILOT_CHROME_BIN || process.env.CHROME_BIN || "").trim()
  if (explicit && fs.existsSync(explicit)) return explicit
  for (const p of BROWSER_CANDIDATES[process.platform] || []) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function sleep(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Request aborted"))
      return
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new Error("Request aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
  }

  async connect(timeoutMs = 10_000) {
    if (typeof WebSocket !== "function") {
      throw new Error("Global WebSocket is unavailable in this runtime (requires Node >= 22 or Bun)")
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {}
        reject(new Error("Timed out connecting to Chrome CDP WebSocket"))
      }, timeoutMs)

      ws.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer)
        reject(new Error(ev?.message || "Chrome CDP WebSocket error"))
      })
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data))
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id)
            this.pending.delete(msg.id)
            if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
            else res(msg.result)
          }
        } catch {}
      })
      ws.addEventListener("close", () => {
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error("CDP WebSocket closed"))
        }
        this.pending.clear()
      })
    })
    return this
  }

  send(method, params = {}, timeoutMs = 15_000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP session not open"))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP call timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression, { awaitPromise = true, timeoutMs = 15_000 } = {}) {
    const res = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise,
      },
      timeoutMs,
    )
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation error"
      throw new Error(desc)
    }
    return res?.result?.value
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {}
      this.ws = null
    }
  }
}

function makeBridgeError(message, httpStatus = 502, code = "upstream_error") {
  const err = new Error(message)
  err.httpStatus = httpStatus
  err.code = code
  return err
}

export function buildMcpTriggerPrompt({ fileId, taskId, totalLines, charCount }) {
  return [
    `[Task ${taskId}]`,
    `Please use the connected MCP server "copilot-mcp-bridge" tool \`read_inbox\` with \`file_id="${fileId}"\` to read the complete prompt (${totalLines} lines, ${charCount} chars).`,
    `If \`HAS_MORE\` is true, call \`read_inbox\` again with \`start_line=NEXT_START_LINE\` until all lines are read.`,
    `Then follow the instructions inside completely and deliver your final response by calling \`write_outbox\` with \`task_id="${taskId}"\` and \`content\` set to your full answer.`,
    `Do not summarize or omit anything when calling \`write_outbox\`.`,
  ].join("\n")
}

// Shadow-DOM-aware helper injected into Copilot page evaluations
const DEEP_DOM_HELPER = `
  function queryAllDeep(selector, root = document) {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      try {
        for (const el of node.querySelectorAll(selector)) {
          if (!seen.has(el)) { seen.add(el); out.push(el); }
        }
      } catch {}
      try {
        for (const el of node.querySelectorAll('*')) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      } catch {}
    };
    visit(root);
    return out;
  }
  function isVisible(el) {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
`

const PAGE_INSPECT_SCRIPT = `(() => {
  ${DEEP_DOM_HELPER}
  const url = location.href || "";
  const isLogin = url.includes("login.microsoftonline.com") || url.includes("login.live.com");
  const isCopilot = url.includes("copilot.cloud.microsoft") || url.includes("m365.cloud.microsoft");
  const inputSelectors = [
    '#m365-chat-editor-target-element',
    '[role="textbox"][contenteditable="true"]',
    'textarea[data-testid*="chat"]',
    'textarea[placeholder]',
    'textarea',
    '[contenteditable="true"]'
  ];
  let matchedInputSelector = "";
  for (const sel of inputSelectors) {
    const found = queryAllDeep(sel).find(isVisible);
    if (found) { matchedInputSelector = sel; break; }
  }
  const modeBtn = document.getElementById('gptModeSwitcher') || queryAllDeep('#gptModeSwitcher')[0] || null;
  const responseSelectors = [
    '[data-testid*="copilot-message"]',
    '[data-testid*="assistant-message"]',
    '.fai-CopilotMessage',
    '[data-author="bot"]',
    '[data-testid="markdown-reply"]',
    'article'
  ];
  let responseCount = 0;
  let matchedResponseSelector = "";
  for (const sel of responseSelectors) {
    const list = queryAllDeep(sel).filter(isVisible);
    if (list.length > responseCount) {
      responseCount = list.length;
      matchedResponseSelector = sel;
    }
  }
  return {
    url,
    title: document.title || "",
    isCopilot,
    isLogin,
    hasInput: Boolean(matchedInputSelector),
    matchedInputSelector,
    matchedResponseSelector,
    responseCount,
    currentModelText: modeBtn ? String(modeBtn.innerText || modeBtn.textContent || "").trim() : "",
  };
})()`

function buildModelSwitchScript(selectorMode) {
  return `(async () => {
    ${DEEP_DOM_HELPER}
    const mode = ${JSON.stringify(selectorMode || "auto")};
    if (!mode || mode === "auto") return { switched: false, reason: "auto" };
    const btn = document.getElementById('gptModeSwitcher') || queryAllDeep('#gptModeSwitcher')[0];
    if (!btn) return { switched: false, reason: "no_switcher" };

    const QUICK_MARKS = ['快速', 'quick', 'fast', 'rapid', '即时'];
    const DEEP_MARKS = ['深度思考', '深入思考', 'think deeper', 'deep thinking', 'deeper', 'reasoning'];
    const hasAny = (txt, list) => list.some((m) => txt.includes(m));

    const matchTarget = (txt) => {
      const lower = txt.toLowerCase();
      if (mode === "gpt-quick") return hasAny(lower, QUICK_MARKS);
      if (mode === "gpt-deep") return !hasAny(lower, QUICK_MARKS) && hasAny(lower, DEEP_MARKS);
      if (mode === "claude-sonnet") return lower.includes("claude") && lower.includes("sonnet");
      if (mode === "claude-opus") return lower.includes("claude") && lower.includes("opus");
      return false;
    };

    const current = String(btn.innerText || btn.textContent || "").trim();
    if (matchTarget(current)) return { switched: false, already: current };

    btn.click();
    await new Promise((r) => setTimeout(r, 400));

    const ITEM_SEL = '[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"],[role="menuitem"]';
    const tryClickMatch = () => {
      const items = queryAllDeep(ITEM_SEL).filter(isVisible);
      for (const item of items) {
        const txt = String(item.innerText || item.textContent || "").trim();
        if (matchTarget(txt)) {
          item.click();
          return txt;
        }
      }
      return null;
    };

    let picked = tryClickMatch();
    if (!picked) {
      // Try expanding a submenu item (e.g. GPT / OpenAI / Claude)
      const items = queryAllDeep(ITEM_SEL).filter(isVisible);
      const subTrigger = items.find((el) => {
        const t = String(el.innerText || el.textContent || "").toLowerCase();
        if (mode.startsWith("claude")) return t.includes("claude") || t.includes("anthropic");
        return t.includes("gpt") || t.includes("openai") || t.includes("sol");
      });
      if (subTrigger) {
        subTrigger.click();
        await new Promise((r) => setTimeout(r, 450));
        picked = tryClickMatch();
      }
    }

    if (!picked) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { switched: false, reason: "option_not_found", current };
    }
    await new Promise((r) => setTimeout(r, 300));
    return { switched: true, picked };
  })()`
}

function buildSendPromptScript(promptText) {
  return `(async () => {
    ${DEEP_DOM_HELPER}
    const text = ${JSON.stringify(promptText)};
    const inputSelectors = [
      '#m365-chat-editor-target-element',
      '[role="textbox"][contenteditable="true"]',
      'textarea[data-testid*="chat"]',
      'textarea[placeholder]',
      'textarea',
      '[contenteditable="true"]'
    ];
    let el = null;
    for (const sel of inputSelectors) {
      el = queryAllDeep(sel).find(isVisible);
      if (el) break;
    }
    if (!el) return { ok: false, error: "Copilot chat input box not found on page" };

    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      try {
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, text);
      } catch {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
      }
    }

    await new Promise((r) => setTimeout(r, 250));
    const sendSelectors = [
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="提交"]',
      'button[data-testid*="send" i]',
      'button[type="submit"]'
    ];
    for (const sel of sendSelectors) {
      const btn = queryAllDeep(sel).find((b) => isVisible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true");
      if (btn) {
        btn.click();
        return { ok: true, method: "button" };
      }
    }

    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    return { ok: true, method: "enter" };
  })()`
}

const READ_LATEST_RESPONSE_SCRIPT = `(() => {
  ${DEEP_DOM_HELPER}
  const stopSelectors = [
    'button[aria-label*="Stop" i]',
    'button[aria-label*="停止"]',
    'button[data-testid*="stop" i]'
  ];
  const isGenerating = stopSelectors.some((sel) => queryAllDeep(sel).some(isVisible));

  const responseSelectors = [
    '[data-testid*="copilot-message"]',
    '[data-testid*="assistant-message"]',
    '.fai-CopilotMessage',
    '[data-author="bot"]',
    '[data-testid="markdown-reply"]',
    'article'
  ];
  let best = [];
  for (const sel of responseSelectors) {
    const list = queryAllDeep(sel).filter(isVisible);
    if (list.length > best.length) best = list;
  }
  const texts = best.map((el) => String(el.innerText || el.textContent || "").trim()).filter(Boolean);
  return {
    count: texts.length,
    latest: texts.length ? texts[texts.length - 1] : "",
    isGenerating,
  };
})()`

function buildAutoApproveScript(taskId) {
  return `(() => {
    ${DEEP_DOM_HELPER}
    const taskId = ${JSON.stringify(taskId || "")};
    const bodyText = String(document.body?.innerText || "");
    if (taskId && !bodyText.includes(taskId) && !bodyText.includes("read_inbox") && !bodyText.includes("write_outbox")) {
      return { clicked: false };
    }
    const buttons = queryAllDeep('button').filter(isVisible);
    const target = buttons.find((b) => {
      const t = String(b.innerText || b.textContent || "").trim().toLowerCase();
      return t === "allow once" || t === "允许一次" || t === "confirm" || t === "确认" || t === "allow";
    });
    if (target) {
      target.click();
      return { clicked: true, label: String(target.innerText || target.textContent || "").trim() };
    }
    return { clicked: false };
  })()`
}

export class CopilotBrowserDriver {
  constructor({ store, mcpServer = null, tunnel = null } = {}) {
    this.store = store
    this.mcpServer = mcpServer
    this.tunnel = tunnel
    this._queue = Promise.resolve()
    this._chromeChild = null
  }

  _cdpBase() {
    const raw = String(this.store?.get?.().cdpUrl || `http://127.0.0.1:${DEFAULT_CDP_PORT}`).trim()
    return raw.replace(/\/+$/, "")
  }

  async listTargets() {
    const res = await fetch(`${this._cdpBase()}/json/list`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`)
    const data = await res.json()
    return Array.isArray(data) ? data : []
  }

  async getStatus() {
    const bin = findChromeBinary()
    try {
      const targets = await this.listTargets()
      const pages = targets.filter((t) => t.type === "page")
      const copilotTab = pages.find((t) =>
        COPILOT_ALT_HOSTS.some((h) => String(t.url || "").includes(h)),
      )
      let pageInfo = null
      if (copilotTab?.webSocketDebuggerUrl) {
        const cdp = await new CdpSession(copilotTab.webSocketDebuggerUrl).connect(5000)
        try {
          pageInfo = await cdp.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 5000 })
        } finally {
          cdp.close()
        }
      }
      return {
        cdpConnected: true,
        chromeInstalled: Boolean(bin),
        cdpUrl: this._cdpBase(),
        tabCount: pages.length,
        hasCopilotTab: Boolean(copilotTab),
        copilotUrl: copilotTab?.url || "",
        page: pageInfo,
      }
    } catch (err) {
      return {
        cdpConnected: false,
        chromeInstalled: Boolean(bin),
        cdpUrl: this._cdpBase(),
        tabCount: 0,
        hasCopilotTab: false,
        copilotUrl: "",
        page: null,
        error: err?.message || String(err),
      }
    }
  }

  async inspectDom() {
    const status = await this.getStatus()
    if (!status.cdpConnected) {
      return { ok: false, error: status.error || "Chrome CDP not connected" }
    }
    if (!status.hasCopilotTab) {
      return { ok: false, error: "No Copilot tab open (https://copilot.cloud.microsoft/chat/)" }
    }
    return { ok: true, page: status.page }
  }

  async launchBrowser() {
    const status = await this.getStatus()
    const targetUrl = this.store?.get?.().copilotUrl || COPILOT_CHAT_URL
    if (status.cdpConnected) {
      if (!status.hasCopilotTab) {
        try {
          await fetch(`${this._cdpBase()}/json/new?${encodeURIComponent(targetUrl)}`, {
            method: "PUT",
            signal: AbortSignal.timeout(4000),
          })
        } catch {}
      }
      return this.getStatus()
    }

    const bin = findChromeBinary()
    if (!bin) {
      throw makeBridgeError("未找到 Chrome 或 Edge 浏览器，请先安装或设置 COPILOT_CHROME_BIN。", 503, "chrome_not_found")
    }
    const cdpPort = (() => {
      try {
        return Number(new URL(this._cdpBase()).port) || DEFAULT_CDP_PORT
      } catch {
        return DEFAULT_CDP_PORT
      }
    })()

    fs.mkdirSync(this.store.chromeProfileDir, { recursive: true })
    const args = [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${this.store.chromeProfileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      targetUrl,
    ]
    const child = spawn(bin, args, { detached: true, stdio: "ignore" })
    child.unref()
    this._chromeChild = child

    for (let i = 0; i < 15; i++) {
      await sleep(500)
      const next = await this.getStatus()
      if (next.cdpConnected) return next
    }
    return this.getStatus()
  }

  async _findCopilotTab() {
    const targets = await this.listTargets()
    const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl)
    const tab = pages.find((t) => COPILOT_ALT_HOSTS.some((h) => String(t.url || "").includes(h)))
    if (!tab) {
      throw makeBridgeError(
        `未找到已打开的 Microsoft 365 Copilot 标签页（${COPILOT_CHAT_URL}）。请在控制台点击「打开 Copilot」并登录。`,
        503,
        "copilot_tab_missing",
      )
    }
    return tab
  }

  ask(fullPrompt, opts = {}) {
    const run = this._queue.then(() => this._askInternal(fullPrompt, opts))
    this._queue = run.catch(() => {})
    return run
  }

  async _askInternal(fullPrompt, { model = "copilot-web-auto", mode = "dom", timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, onDelta = null } = {}) {
    const effectiveMode =
      mode === "auto"
        ? this.tunnel?.getStatus?.().running && this.mcpServer?.listening && fullPrompt.length > 6000
          ? "mcp"
          : "dom"
        : mode

    const tab = await this._findCopilotTab()
    const cdp = await new CdpSession(tab.webSocketDebuggerUrl).connect(10_000)
    try {
      // Never call Page.bringToFront (steals user focus); enable focus emulation instead.
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {})

      const info = await cdp.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 8000 })
      if (info?.isLogin) {
        throw makeBridgeError("Copilot 标签页处于登录界面，请先在浏览器窗口中完成 Microsoft 账号登录。", 401, "authentication_error")
      }
      if (!info?.hasInput) {
        throw makeBridgeError("未在 Copilot 页面检测到聊天输入框，请确认页面已加载完成。", 503, "copilot_input_missing")
      }

      // Optional model switch via #gptModeSwitcher
      const meta = resolveModelMeta(model)
      if (meta?.selectorMode && meta.selectorMode !== "auto") {
        await cdp.evaluate(buildModelSwitchScript(meta.selectorMode), { timeoutMs: 8000 }).catch(() => {})
      }

      if (effectiveMode === "mcp" && this.mcpServer?.listening) {
        const task = this.mcpServer.createTask(fullPrompt)
        const trigger = buildMcpTriggerPrompt(task)
        try {
          const sent = await cdp.evaluate(buildSendPromptScript(trigger), { timeoutMs: 10_000 })
          if (!sent?.ok) throw makeBridgeError(sent?.error || "Failed to send MCP trigger prompt", 502)

          const autoApprove = Boolean(this.store?.get?.().autoApproveTools)
          const deadline = Date.now() + timeoutMs
          const outboxPromise = task.promise
          let resolvedText = null
          const watcher = (async () => {
            while (Date.now() < deadline) {
              if (signal?.aborted) throw new Error("Request aborted")
              if (autoApprove) {
                await cdp.evaluate(buildAutoApproveScript(task.taskId), { timeoutMs: 3000 }).catch(() => {})
              }
              await sleep(1000, signal)
            }
            throw makeBridgeError("Timed out waiting for Copilot MCP write_outbox", 504, "timeout")
          })()

          resolvedText = await Promise.race([outboxPromise, watcher])
          return { text: String(resolvedText || ""), mode: "mcp" }
        } finally {
          task.cleanup()
        }
      }

      // Direct DOM mode
      const before = await cdp.evaluate(READ_LATEST_RESPONSE_SCRIPT, { timeoutMs: 5000 })
      const beforeCount = Number(before?.count || 0)
      const beforeLatest = String(before?.latest || "")

      const sent = await cdp.evaluate(buildSendPromptScript(fullPrompt), { timeoutMs: 10_000 })
      if (!sent?.ok) {
        throw makeBridgeError(sent?.error || "Failed to send prompt to Copilot page", 502)
      }

      const deadline = Date.now() + timeoutMs
      let lastText = ""
      let stableTicks = 0
      let sawNewResponse = false

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("Request aborted")
        await sleep(600, signal)
        const snap = await cdp.evaluate(READ_LATEST_RESPONSE_SCRIPT, { timeoutMs: 5000 })
        const count = Number(snap?.count || 0)
        const latest = String(snap?.latest || "")
        const generating = Boolean(snap?.isGenerating)

        if (count > beforeCount || (latest && latest !== beforeLatest)) {
          sawNewResponse = true
        }

        if (sawNewResponse && latest) {
          if (latest.startsWith(lastText) && latest.length > lastText.length) {
            onDelta?.(latest.slice(lastText.length))
            lastText = latest
            stableTicks = 0
          } else if (latest !== lastText) {
            lastText = latest
            stableTicks = 0
          } else if (!generating) {
            stableTicks += 1
            if (stableTicks >= 3) {
              return { text: lastText, mode: "dom" }
            }
          }
        }
      }

      if (lastText) return { text: lastText, mode: "dom" }
      throw makeBridgeError("等待 Copilot 网页回复超时。", 504, "timeout")
    } finally {
      cdp.close()
    }
  }
}
