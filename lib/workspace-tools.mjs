import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn } from "node:child_process"
import { PACKAGE_VERSION } from "./constants.mjs"

const MAX_READ_BYTES = 512 * 1024
const MAX_SEARCH_RESULTS = 100
const MAX_LIST_ENTRIES = 500
const MAX_EXEC_OUTPUT = 256 * 1024
const DEFAULT_IGNORE_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__"])

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex")
}

function isWithinRoot(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

export function resolveWorkspacePath(workspaceDir, relPath = ".") {
  if (!workspaceDir) throw new Error("Workspace directory is not configured")
  const rootReal = fs.realpathSync(path.resolve(workspaceDir))
  const raw = String(relPath ?? ".").trim() || "."
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootReal, raw)

  if (!isWithinRoot(rootReal, target)) {
    throw new Error(`Path escapes workspace root: ${raw}`)
  }

  // Walk up to nearest existing ancestor to verify symlink containment
  let probe = target
  const tail = []
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    tail.unshift(path.basename(probe))
    probe = parent
  }
  const realAncestor = fs.realpathSync(probe)
  const resolved = tail.length ? path.join(realAncestor, ...tail) : realAncestor
  if (!isWithinRoot(rootReal, resolved)) {
    throw new Error(`Symlink escapes workspace root: ${raw}`)
  }
  return { rootReal, absPath: resolved, relPath: path.relative(rootReal, resolved) || "." }
}

function loadProjectInstructions(rootReal) {
  const found = []
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const p = path.join(rootReal, name)
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        const text = fs.readFileSync(p, "utf8").slice(0, 8000)
        found.push({ file: name, content: text })
      }
    } catch {}
  }
  return found
}

function runGit(rootReal, args, timeoutMs = 10_000) {
  try {
    const out = execFileSync("git", args, {
      cwd: rootReal,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { ok: true, output: out }
  } catch (err) {
    return {
      ok: false,
      output: String(err?.stderr || err?.stdout || err?.message || "git command failed").trim(),
    }
  }
}

export const WORKSPACE_TOOL_DEFINITIONS = [
  {
    name: "server_info",
    description: "Inspect workspace root, permission mode, project instructions (AGENTS.md/CLAUDE.md), and runtime metadata.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "check_exec_environment",
    description: "Check runtime platform, permission mode, and git/ripgrep availability.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "read_file",
    description: "Read a bounded UTF-8 slice of a file inside the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path." },
        start_line: { type: "integer", minimum: 1, description: "1-based start line (default 1)." },
        end_line: { type: "integer", minimum: 1, description: "1-based inclusive end line." },
        line_numbers: { type: "boolean", description: "Prefix each line with its 1-based line number." },
      },
      required: ["path"],
    },
  },
  {
    name: "list_dir",
    description: "List entries in a directory inside the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative directory path (default '.')." },
        depth: { type: "integer", minimum: 1, maximum: 4, description: "Max recursion depth (default 1)." },
        include_hidden: { type: "boolean", description: "Include dotfiles (default false)." },
      },
    },
  },
  {
    name: "list_files",
    description: "List files inside the workspace with optional substring/extension filter.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Starting directory (default '.')." },
        query: { type: "string", description: "Optional case-insensitive path substring filter." },
        max_results: { type: "integer", minimum: 1, maximum: 500, description: "Max files to return (default 200)." },
        include_hidden: { type: "boolean", description: "Include hidden files/dirs (default false)." },
      },
    },
  },
  {
    name: "search_text",
    description: "Search for literal text or regex across workspace files.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Search string or regular expression." },
        path: { type: "string", description: "Subdirectory or file to search (default '.')." },
        regex: { type: "boolean", description: "Treat pattern as regular expression (default false)." },
        case_sensitive: { type: "boolean", description: "Case-sensitive search (default false)." },
        max_results: { type: "integer", minimum: 1, maximum: 200, description: "Max matches (default 50)." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "apply_changes",
    description: "Apply line-addressed file create/write/edit/delete/move operations inside the workspace (requires Trusted mode).",
    inputSchema: {
      type: "object",
      properties: {
        operations: {
          type: "array",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["create", "write", "edit", "delete", "move", "copy"] },
              path: { type: "string" },
              to: { type: "string" },
              content: { type: "string" },
              start_line: { type: "integer", minimum: 1 },
              end_line: { type: "integer", minimum: 1 },
              expected_sha256: { type: "string" },
            },
            required: ["op", "path"],
          },
        },
      },
      required: ["operations"],
    },
  },
  {
    name: "apply_patch",
    description: "Apply a structured search-and-replace patch to a workspace file (requires Trusted mode).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path." },
        old_text: { type: "string", description: "Exact existing text to replace." },
        new_text: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace all occurrences (default false)." },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "git_status",
    description: "Return git working tree status for the workspace.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "git_diff",
    description: "Return bounded unified git diff for the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        staged: { type: "boolean", description: "Show staged diff (--cached)." },
        path: { type: "string", description: "Optional pathspec." },
      },
    },
  },
  {
    name: "git_log",
    description: "Return recent git commits.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Number of commits (default 15)." },
        path: { type: "string", description: "Optional pathspec." },
      },
    },
  },
  {
    name: "git_show",
    description: "Show metadata and bounded diff for a git revision.",
    inputSchema: {
      type: "object",
      properties: {
        rev: { type: "string", description: "Commit SHA or ref (default HEAD)." },
      },
    },
  },
  {
    name: "git_blame",
    description: "Show git blame for a workspace file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path." },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["path"],
    },
  },
  {
    name: "exec_command",
    description: "Run a bounded shell command inside the workspace (requires Trusted mode).",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command string to run via system shell." },
        cwd: { type: "string", description: "Workspace-relative working directory (default '.')." },
        timeout_ms: { type: "integer", minimum: 500, maximum: 60000, description: "Timeout in ms (default 10000)." },
      },
      required: ["command"],
    },
  },
  {
    name: "read_output",
    description: "Read retained output from a previous exec_command run by command_id.",
    inputSchema: {
      type: "object",
      properties: {
        command_id: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 65536 },
      },
      required: ["command_id"],
    },
  },
  {
    name: "kill_command",
    description: "Terminate a running command started via exec_command.",
    inputSchema: {
      type: "object",
      properties: {
        command_id: { type: "string" },
      },
      required: ["command_id"],
    },
  },
]

