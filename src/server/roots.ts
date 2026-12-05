import { fileURLToPath } from "node:url"
import { isRecord } from "./util.js"

export interface WorkspaceRoot {
  uri: string
  /** Local filesystem path when the root is a file: URI. */
  path?: string
  name?: string
}

interface PendingRoots {
  resolve: (roots: WorkspaceRoot[]) => void
  timer: NodeJS.Timeout
}

/**
 * Minimal MCP client-side `roots/list` requester.
 *
 * The plugin runs as an MCP Server, but MCP also lets a server ask the client
 * for its workspace roots. We only do this when the client advertised the
 * `roots` capability during initialize; otherwise every meeting creation would
 * pay a needless timeout on clients that do not implement it.
 */
export class RootsRequester {
  private readonly send: (message: Record<string, unknown>) => void
  private readonly pending = new Map<string, PendingRoots>()
  private sequence = 0
  private supported = false

  constructor(send: (message: Record<string, unknown>) => void) {
    this.send = send
  }

  setSupported(value: boolean): void {
    this.supported = value
  }

  get isSupported(): boolean {
    return this.supported
  }

  /** Ask the client for its roots; returns [] on timeout/error/unsupported. */
  async list(timeoutMs = 3000): Promise<WorkspaceRoot[]> {
    if (!this.supported) return []
    const id = `server-roots-${++this.sequence}`
    return await new Promise<WorkspaceRoot[]>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve([])
      }, Math.max(500, Math.min(timeoutMs, 10_000)))
      timer.unref?.()
      this.pending.set(id, { resolve, timer })
      try {
        this.send({ jsonrpc: "2.0", id, method: "roots/list", params: {} })
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve([])
      }
    })
  }

  /** Handle a JSON-RPC response from the client. Returns true when consumed. */
  handleMessage(message: unknown): boolean {
    if (!isRecord(message)) return false
    if ("method" in message) return false
    if (message.id === undefined || (!("result" in message) && !("error" in message))) return false
    const key = String(message.id)
    const entry = this.pending.get(key)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.pending.delete(key)
    const roots: WorkspaceRoot[] = []
    if (isRecord(message.result) && Array.isArray(message.result.roots)) {
      for (const item of message.result.roots.slice(0, 32)) {
        if (!isRecord(item) || typeof item.uri !== "string") continue
        let localPath: string | undefined
        try {
          if (item.uri.startsWith("file:")) localPath = fileURLToPath(item.uri)
        } catch {
          localPath = undefined
        }
        roots.push({
          uri: item.uri.slice(0, 2048),
          path: localPath,
          name: typeof item.name === "string" ? item.name.slice(0, 200) : undefined,
        })
      }
    }
    entry.resolve(roots)
    return true
  }
}
