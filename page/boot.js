(async () => {
  const DEFAULT_PORT = 14332
  const bar = document.getElementById("bar")
  const msg = document.getElementById("msg")
  const hint = document.getElementById("hint")
  const actions = document.getElementById("actions")
  const retryBtn = document.getElementById("retryBtn")
  const directBtn = document.getElementById("directBtn")

  const setBar = (pct, bad) => {
    if (bar) bar.style.width = `${pct}%`
    if (bar?.parentElement) bar.parentElement.classList.toggle("bad", !!bad)
  }
  const say = (text, bad) => {
    if (!msg) return
    msg.textContent = text
    msg.classList.toggle("bad", !!bad)
  }
  const withTimeout = (promise, ms) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))])

  let lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en"
  let theme = ""
  let port = DEFAULT_PORT
  let service = ""

  setBar(20)
  try {
    const info = await withTimeout(window.magpie?.ready, 1500)
    if (info) {
      if (typeof info.lang === "string" && info.lang) {
        lang = info.lang.toLowerCase().startsWith("zh") ? "zh" : "en"
      }
      if (typeof info.dark === "boolean") {
        theme = info.dark ? "dark" : "light"
        document.documentElement.setAttribute("data-theme", theme)
      }
    }
  } catch {}

  try {
    const opts = await withTimeout(window.magpie?.options?.get?.(), 1000)
    const n = Number(opts?.port)
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n
  } catch {}

  try {
    const s = window.magpie?.service
    if (typeof s === "string" && /^(https?:\/\/|\/)/.test(s)) {
      service = new URL(s, location.href).href
    }
  } catch {}

  const serviceBase = service ? (service.endsWith("/") ? service : `${service}/`) : ""
  let target = serviceBase || `http://127.0.0.1:${port}/`
  try {
    const u = new URL(target, location.href)
    u.searchParams.set("lang", lang)
    if (theme) u.searchParams.set("theme", theme)
    target = u.href
  } catch {}

  if (directBtn) {
    directBtn.href = target
    directBtn.textContent = lang === "zh" ? "直接打开" : "Open Directly"
  }
  if (retryBtn) {
    retryBtn.textContent = lang === "zh" ? "重试连接" : "Retry"
  }

  function resolveProbeUrls(file) {
    const urls = []
    const push = (u) => {
      if (u && !urls.includes(u)) urls.push(u)
    }
    try {
      const m = String(location.pathname || "").match(/^(\/_magpie\/plugin\/[^/]+\/)/)
      if (m) push(new URL(`${m[1]}_magpie/service/${file}`, location.origin).href)
    } catch {}
    try {
      if (serviceBase) push(new URL(file, serviceBase).href)
    } catch {}
    try {
      push(new URL(`_magpie/service/${file}`, location.href).href)
    } catch {}
    return urls
  }

  const probeFetch = async (base, timeoutMs) => {
    const ctl = typeof AbortController === "function" ? new AbortController() : null
    const timer = setTimeout(() => { try { ctl?.abort() } catch {} }, timeoutMs)
    try {
      const res = await fetch(`${base}?t=${Date.now()}`, { cache: "no-store", credentials: "same-origin", signal: ctl?.signal })
      clearTimeout(timer)
      return res.ok
    } catch {
      clearTimeout(timer)
      return false
    }
  }

  const probeOnce = async () => {
    const urls = resolveProbeUrls("health")
    for (const u of urls) {
      if (await probeFetch(u, 2200)) return true
    }
    return false
  }

  const enterConsole = () => {
    setBar(100, false)
    say(lang === "zh" ? "控制台已就绪，正在进入…" : "Console ready, opening…", false)
    setTimeout(() => { try { location.replace(target) } catch {} }, 60)
  }

  const startConnectLoop = async () => {
    if (hint) hint.hidden = true
    if (actions) actions.hidden = true
    for (let i = 1; i <= 12; i++) {
      setBar(Math.min(88, 24 + i * 5), false)
      say(lang === "zh" ? `正在连接本地控制台 (${i}/12)…` : `Connecting to local console (${i}/12)…`, false)
      if (await probeOnce()) {
        enterConsole()
        return
      }
      await new Promise((r) => setTimeout(r, 600))
    }
    setBar(100, true)
    say(lang === "zh" ? `本地控制台暂未响应 (127.0.0.1:${port})` : `Local console unavailable (127.0.0.1:${port})`, true)
    if (hint) {
      hint.textContent = lang === "zh"
        ? `请确认 local_proxy 已开启且端口 ${port} 未被占用，然后点击重试。`
        : `Ensure local_proxy is enabled and port ${port} is free, then click Retry.`
      hint.hidden = false
    }
    if (actions) actions.hidden = false
  }

  retryBtn?.addEventListener("click", () => startConnectLoop())
  await startConnectLoop()
})()
