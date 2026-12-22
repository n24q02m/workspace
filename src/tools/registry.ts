/**
 * Tool Registry -- N+2 tool surface: 1 mega-tool per domain (docs; Task 7
 * appends 9 more) + 2 infra tools (config, help). TOOLS, RESOURCES, the help
 * topic allowlist, and the CallTool dispatch map are all derived from the
 * single DOMAINS list in ./domains/index.js -- see that file to add a domain.
 *
 * The `tools/call` body itself lives in ./dispatch.ts: the CLI tool
 * subcommands (cli/tools.ts) call the same `dispatchTool`, so a tool's
 * behaviour cannot differ between MCP and `workspace <tool> <action>`.
 */

import { readFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { isInputRequiredResult, type McpServer, ResourceTemplate, type Tool } from '@modelcontextprotocol/server'
import { isToolEnabled } from '../transports/toolsets.js'
import { CONFIG_ACTIONS } from './config.js'
import { DOCS_DIR, dispatchTool, HELP_TOPICS } from './dispatch.js'
import type { DomainDef } from './domains/index.js'
import { DOMAINS } from './domains/index.js'
import { WorkspaceMCPError } from './helpers/errors.js'

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * Documentation resources for full tool details. One per domain, plus the
 * config and help infra tools' own docs (not domains themselves).
 */
const RESOURCES = [
  ...DOMAINS.map((d) => ({
    uri: `workspace://docs/${d.name}`,
    name: `${capitalize(d.name)} Tool Docs`,
    file: `${d.name}.md`
  })),
  { uri: 'workspace://docs/config', name: 'Config Tool Docs', file: 'config.md' },
  { uri: 'workspace://docs/overview', name: 'Overview Docs', file: 'overview.md' }
]

const PRECOMPUTED_RESOURCES = RESOURCES.map((r) => ({ uri: r.uri, name: r.name, mimeType: 'text/markdown' }))
const RESOURCE_MAP = new Map(RESOURCES.map((r) => [r.uri, r]))
const AVAILABLE_RESOURCE_URIS = RESOURCES.map((r) => r.uri).join(', ')

/**
 * A domain's mega-tool definition, derived from its DomainDef -- action enum
 * comes from `actions`, extra params from `inputProps`, and `account` is
 * appended for every domain (selects which Google account the call acts as).
 */
function availableInputProps(domain: DomainDef, allowLocalFilesystem: boolean): Record<string, unknown> {
  if (allowLocalFilesystem || !domain.localOnlyInputProps) return domain.inputProps
  return Object.fromEntries(
    Object.entries(domain.inputProps).filter(([name]) => !domain.localOnlyInputProps!.includes(name))
  )
}

/** The tool description: local stdio clients also read about the local-only actions. */
export function domainDescription(domain: DomainDef, allowLocalFilesystem: boolean): string {
  if (!allowLocalFilesystem || !domain.localOnlyDescription) return domain.description
  return `${domain.description}${domain.localOnlyDescription}`
}

function domainToolDef(domain: DomainDef, allowLocalFilesystem: boolean) {
  return {
    name: domain.name,
    description: domainDescription(domain, allowLocalFilesystem),
    annotations: {
      title: capitalize(domain.name),
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...domain.actions], description: 'Action to perform' },
        account: {
          type: 'string',
          description: 'Google account email to act as. Defaults to the primary account (config action="account_list").'
        },
        ...availableInputProps(domain, allowLocalFilesystem)
      },
      required: ['action']
    }
  }
}

/** A tool definition that is not a domain mega-tool: `config` and `help`. */
export interface InfraToolDefinition {
  name: string
  description: string
  annotations: {
    title: string
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required: readonly string[]
  }
}

/**
 * Exported because the console script derives its infra tool subcommands from
 * these definitions (cli/tools.ts): the `config-tool` spec takes its actions and
 * options from the schema the server advertises, so a flag can never be missing
 * from the CLI for a parameter the MCP tool accepts.
 */
