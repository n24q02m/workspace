/**
 * Per-request toolset filtering via the optional `X-MCP-Toolsets` HTTP header.
 *
 * Uses `AsyncLocalStorage` (matching `@n24q02m/hull/token-auth`'s `currentUser()`
 * pattern) so Streamable HTTP requests sharing one server process can advertise
 * and invoke only the requested domain mega-tools without affecting other
 * concurrent callers or stdio mode.
 *
 * When the header is omitted or blank, all domains remain enabled.
 * Infra tools (`config`, `help`) are always kept enabled.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export const MCP_TOOLSETS_HEADER = 'x-mcp-toolsets'

const INFRA_TOOL_NAMES = new Set(['config', 'help'])

const toolsetStorage = new AsyncLocalStorage<ReadonlySet<string> | undefined>()

/**
 * Parse a raw `X-MCP-Toolsets` header value into a lowercase allowlist set.
 * Returns `undefined` when the header is missing or contains no non-empty tokens
 * (meaning all domains are enabled).
 */
export function parseToolsetsHeader(raw: string | string[] | undefined): ReadonlySet<string> | undefined {
  if (raw === undefined) return undefined
  const values = Array.isArray(raw) ? raw : [raw]
  const parsed = new Set<string>()
  for (const entry of values) {
    for (const token of entry.split(',')) {
      const normalized = token.trim().toLowerCase()
      if (normalized.length > 0) {
        parsed.add(normalized)
      }
    }
  }
  return parsed.size > 0 ? parsed : undefined
}

/** Run `fn` with the given per-request toolset allowlist bound in async context. */
export function runWithToolsets<T>(toolsets: ReadonlySet<string> | undefined, fn: () => T): T {
  return toolsetStorage.run(toolsets, fn)
}

/** Return the active per-request toolset allowlist, or `undefined` if unrestricted. */
export function currentToolsets(): ReadonlySet<string> | undefined {
  return toolsetStorage.getStore()
}

/** Return true if a tool name is permitted under `toolsets` (infra tools are always permitted). */
export function isToolEnabled(name: string, toolsets: ReadonlySet<string> | undefined = currentToolsets()): boolean {
  if (!toolsets) return true
  const normalized = name.toLowerCase()
  if (INFRA_TOOL_NAMES.has(normalized)) return true
  return toolsets.has(normalized)
}
