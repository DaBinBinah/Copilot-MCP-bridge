import crypto from "node:crypto"
import {
  DEFAULT_MODELS,
  DEFAULT_TIMEOUT_MS,
  SSE_HEARTBEAT_MS,
  stripProviderPrefix,
} from "./constants.mjs"
import {
  ToolCallStreamSplitter,
  buildToolBridgeInstruction,
  extractToolCallsFromText,
  normalizeTools,
} from "./tool-bridge.mjs"

function estimateTokens(text = "") {
  const s = String(text || "")
  if (!s) return 0
  return Math.max(1, Math.ceil(s.length / 3.5))
}

function flattenContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      parts.push(part)
    } else if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
      parts.push(String(part.text || ""))
    } else if (part.type === "tool_use") {
      const id = part.id || "call_1"
      const name = part.name || "tool"
      const args = JSON.stringify(part.input ?? {})
      parts.push(`<client_tool_call id="${id}" name="${name}">${args}</client_tool_call>`)
    } else if (part.type === "tool_result") {
      const id = part.tool_use_id || "call_1"
      const body = typeof part.content === "string" ? part.content : flattenContent(part.content)
      parts.push(`<client_tool_result id="${id}">${body}</client_tool_result>`)
    } else if (part.type === "image_url" || part.type === "image" || part.type === "input_image") {
      parts.push("[Image attachment omitted in text bridge]")
    }
  }
  return parts.join("\n")
}

export function parseChatRequest(body = {}) {
  const model = stripProviderPrefix(body.model || DEFAULT_MODELS[0].id)
  const stream = Boolean(body.stream)
  const tools = normalizeTools(body.tools)
  const messages = Array.isArray(body.messages) ? body.messages : []
  const systemParts = []
  const turns = []

  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role || "user").toLowerCase()
    if (role === "system" || role === "developer") {
      const txt = flattenContent(m.content).trim()
      if (txt) systemParts.push(txt)
    } else if (role === "tool") {
      const id = m.tool_call_id || "call_1"
      const txt = flattenContent(m.content)
      turns.push({ role: "tool", text: `<client_tool_result id="${id}">${txt}</client_tool_result>` })
    } else if (role === "assistant") {
      const chunks = []
      const txt = flattenContent(m.content).trim()
      if (txt) chunks.push(txt)
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const fn = tc?.function || {}
          chunks.push(
            `<client_tool_call id="${tc.id || "call_1"}" name="${fn.name || "tool"}">${fn.arguments || "{}"}</client_tool_call>`,
          )
        }
      }
      if (chunks.length) turns.push({ role: "assistant", text: chunks.join("\n") })
    } else {
      turns.push({ role: "user", text: flattenContent(m.content) })
    }
  }

  return {
    protocol: "chat",
    model,
    stream,
    system: systemParts.join("\n\n"),
    turns,
    tools,
    toolChoice: body.tool_choice ?? null,
  }
}

export function parseResponsesRequest(body = {}) {
  const model = stripProviderPrefix(body.model || DEFAULT_MODELS[0].id)
  const stream = Boolean(body.stream)
  const tools = normalizeTools(body.tools)
  const systemParts = []
  if (body.instructions) systemParts.push(String(body.instructions))
  const turns = []

  if (typeof body.input === "string") {
    turns.push({ role: "user", text: body.input })
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue
      if (item.type === "function_call_output") {
        turns.push({
          role: "tool",
          text: `<client_tool_result id="${item.call_id || "call_1"}">${Array.isArray(item.output) ? flattenContent(item.output) : String(item.output ?? "")}</client_tool_result>`,
        })
      } else if (item.type === "function_call") {
        turns.push({
          role: "assistant",
          text: `<client_tool_call id="${item.call_id || "call_1"}" name="${item.namespace ? `${item.namespace}__` : ""}${item.name || "tool"}">${String(item.arguments || "{}")}</client_tool_call>`,
        })
      } else {
        const role = String(item.role || "user").toLowerCase()
        const txt = flattenContent(item.content)
        if (role === "system" || role === "developer") {
          if (txt.trim()) systemParts.push(txt.trim())
        } else {
          turns.push({ role, text: txt })
        }
      }
    }
  }

  return {
    protocol: "responses",
    model,
    stream,
    system: systemParts.join("\n\n"),
    turns,
    tools,
    toolChoice: body.tool_choice ?? null,
  }
}