export class WorkspaceToolRuntime {
  constructor({ store } = {}) {
    this.store = store
    this.commands = new Map()
  }

  _getConfig() {
    const s = this.store.get()
    return {
      enabled: Boolean(s.workspaceEnabled),
      workspaceDir: String(s.workspaceDir || "").trim(),
      permissionMode: s.permissionMode === "trusted" ? "trusted" : "safe",
    }
  }

  isActive() {
    const cfg = this._getConfig()
    if (!cfg.enabled || !cfg.workspaceDir) return false
    try {
      return fs.existsSync(cfg.workspaceDir) && fs.statSync(cfg.workspaceDir).isDirectory()
    } catch {
      return false
    }
  }

  getInstructions() {
    if (!this.isActive()) return ""
    const cfg = this._getConfig()
    try {
      const rootReal = fs.realpathSync(path.resolve(cfg.workspaceDir))
      const docs = loadProjectInstructions(rootReal)
      if (!docs.length) return ""
      return docs.map((d) => `# ${d.file}\n${d.content}`).join("\n\n")
    } catch {
      return ""
    }
  }

  getToolDefinitions() {
    return this.isActive() ? WORKSPACE_TOOL_DEFINITIONS : []
  }

  _requireTrusted(toolName) {
    const cfg = this._getConfig()
    if (cfg.permissionMode !== "trusted") {
      throw new Error(
        `Permission denied: "${toolName}" requires Trusted permission mode (current mode: Safe). Switch to Trusted in the Copilot MCP Bridge console only for trusted repositories.`,
      )
    }
  }