export const INFRA_TOOLS: readonly InfraToolDefinition[] = [
  {
    name: 'config',
    description:
      'Manage server configuration, credential state, and the Google accounts this server can act as.\n\nActions:\n- status: current credential state plus the configured accounts and which is primary\n- setup_start: instructions to configure the Google account via browser OAuth (HTTP: run `workspace auth --user <namespace>` on the host)\n- setup_reset: clear credentials, return to awaiting_setup\n- setup_complete: re-check credentials after external config changes\n- set: update a runtime setting (M1 has no mutable settings; returns info)\n- cache_clear: clear any cached state (no-op in M1)\n- account_add: start the browser consent flow for one more account (stdio: returns a URL to open; HTTP: returns the `workspace auth --user <namespace>` command to run on the host)\n- account_list: list configured accounts and the primary one\n- account_remove (account): forget one account; a remaining account is promoted if it was primary\n- account_set_default (account): make one account the primary (used when a call omits account)',
    annotations: {
      title: 'Config',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...CONFIG_ACTIONS],
          description: 'Action to perform'
        },
        key: { type: 'string', description: 'Setting key (for set action)' },
        value: { type: 'string', description: 'Setting value (for set action)' },
        account: {
          type: 'string',
          description: 'Account email (for account_remove / account_set_default / account_add)'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'help',
    description: 'Get full documentation for a topic. Use when compressed tool descriptions are insufficient.',
    annotations: {
      title: 'Help',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: [...HELP_TOPICS], description: 'Topic to get documentation for' }
      },
      required: ['topic']
    }
  }
]

function toolDefinitions(allowLocalFilesystem: boolean): Tool[] {
  return [...DOMAINS.map((domain) => domainToolDef(domain, allowLocalFilesystem)), ...INFRA_TOOLS] as Tool[]
}

/**
 * Register all tools and doc resources on the MCP server.
 * Uses `McpServer.registerResource` so doc resources (`workspace://docs/*`)
 * coexist with `attachSkillsProvider` (`skill://*`), while keeping the exact
 * derived JSON-schema tool definitions on `tools/list` and era-aware projection
 * on `tools/call`.
 */
export function registerTools(
  server: McpServer,
  { allowLocalFilesystem = true }: { allowLocalFilesystem?: boolean } = {}
) {
  const tools = toolDefinitions(allowLocalFilesystem)
  const lowLevel = server.server

  lowLevel.registerCapabilities({ tools: {} })

  lowLevel.setRequestHandler('tools/list', async () => ({
    tools: tools.filter((tool) => isToolEnabled(tool.name))
  }))

  server.registerResource(
    'workspace-docs',
    new ResourceTemplate('workspace://docs/{topic}', {
      list: async () => ({ resources: PRECOMPUTED_RESOURCES }),
      complete: undefined
    }),
    { mimeType: 'text/markdown' },
    async (uri) => {
      const resource = RESOURCE_MAP.get(uri.href)

      if (!resource) {
        throw new WorkspaceMCPError(
          `Resource not found: ${uri.href}`,
          'RESOURCE_NOT_FOUND',
          `Available: ${AVAILABLE_RESOURCE_URIS}`
        )
      }

      const fullPath = join(DOCS_DIR, basename(resource.file))
      const rel = relative(DOCS_DIR, fullPath)
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new WorkspaceMCPError('Path traversal attempt detected', 'SECURITY_ERROR', 'Invalid resource URI')
      }

      try {
        const content = await readFile(fullPath, 'utf-8')
        return {
          contents: [{ uri: uri.href, mimeType: 'text/markdown', text: content }]
        }
      } catch {
        throw new WorkspaceMCPError(
          `Documentation not found for: ${resource.name}`,
          'DOC_NOT_FOUND',
          'Check resource URI'
        )
      }
    }
  )

  lowLevel.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args } = request.params
    if (!isToolEnabled(name)) {
      throw new WorkspaceMCPError(
        `Tool "${name}" is not enabled for the active X-MCP-Toolsets header`,
        'TOOL_NOT_ENABLED',
        'Include this domain in X-MCP-Toolsets or omit the header to enable all toolsets'
      )
    }
    const result = await dispatchTool(name, args, {
      allowLocalFilesystem,
      mcpContext: {
        serverContext: ctx,
        clientCapabilities: lowLevel.getClientCapabilities()
      }
    })
    if (isInputRequiredResult(result)) return result
    return lowLevel.projectCallToolResult(result, undefined)
  })
}