export function parseAnthropicRequest(body = {}) {
  const model = stripProviderPrefix(body.model || DEFAULT_MODELS[0].id)
  const stream = Boolean(body.stream)
  const tools = normalizeTools(body.tools)
  const system = typeof body.system === "string" ? body.system : flattenContent(body.system)
  const turns = []
  const messages = Array.isArray(body.messages) ? body.messages : []

  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role || "user").toLowerCase()
    const txt = flattenContent(m.content)
    if (txt) turns.push({ role, text: txt })
  }

  return {
    protocol: "anthropic",
    model,
    stream,
    system,
    turns,
    tools,
    toolChoice: body.tool_choice ?? null,
  }
}

export function buildFullPrompt(parsed, { toolBridge = true, compact = false } = {}) {
  const sections = []
  if (parsed.system) {
    sections.push(`<system_instructions>\n${parsed.system}\n</system_instructions>`)
  }
  if (toolBridge && parsed.tools?.length) {
    const instr = buildToolBridgeInstruction(parsed.tools, parsed.toolChoice, { compact })
    if (instr) sections.push(instr)
  }

  if (parsed.turns.length === 1 && parsed.turns[0].role === "user" && sections.length === 0) {
    return parsed.turns[0].text
  }

  const convo = []
  for (const t of parsed.turns) {
    const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool" : "User"
    convo.push(`${label}:\n${t.text}`)
  }
  if (convo.length) {
    sections.push(convo.join("\n\n"))
  }
  return sections.join("\n\n")
}

export function buildModelsListResponse() {
  const created = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: DEFAULT_MODELS.map((m) => ({
      id: m.id,
      object: "model",
      created,
      owned_by: "copilot-mcp-bridge",
    })),
  }
}

export function buildProtocolErrorResponse(protocol, err) {
  const status = Number(err?.httpStatus) || 502
  const message = String(err?.message || err || "Upstream error")
  const code = String(err?.code || "upstream_error")
  if (protocol === "anthropic") {
    return new Response(
      JSON.stringify({
        type: "error",
        error: { type: code, message },
      }),
      { status, headers: { "Content-Type": "application/json; charset=utf-8" } },
    )
  }
  return new Response(
    JSON.stringify({
      error: { message, type: code, code },
    }),
    { status, headers: { "Content-Type": "application/json; charset=utf-8" } },
  )
}

function encodeSse(event, data) {
  const payload = typeof data === "string" ? data : JSON.stringify(data)
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`
}

function formatChatJson(model, rawText, inputTokens, { toolBridge = true } = {}) {
  const { text, toolCalls } = toolBridge ? extractToolCallsFromText(rawText) : { text: rawText, toolCalls: [] }
  const outputTokens = estimateTokens(rawText)
  const message = {
    role: "assistant",
    content: toolCalls.length && !text ? null : text,
    ...(toolCalls.length
      ? {
          tool_calls: toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
          })),
        }
      : {}),
  }
  return {
    id: `chatcmpl-${crypto.randomBytes(8).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: toolCalls.length ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  }
}

