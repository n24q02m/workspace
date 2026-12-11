/**
 * Zero-credential stdio E2E -- spawns the REAL built CLI (bin/cli.mjs) over the REAL MCP SDK
 * stdio transport with an EMPTY, isolated credential directory.
 *
 * Regression guard for the startup deadlock: stdio used to await a Google consent flow before
 * binding the transport, so an MCP client's `initialize` hung until a human finished OAuth.
 * Required behavior: the transport binds immediately; `initialize`, `tools/list` and the
 * account-free tools (`time`, `config`, `help`) answer with nothing on disk; a tool that needs a
 * Google account returns an actionable `isError` result instead of blocking or opening a browser.
 *
 * Hermetic: a fresh temp dir is the child's HOME / USERPROFILE / N24Q02M_HOME and holds no store;
 * the OAuth client env is a dummy pair that is never used to reach Google.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DOMAINS } from '../../src/tools/domains/index.js'

const REPO_ROOT = resolve(__dirname, '..', '..')
const CLI_PATH = resolve(REPO_ROOT, 'bin', 'cli.mjs')

/** Budget for each answer once the process is up: a blocked consent flow never answers at all. */
const ANSWER_BUDGET_MS = 25_000

const EXPECTED_TOOL_NAMES = [...DOMAINS.map((d) => d.name), 'config', 'help']

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const first = (result.content as Array<{ type: string; text?: string }>)[0]
  return first?.type === 'text' ? (first.text ?? '') : ''
}

/** Fails with a readable message instead of hanging the suite when the server stops answering. */
function within<T>(label: string, promise: Promise<T>, ms = ANSWER_BUDGET_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms}ms`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

describe('stdio server with an empty credential directory', () => {
  let client: Client
  let emptyHome: string
  let initializeMs: number

  beforeAll(async () => {
    if (!existsSync(CLI_PATH)) {
      throw new Error(`bin/cli.mjs not found at ${CLI_PATH} -- run \`bun run build\` before this test.`)
    }

    emptyHome = mkdtempSync(join(tmpdir(), 'bws-empty-creds-'))

    const childEnv: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) childEnv[key] = value
    }
    childEnv.HOME = emptyHome
    childEnv.USERPROFILE = emptyHome
    childEnv.N24Q02M_HOME = join(emptyHome, 'n24q02m')
    delete childEnv.WORKSPACE_DATA_DIR
    delete childEnv.WORKSPACE_PROFILE
    childEnv.GOOGLE_OAUTH_CLIENT_ID = 'dummy-client-id.apps.googleusercontent.com'
    childEnv.GOOGLE_OAUTH_CLIENT_SECRET = 'dummy-client-secret'
    // Not 'test': main.ts does not start the server under NODE_ENV=test.
    childEnv.NODE_ENV = 'production'
    delete childEnv.BETTER_WORKSPACE_MCP_BOOTSTRAPPED

    client = new Client({ name: 'stdio-no-credentials-test', version: '0.0.0' }, { capabilities: {} })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_PATH],
      cwd: REPO_ROOT,
      env: childEnv
    })
    const started = Date.now()
    // `connect` performs the MCP `initialize` handshake.
    await within('initialize', client.connect(transport))
    initializeMs = Date.now() - started
  }, 60_000)

  afterAll(async () => {
    await client?.close()
    if (emptyHome) rmSync(emptyHome, { recursive: true, force: true })
  })

  it('answers initialize within the budget, with no credentials and no consent flow', () => {
    expect(client.getServerVersion()?.name).toBe('workspace')
    expect(initializeMs).toBeLessThan(ANSWER_BUDGET_MS)
  })

  it('lists every tool', async () => {
    const result = await within('tools/list', client.listTools())

    expect(result.tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOL_NAMES].sort())
  })

  it('serves `time` without any account', async () => {
    const result = await within('time', client.callTool({ name: 'time', arguments: { action: 'getCurrentTime' } }))

    expect(result.isError).toBeFalsy()
    expect(() => JSON.parse(textOf(result))).not.toThrow()
  })

  it('serves `help` without any account', async () => {
    const result = await within('help', client.callTool({ name: 'help', arguments: { topic: 'overview' } }))

    expect(result.isError).toBeFalsy()
    expect(textOf(result).length).toBeGreaterThan(0)
  })

  it('serves `config` status as awaiting_setup without any account', async () => {
    const result = await within('config', client.callTool({ name: 'config', arguments: { action: 'status' } }))

    expect(result.isError).toBeFalsy()
    expect(JSON.parse(textOf(result))).toEqual({
      state: 'awaiting_setup',
      configured: false,
      accounts: [],
      primary: null
    })
  })

  it.each(DOMAINS.map((d) => d.name).filter((name) => name !== 'time'))(
    '%s returns an actionable authenticate error instead of blocking',
    async (domain) => {
      const result = await within(domain, client.callTool({ name: domain, arguments: { action: 'bogus' } }))

      expect(result.isError).toBe(true)
      const text = textOf(result)
      expect(text).toContain('Google account not configured')
      expect(text).toContain('workspace auth')
      expect(text).toContain('config(action="account_add")')
    }
  )

  it('stays responsive after the refused calls', async () => {
    await expect(within('tools/list', client.listTools())).resolves.toHaveProperty('tools')
  })
})