  async callTool(name, args = {}) {
    const cfg = this._getConfig()
    if (!this.isActive()) {
      throw new Error("Workspace MCP is disabled or workspaceDir does not exist")
    }
    const rootReal = fs.realpathSync(path.resolve(cfg.workspaceDir))

    switch (name) {
      case "server_info": {
        const docs = loadProjectInstructions(rootReal)
        return {
          name: "copilot-mcp-bridge",
          version: PACKAGE_VERSION,
          workspaceDir: rootReal,
          permissionMode: cfg.permissionMode,
          projectInstructions: docs.map((d) => d.file),
          tools: WORKSPACE_TOOL_DEFINITIONS.map((t) => t.name),
        }
      }

      case "check_exec_environment": {
        const git = runGit(rootReal, ["--version"], 3000)
        return {
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          permissionMode: cfg.permissionMode,
          canWrite: cfg.permissionMode === "trusted",
          canExec: cfg.permissionMode === "trusted",
          gitAvailable: git.ok,
          gitVersion: git.ok ? git.output.trim() : "",
        }
      }

      case "read_file": {
        const { absPath, relPath } = resolveWorkspacePath(rootReal, args.path)
        const stat = fs.statSync(absPath)
        if (!stat.isFile()) throw new Error(`Not a file: ${relPath}`)
        if (stat.size > MAX_READ_BYTES * 4) {
          throw new Error(`File too large (${stat.size} bytes)`)
        }
        const buf = fs.readFileSync(absPath)
        const hash = sha256(buf)
        const lines = buf.toString("utf8").split(/\r?\n/)
        const start = Math.max(1, Number(args.start_line) || 1)
        const end = Math.min(lines.length, Number(args.end_line) || start + 399)
        const slice = lines.slice(start - 1, end)
        const text = args.line_numbers
          ? slice.map((l, i) => `${start + i}: ${l}`).join("\n")
          : slice.join("\n")
        return {
          path: relPath,
          sha256: hash,
          total_lines: lines.length,
          start_line: start,
          end_line: Math.max(start - 1, end),
          has_more: end < lines.length,
          content: text.slice(0, MAX_READ_BYTES),
        }
      }

      case "list_dir": {
        const { absPath, relPath } = resolveWorkspacePath(rootReal, args.path || ".")
        const maxDepth = Math.min(4, Math.max(1, Number(args.depth) || 1))
        const includeHidden = Boolean(args.include_hidden)
        const entries = []
        const walk = (dir, depth) => {
          if (entries.length >= MAX_LIST_ENTRIES) return
          const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
          for (const item of items) {
            if (entries.length >= MAX_LIST_ENTRIES) break
            if (!includeHidden && item.name.startsWith(".")) continue
            if (item.isDirectory() && DEFAULT_IGNORE_DIRS.has(item.name)) continue
            const full = path.join(dir, item.name)
            const rel = path.relative(rootReal, full)
            entries.push({
              path: rel,
              type: item.isDirectory() ? "dir" : item.isSymbolicLink() ? "symlink" : "file",
            })
            if (item.isDirectory() && depth < maxDepth) {
              walk(full, depth + 1)
            }
          }
        }
        walk(absPath, 1)
        return { path: relPath, count: entries.length, truncated: entries.length >= MAX_LIST_ENTRIES, entries }
      }

      case "list_files": {
        const { absPath, relPath } = resolveWorkspacePath(rootReal, args.path || ".")
        const query = String(args.query || "").trim().toLowerCase()
        const maxResults = Math.min(MAX_LIST_ENTRIES, Math.max(1, Number(args.max_results) || 200))
        const includeHidden = Boolean(args.include_hidden)
        const files = []
        const walk = (dir) => {
          if (files.length >= maxResults) return
          let items = []
          try {
            items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
          } catch {
            return
          }
          for (const item of items) {
            if (files.length >= maxResults) break
            if (!includeHidden && item.name.startsWith(".")) continue
            if (item.isDirectory() && DEFAULT_IGNORE_DIRS.has(item.name)) continue
            const full = path.join(dir, item.name)
            const rel = path.relative(rootReal, full)
            if (item.isDirectory()) {
              walk(full)
            } else if (item.isFile()) {
              if (!query || rel.toLowerCase().includes(query)) files.push(rel)
            }
          }
        }
        walk(absPath)
        return { path: relPath, count: files.length, truncated: files.length >= maxResults, files }
      }

      case "search_text": {
        const pattern = String(args.pattern || "")
        if (!pattern) throw new Error("pattern is required")
        const { absPath, relPath } = resolveWorkspacePath(rootReal, args.path || ".")
        const maxResults = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Number(args.max_results) || 50))
        const re = args.regex
          ? new RegExp(pattern, args.case_sensitive ? "g" : "gi")
          : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), args.case_sensitive ? "g" : "gi")
        const matches = []

        const scanFile = (filePath) => {
          if (matches.length >= maxResults) return
          let stat
          try {
            stat = fs.statSync(filePath)
          } catch {
            return
          }
          if (!stat.isFile() || stat.size > 1024 * 1024) return
          let content
          try {
            content = fs.readFileSync(filePath, "utf8")
          } catch {
            return
          }
          if (content.includes("\0")) return
          const lines = content.split(/\r?\n/)
          const rel = path.relative(rootReal, filePath)
          for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
            re.lastIndex = 0
            if (re.test(lines[i])) {
              matches.push({ path: rel, line: i + 1, text: lines[i].slice(0, 300) })
            }
          }
        }

        const walk = (dir) => {
          if (matches.length >= maxResults) return
          const st = fs.statSync(dir)
          if (st.isFile()) {
            scanFile(dir)
            return
          }
          for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
            if (matches.length >= maxResults) break
            if (item.name.startsWith(".") || (item.isDirectory() && DEFAULT_IGNORE_DIRS.has(item.name))) continue
            const full = path.join(dir, item.name)
            if (item.isDirectory()) walk(full)
            else if (item.isFile()) scanFile(full)
          }
        }

        walk(absPath)
        return { path: relPath, pattern, count: matches.length, truncated: matches.length >= maxResults, matches }
      }

      case "apply_patch": {
        this._requireTrusted("apply_patch")
        const { absPath, relPath } = resolveWorkspacePath(rootReal, args.path)
        const oldText = String(args.old_text ?? "")
        const newText = String(args.new_text ?? "")
        if (!oldText) throw new Error("old_text must be non-empty")
        const content = fs.readFileSync(absPath, "utf8")
        if (!content.includes(oldText)) {
          throw new Error(`old_text not found in ${relPath}`)
        }
        if (!args.replace_all) {
          const first = content.indexOf(oldText)
          const second = content.indexOf(oldText, first + oldText.length)
          if (second !== -1) {
            throw new Error(`old_text matched multiple times in ${relPath}; set replace_all=true or provide more context`)
          }
        }
        const updated = args.replace_all ? content.split(oldText).join(newText) : content.replace(oldText, newText)
        fs.writeFileSync(absPath, updated, "utf8")
        return { path: relPath, sha256: sha256(Buffer.from(updated, "utf8")), bytes: Buffer.byteLength(updated, "utf8") }
      }

      case "apply_changes": {
        this._requireTrusted("apply_changes")
        const ops = Array.isArray(args.operations) ? args.operations : []
        if (!ops.length) throw new Error("operations array must be non-empty")
        const results = []
        for (const op of ops) {
          const { absPath, relPath } = resolveWorkspacePath(rootReal, op.path)
          if (op.expected_sha256 && fs.existsSync(absPath)) {
            const actual = sha256(fs.readFileSync(absPath))
            if (actual !== op.expected_sha256) {
              throw new Error(`Baseline sha256 mismatch for ${relPath}`)
            }
          }
          if (op.op === "create" || op.op === "write") {
            if (op.op === "create" && fs.existsSync(absPath)) {
              throw new Error(`File already exists: ${relPath}`)
            }
            fs.mkdirSync(path.dirname(absPath), { recursive: true })
            const text = String(op.content ?? "")
            fs.writeFileSync(absPath, text, "utf8")
            results.push({ op: op.op, path: relPath, sha256: sha256(Buffer.from(text, "utf8")) })
          } else if (op.op === "edit") {
            const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/)
            const start = Math.max(1, Number(op.start_line) || 1)
            const end = Math.min(lines.length, Number(op.end_line) || start)
            const replacement = String(op.content ?? "").split(/\r?\n/)
            lines.splice(start - 1, Math.max(0, end - start + 1), ...replacement)
            const next = lines.join("\n")
            fs.writeFileSync(absPath, next, "utf8")
            results.push({ op: "edit", path: relPath, sha256: sha256(Buffer.from(next, "utf8")) })
          } else if (op.op === "delete") {
            if (fs.existsSync(absPath)) fs.unlinkSync(absPath)
            results.push({ op: "delete", path: relPath })
          } else if (op.op === "move" || op.op === "copy") {
            const dest = resolveWorkspacePath(rootReal, op.to)
            fs.mkdirSync(path.dirname(dest.absPath), { recursive: true })
            if (op.op === "move") fs.renameSync(absPath, dest.absPath)
            else fs.copyFileSync(absPath, dest.absPath)
            results.push({ op: op.op, path: relPath, to: dest.relPath })
          } else {
            throw new Error(`Unsupported operation: ${op.op}`)
          }
        }
        return { applied: results.length, results }
      }

      case "git_status": {
        const r = runGit(rootReal, ["status", "--short", "--branch"])
        return { ok: r.ok, output: r.output }
      }

      case "git_diff": {
        const gitArgs = ["diff"]
        if (args.staged) gitArgs.push("--cached")
        if (args.path) {
          const { relPath } = resolveWorkspacePath(rootReal, args.path)
          gitArgs.push("--", relPath)
        }
        const r = runGit(rootReal, gitArgs)
        return { ok: r.ok, output: r.output.slice(0, MAX_READ_BYTES), truncated: r.output.length > MAX_READ_BYTES }
      }

      case "git_log": {
        const limit = Math.min(50, Math.max(1, Number(args.limit) || 15))
        const gitArgs = ["log", `-n`, String(limit), "--oneline", "--decorate"]
        if (args.path) {
          const { relPath } = resolveWorkspacePath(rootReal, args.path)
          gitArgs.push("--", relPath)
        }
        const r = runGit(rootReal, gitArgs)
        return { ok: r.ok, output: r.output }
      }

      case "git_show": {
        const rev = String(args.rev || "HEAD").trim()
        if (!/^[a-zA-Z0-9._/^~@{}-]+$/.test(rev)) throw new Error("Invalid git revision")
        const r = runGit(rootReal, ["show", "--stat", "--patch", rev])
        return { ok: r.ok, output: r.output.slice(0, MAX_READ_BYTES), truncated: r.output.length > MAX_READ_BYTES }
      }

      case "git_blame": {
        const { relPath } = resolveWorkspacePath(rootReal, args.path)
        const gitArgs = ["blame", "--date=short"]
        if (args.start_line && args.end_line) {
          gitArgs.push("-L", `${Number(args.start_line)},${Number(args.end_line)}`)
        }
        gitArgs.push("--", relPath)
        const r = runGit(rootReal, gitArgs)
        return { ok: r.ok, output: r.output.slice(0, MAX_READ_BYTES), truncated: r.output.length > MAX_READ_BYTES }
      }

      case "exec_command": {
        this._requireTrusted("exec_command")
        const command = String(args.command || "").trim()
        if (!command) throw new Error("command is required")
        const cwd = resolveWorkspacePath(rootReal, args.cwd || ".").absPath
        const timeoutMs = Math.min(60_000, Math.max(500, Number(args.timeout_ms) || 10_000))
        const commandId = `cmd_${crypto.randomBytes(4).toString("hex")}`

        const rec = {
          commandId,
          command,
          cwd,
          stdout: "",
          stderr: "",
          exitCode: null,
          running: true,
          child: null,
        }
        this.commands.set(commandId, rec)
        if (this.commands.size > 20) {
          const oldest = this.commands.keys().next().value
          this.commands.delete(oldest)
        }

        const child = spawn(command, {
          cwd,
          shell: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
        rec.child = child

        const append = (key, chunk) => {
          const next = rec[key] + chunk.toString("utf8")
          rec[key] = next.length > MAX_EXEC_OUTPUT ? next.slice(-MAX_EXEC_OUTPUT) : next
        }
        child.stdout.on("data", (d) => append("stdout", d))
        child.stderr.on("data", (d) => append("stderr", d))

        await new Promise((resolve) => {
          let settled = false
          const done = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve()
          }
          child.on("close", (code) => {
            rec.exitCode = code
            rec.running = false
            done()
          })
          child.on("error", (err) => {
            rec.stderr += `\n${err?.message || err}`
            rec.running = false
            done()
          })
          const timer = setTimeout(() => {
            done()
          }, timeoutMs)
        })

        return {
          command_id: commandId,
          running: rec.running,
          exit_code: rec.exitCode,
          stdout: rec.stdout.slice(0, 32_000),
          stderr: rec.stderr.slice(0, 16_000),
        }
      }

      case "read_output": {
        const rec = this.commands.get(String(args.command_id || ""))
        if (!rec) throw new Error("Unknown command_id")
        const offset = Math.max(0, Number(args.offset) || 0)
        const limit = Math.min(65_536, Math.max(1, Number(args.limit) || 16_384))
        const combined = rec.stdout + (rec.stderr ? `\n[stderr]\n${rec.stderr}` : "")
        return {
          command_id: rec.commandId,
          running: rec.running,
          exit_code: rec.exitCode,
          total_bytes: combined.length,
          output: combined.slice(offset, offset + limit),
        }
      }

      case "kill_command": {
        const rec = this.commands.get(String(args.command_id || ""))
        if (!rec) throw new Error("Unknown command_id")
        if (rec.child && rec.running) {
          try {
            rec.child.kill("SIGTERM")
          } catch {}
          rec.running = false
        }
        return { command_id: rec.commandId, killed: true }
      }

      default:
        throw new Error(`Unknown workspace tool: ${name}`)
    }
  }
}