function formatResponsesJson(model, rawText, inputTokens, { toolBridge = true } = {}) {
  const { text, toolCalls } = toolBridge ? extractToolCallsFromText(rawText) : { text: rawText, toolCalls: [] }
  const outputTokens = estimateTokens(rawText)
  const output = []
  if (text) {
    output.push({
      id: `msg_${crypto.randomBytes(6).toString("hex")}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    })
  }
  for (const tc of toolCalls) {
    output.push({
      id: `fc_${crypto.randomBytes(6).toString("hex")}`,
      type: "function_call",
      status: "completed",
      call_id: tc.id,
      name: tc.name,
      arguments: tc.arguments,
    })
  }
  return {
    id: `resp_${crypto.randomBytes(8).toString("hex")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output,
    output_text: text,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  }
}

function formatAnthropicJson(model, rawText, inputTokens, { toolBridge = true } = {}) {
  const { text, toolCalls } = toolBridge ? extractToolCallsFromText(rawText) : { text: rawText, toolCalls: [] }
  const outputTokens = estimateTokens(rawText)
  const content = []
  if (text) content.push({ type: "text", text })
  for (const tc of toolCalls) {
    let inputObj = {}
    try {
      inputObj = JSON.parse(tc.arguments)
    } catch {}
    content.push({ type: "tool_use", id: tc.id, name: tc.name, input: inputObj })
  }
  if (!content.length) content.push({ type: "text", text: "" })
  return {
    id: `msg_${crypto.randomBytes(8).toString("hex")}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: toolCalls.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    },
  }
}

export async function executeProtocolRequest(
  parsed,
  driver,
  { mode = "dom", toolBridge = true, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, onComplete = null } = {},
) {
  const fullPrompt = buildFullPrompt(parsed, { toolBridge, compact: mode === "dom" })
  const inputTokens = estimateTokens(fullPrompt)

  if (!parsed.stream) {
    try {
      const result = await driver.ask(fullPrompt, {
        model: parsed.model,
        mode,
        timeoutMs,
        signal,
      })
      const rawText = String(result?.text ?? "")
      const outputTokens = estimateTokens(rawText)
      onComplete?.({
        model: parsed.model,
        mode: result?.mode || mode,
        usage: { inputTokens, outputTokens },
      })
      const payload =
        parsed.protocol === "anthropic"
          ? formatAnthropicJson(parsed.model, rawText, inputTokens, { toolBridge })
          : parsed.protocol === "responses"
            ? formatResponsesJson(parsed.model, rawText, inputTokens, { toolBridge })
            : formatChatJson(parsed.model, rawText, inputTokens, { toolBridge })
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      })
    } catch (err) {
      return buildProtocolErrorResponse(parsed.protocol, err)
    }
  }

  // Streaming SSE response
  const enc = new TextEncoder()
  const streamId = crypto.randomBytes(8).toString("hex")
  const created = Math.floor(Date.now() / 1000)

  const stream = new ReadableStream({
    async start(controller) {
      const write = (str) => {
        try {
          controller.enqueue(enc.encode(str))
        } catch {}
      }

      const splitter = toolBridge ? new ToolCallStreamSplitter() : null
      let toolIndex = 0
      let emittedText = ""
      let emittedToolCount = 0
      let anthropicBlockIndex = 0
      let anthropicTextOpen = false

      if (parsed.protocol === "anthropic") {
        write(
          encodeSse("message_start", {
            type: "message_start",
            message: {
              id: `msg_${streamId}`,
              type: "message",
              role: "assistant",
              model: parsed.model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: inputTokens, output_tokens: 0 },
            },
          }),
        )
      } else if (parsed.protocol === "responses") {
        write(
          encodeSse("response.created", {
            type: "response.created",
            response: { id: `resp_${streamId}`, object: "response", status: "in_progress", model: parsed.model, output: [] },
          }),
        )
      }

      const emitEvent = (ev) => {
        if (ev.type === "text" && ev.text) {
          emittedText += ev.text
          if (parsed.protocol === "anthropic") {
            if (!anthropicTextOpen) {
              write(
                encodeSse("content_block_start", {
                  type: "content_block_start",
                  index: anthropicBlockIndex,
                  content_block: { type: "text", text: "" },
                }),
              )
              anthropicTextOpen = true
            }
            write(
              encodeSse("content_block_delta", {
                type: "content_block_delta",
                index: anthropicBlockIndex,
                delta: { type: "text_delta", text: ev.text },
              }),
            )
          } else if (parsed.protocol === "responses") {
            write(
              encodeSse("response.output_text.delta", {
                type: "response.output_text.delta",
                delta: ev.text,
              }),
            )
          } else {
            write(
              encodeSse(null, {
                id: `chatcmpl-${streamId}`,
                object: "chat.completion.chunk",
                created,
                model: parsed.model,
                choices: [{ index: 0, delta: { content: ev.text }, finish_reason: null }],
              }),
            )
          }
        } else if (ev.type === "tool_call" && ev.toolCall) {
          const tc = ev.toolCall
          emittedToolCount += 1
          if (parsed.protocol === "anthropic") {
            if (anthropicTextOpen) {
              write(encodeSse("content_block_stop", { type: "content_block_stop", index: anthropicBlockIndex }))
              anthropicBlockIndex += 1
              anthropicTextOpen = false
            }
            write(
              encodeSse("content_block_start", {
                type: "content_block_start",
                index: anthropicBlockIndex,
                content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} },
              }),
            )
            write(
              encodeSse("content_block_delta", {
                type: "content_block_delta",
                index: anthropicBlockIndex,
                delta: { type: "input_json_delta", partial_json: tc.arguments },
              }),
            )
            write(encodeSse("content_block_stop", { type: "content_block_stop", index: anthropicBlockIndex }))
            anthropicBlockIndex += 1
          } else if (parsed.protocol === "responses") {
            write(
              encodeSse("response.output_item.done", {
                type: "response.output_item.done",
                item: {
                  id: `fc_${crypto.randomBytes(4).toString("hex")}`,
                  type: "function_call",
                  status: "completed",
                  call_id: tc.id,
                  name: tc.name,
                  arguments: tc.arguments,
                },
              }),
            )
          } else {
            write(
              encodeSse(null, {
                id: `chatcmpl-${streamId}`,
                object: "chat.completion.chunk",
                created,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: toolIndex++,
                          id: tc.id,
                          type: "function",
                          function: { name: tc.name, arguments: tc.arguments },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            )
          }
        }
      }

      const heartbeat = setInterval(() => write(": keep-alive\n\n"), SSE_HEARTBEAT_MS)
      try {
        let streamedAny = false
        const result = await driver.ask(fullPrompt, {
          model: parsed.model,
          mode,
          timeoutMs,
          signal,
          onDelta(delta) {
            if (!delta) return
            streamedAny = true
            if (splitter) {
              for (const ev of splitter.push(delta)) emitEvent(ev)
            } else {
              emitEvent({ type: "text", text: delta })
            }
          },
        })

        const finalRaw = String(result?.text ?? "")
        if (!streamedAny && finalRaw) {
          if (splitter) {
            for (const ev of splitter.push(finalRaw)) emitEvent(ev)
          } else {
            emitEvent({ type: "text", text: finalRaw })
          }
        }
        if (splitter) {
          for (const ev of splitter.flush()) emitEvent(ev)
        }

        const outputTokens = estimateTokens(finalRaw || emittedText)
        onComplete?.({
          model: parsed.model,
          mode: result?.mode || mode,
          usage: { inputTokens, outputTokens },
        })

        if (parsed.protocol === "anthropic") {
          if (anthropicTextOpen) {
            write(encodeSse("content_block_stop", { type: "content_block_stop", index: anthropicBlockIndex }))
          }
          write(
            encodeSse("message_delta", {
              type: "message_delta",
              delta: { stop_reason: emittedToolCount ? "tool_use" : "end_turn", stop_sequence: null },
              usage: { output_tokens: outputTokens },
            }),
          )
          write(encodeSse("message_stop", { type: "message_stop" }))
        } else if (parsed.protocol === "responses") {
          const finalPayload = formatResponsesJson(parsed.model, finalRaw || emittedText, inputTokens, { toolBridge })
          write(encodeSse("response.completed", { type: "response.completed", response: finalPayload }))
        } else {
          write(
            encodeSse(null, {
              id: `chatcmpl-${streamId}`,
              object: "chat.completion.chunk",
              created,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: emittedToolCount ? "tool_calls" : "stop" }],
              usage: {
                prompt_tokens: inputTokens,
                completion_tokens: outputTokens,
                total_tokens: inputTokens + outputTokens,
              },
            }),
          )
          write("data: [DONE]\n\n")
        }
      } catch (err) {
        const msg = String(err?.message || err || "Upstream stream error")
        if (parsed.protocol === "anthropic") {
          write(encodeSse("error", { type: "error", error: { type: "upstream_error", message: msg } }))
        } else {
          write(encodeSse(null, { error: { message: msg, type: "upstream_error" } }))
          write("data: [DONE]\n\n")
        }
      } finally {
        clearInterval(heartbeat)
        try {
          controller.close()
        } catch {}
      }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
}
