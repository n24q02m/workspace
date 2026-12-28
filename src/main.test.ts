import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import type * as Hull from '@n24q02m/hull'
import { buildCli } from '@n24q02m/hull'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as RegistryModule from './tools/registry.js'

const { skillsAttachMock } = vi.hoisted(() => ({
  skillsAttachMock: vi.fn()
}))

// startServer/bootstrap need every I/O-touching dependency mocked so the
// suite stays hermetic: no real Google OAuth, no real stdio transport.
vi.mock('./auth/credential-state.js', () => ({
  getState: vi.fn(),
  resolveCredentialState: vi.fn()
}))
vi.mock('./auth/loopback-consent.js', () => ({ startLoopbackConsent: vi.fn() }))
vi.mock('./skills.js', () => ({
  loadWorkspaceSkillsCatalog: vi.fn().mockResolvedValue({ attach: skillsAttachMock })
}))
// Keep the registry's data (the `config-tool` spec in cli/tools.ts is derived
// from INFRA_TOOLS) and stub only the registration entry point, which would
// otherwise touch a real McpServer.
vi.mock('./tools/registry.js', async () => {
  const actual = await vi.importActual<typeof RegistryModule>('./tools/registry.js')
  return { ...actual, registerTools: vi.fn() }
})
// main.ts loads the http transport through a static import; vi.mock replaces it here.
vi.mock('./transports/http.js', () => ({ startHttp: vi.fn() }))
// main.ts builds the console script with hull buildCli; keep the rest of hull real.
vi.mock('@n24q02m/hull', async (importOriginal) => ({
  ...(await importOriginal<typeof Hull>()),
  buildCli: vi.fn()
}))
// Startup resolves the data dir and migrates a pre-rename store: keep both off the
// real home directory so this suite never writes outside its temp paths.
vi.mock('./data-dir.js', () => ({
  applyDataDirOverride: vi.fn(),
  prepareDataDir: vi.fn().mockResolvedValue({ migrated: [], kept: [], deferred: [] })
}))
vi.mock('@modelcontextprotocol/server/stdio', () => ({
  // Must be `new`-able (main.ts does `new StdioServerTransport()`) -- an
  // arrow-function mock implementation cannot be a constructor.
  StdioServerTransport: vi.fn(function StdioServerTransport(this: { start: () => Promise<void> }) {
    this.start = vi.fn().mockResolvedValue(undefined)
  }),
  serveStdio: vi.fn((factory: () => unknown) => {
    factory()
    return vi.fn().mockResolvedValue(undefined)
  })
}))

import { getState, resolveCredentialState } from './auth/credential-state.js'
import { startLoopbackConsent } from './auth/loopback-consent.js'
import { bootstrap, getTransportMode, isMain, runCli, startServer } from './main.js'
import { DOMAINS } from './tools/domains/index.js'
import { registerTools } from './tools/registry.js'
import { startHttp } from './transports/http.js'

describe('getTransportMode', () => {
  const originalEnv = process.env
  const originalArgv = process.argv

  beforeEach(() => {
    process.env = { ...originalEnv }
    process.argv = [...originalArgv]
  })

  afterEach(() => {
    process.env = originalEnv
    process.argv = originalArgv
    vi.unstubAllEnvs()
  })

  it('defaults to stdio when no flag or env is set', () => {
    expect(getTransportMode({}, [])).toBe('stdio')
  })

  it('selects http via the --http flag', () => {
    expect(getTransportMode({}, ['--http'])).toBe('http')
  })

  it('does not match a flag that merely starts with --http', () => {
    expect(getTransportMode({}, ['--http-proxy'])).toBe('stdio')
  })

  it('selects http via MCP_TRANSPORT=http', () => {
    expect(getTransportMode({ MCP_TRANSPORT: 'http' }, [])).toBe('http')
  })

  it('selects http via TRANSPORT_MODE=http', () => {
    expect(getTransportMode({ TRANSPORT_MODE: 'http' }, [])).toBe('http')
  })

  it('reads current process.env / process.argv when no arguments are provided', () => {
    vi.stubEnv('TRANSPORT_MODE', 'http')
    expect(getTransportMode()).toBe('http')
  })
})

describe('startServer', () => {
  const originalEnv = process.env
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    // Fresh copy each test -- startServer mutates BETTER_WORKSPACE_MCP_BOOTSTRAPPED
    // as a side effect, so this must not leak between tests.
    process.env = { ...originalEnv }
    vi.clearAllMocks()
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    process.env = originalEnv
    errorSpy.mockRestore()
  })

  it('hands http mode to the http transport without touching the stdio OAuth path', async () => {
    vi.mocked(startHttp).mockResolvedValue(undefined)

    await startServer('http')

    expect(startHttp).toHaveBeenCalledOnce()
    // The stdio branch reads the credential store. Over HTTP that is per user, and consent is
    // handled by the host CLI `auth` command, so nothing of it may run in http mode.
    expect(startLoopbackConsent).not.toHaveBeenCalled()
    expect(resolveCredentialState).not.toHaveBeenCalled()
    expect(registerTools).not.toHaveBeenCalled()
  })

  it('serves directly when already configured, without a hint', async () => {
    vi.mocked(resolveCredentialState).mockResolvedValue('configured')
    vi.mocked(getState).mockReturnValue('configured')

    await startServer('stdio')
    await vi.waitFor(() => expect(resolveCredentialState).toHaveBeenCalledOnce())

    expect(skillsAttachMock).toHaveBeenCalledWith(expect.any(McpServer))
    expect(registerTools).toHaveBeenCalledWith(expect.any(McpServer))
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('No Google account configured'))
  })

  it('binds the stdio transport without waiting on credentials or consent when not configured', async () => {
    // A credential check that never settles must not hold startServer back: an MCP client's
    // initialize has to be answered with zero credentials on disk.
    vi.mocked(resolveCredentialState).mockReturnValue(new Promise(() => undefined))
    vi.mocked(getState).mockReturnValue('awaiting_setup')

    await startServer('stdio')

    expect(serveStdio).toHaveBeenCalledOnce()
    expect(skillsAttachMock).toHaveBeenCalledWith(expect.any(McpServer))
    expect(registerTools).toHaveBeenCalledWith(expect.any(McpServer))
  })

  it('logs an authenticate hint when no account is configured, and never opens a consent flow', async () => {
    vi.mocked(resolveCredentialState).mockResolvedValue('awaiting_setup')
    vi.mocked(getState).mockReturnValue('awaiting_setup')

    await startServer('stdio')

    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No Google account configured'))
    )
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('workspace auth'))
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('account_add'))
    expect(startLoopbackConsent).not.toHaveBeenCalled()
  })

  it('still serves when the background credential check fails', async () => {
    vi.mocked(resolveCredentialState).mockRejectedValue(new Error('store unreadable'))

    await expect(startServer('stdio')).resolves.toBeUndefined()
    await vi.waitFor(() => expect(resolveCredentialState).toHaveBeenCalledOnce())

    expect(serveStdio).toHaveBeenCalledOnce()
  })

  it('returns early on a second call in the same process (fork-bomb guard)', async () => {
    process.env.BETTER_WORKSPACE_MCP_BOOTSTRAPPED = 'true'

    await expect(startServer('http')).resolves.toBeUndefined()

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Startup aborted'))
    // Không transport nào được dựng: guard phải chặn TRƯỚC cả nhánh mode. `startHttp`
    // là bằng chứng cho nhánh http (trước đây là cái throw Milestone-3, nay không còn).
    expect(startHttp).not.toHaveBeenCalled()
    expect(resolveCredentialState).not.toHaveBeenCalled()
    expect(registerTools).not.toHaveBeenCalled()
  })
})

describe('bootstrap', () => {
  const originalEnv = process.env
  let exitSpy: ReturnType<typeof vi.spyOn>
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    process.env = { ...originalEnv }
    vi.clearAllMocks()
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    process.env = originalEnv
    exitSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('catches a thrown error and exits the process with code 1', async () => {
    // A transport that cannot start (for example http mode without CREDENTIAL_SECRET) must
    // surface through bootstrap. The throw is simulated here: startHttp is mocked.
    vi.mocked(startHttp).mockRejectedValue(
      new Error(
        'CREDENTIAL_SECRET is required for http mode: per-user credential stores derive their encryption key from it.'
      )
    )

    await bootstrap('http')

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to start server:',
      'CREDENTIAL_SECRET is required for http mode: per-user credential stores derive their encryption key from it.'
    )
    expect(exitSpy).toHaveBeenCalledWith(1)
  })

  it('reports a non-Error rejection as its string form and still exits with code 1', async () => {
    vi.mocked(startHttp).mockRejectedValue('listen EADDRINUSE')

    await bootstrap('http')

    expect(errorSpy).toHaveBeenCalledWith('Failed to start server:', 'listen EADDRINUSE')
    expect(exitSpy).toHaveBeenCalledWith(1)
  })
})

describe('isMain', () => {
  const originalArgv = process.argv
  const originalPlatform = process.platform

  afterEach(() => {
    process.argv = originalArgv
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  })

  it('matches the module against its own entry path', () => {
    process.argv = ['node', fileURLToPath(import.meta.url)]
    expect(isMain(import.meta.url)).toBe(true)
  })

  it('compares normalized paths on win32 and rejects a different entry', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    process.argv = ['node', fileURLToPath(import.meta.url)]
    expect(isMain(import.meta.url)).toBe(true)
    process.argv = ['node', join(process.cwd(), 'package.json')]
    expect(isMain(import.meta.url)).toBe(false)
  })

  it('returns false when the entry path cannot be resolved', () => {
    process.argv = ['node', join(process.cwd(), 'does-not-exist.js')]
    expect(isMain(import.meta.url)).toBe(false)
  })

  it('returns false when there is no entry script (for example `node -e` or a REPL)', () => {
    process.argv = ['node']
    expect(isMain(import.meta.url)).toBe(false)
  })
})

describe('runCli', () => {
  it('builds the CLI, delegates serve to bootstrap, and propagates the exit code', async () => {
    const run = vi.fn().mockResolvedValue(3)
    vi.mocked(buildCli).mockReturnValue(run as never)
    const originalExitCode = process.exitCode
    const originalGuard = process.env.BETTER_WORKSPACE_MCP_BOOTSTRAPPED
    // Pre-set the guard so serve() logs and returns without starting a real transport.
    process.env.BETTER_WORKSPACE_MCP_BOOTSTRAPPED = 'true'
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await runCli(['status'])
      expect(run).toHaveBeenCalledWith(['status'])
      expect(process.exitCode).toBe(3)

      const options = vi.mocked(buildCli).mock.calls[0]?.[1] as unknown as { serve: () => Promise<void> }
      await options.serve()
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('already running'))
    } finally {
      process.exitCode = originalExitCode
      errorSpy.mockRestore()
      if (originalGuard === undefined) delete process.env.BETTER_WORKSPACE_MCP_BOOTSTRAPPED
      else process.env.BETTER_WORKSPACE_MCP_BOOTSTRAPPED = originalGuard
    }
  })

  // hull 0.8 has no `relay` built-in, so the console script must not route that
  // name anywhere: it falls through to hull's unknown-subcommand error (exit 2),
  // and the subcommand list in that error does not offer it.
  it('leaves `relay` to the unknown-subcommand path of hull (exit 2)', async () => {
    const hull = await vi.importActual<typeof Hull>('@n24q02m/hull')
    vi.mocked(buildCli).mockImplementationOnce(hull.buildCli)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const originalExitCode = process.exitCode
    try {
      await runCli(['relay'])

      expect(process.exitCode).toBe(2)
      const printed = errorSpy.mock.calls.map((call) => call.join(' ')).join('\n')
      expect(printed).toMatch(/^workspace: unknown subcommand 'relay' \(expected one of: .+\)$/)
      const listed = /expected one of: (.+)\)$/.exec(printed)?.[1]?.split(', ') ?? []
      expect(listed).toContain('auth')
      expect(listed).not.toContain('relay')
    } finally {
      process.exitCode = originalExitCode
      errorSpy.mockRestore()
    }
  })

  it('registers one subcommand per MCP tool and leaves the operator commands to hull', async () => {
    vi.mocked(buildCli).mockReturnValue(vi.fn().mockResolvedValue(0) as never)

    await runCli(['docs'])

    const options = vi.mocked(buildCli).mock.calls.at(-1)?.[1] as unknown as {
      extra: Record<string, (argv: string[]) => Promise<number>>
    }
    for (const domain of DOMAINS) expect(typeof options.extra[domain.name]).toBe('function')
    expect(typeof options.extra.help).toBe('function')
    for (const operator of ['config', 'status', 'logout', 'doctor', 'token']) {
      expect(options.extra[operator]).toBeUndefined()
    }
  })

  it('prints the grouped tool/operator surface for --help without building the CLI', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const originalExitCode = process.exitCode
    const buildCallsBefore = vi.mocked(buildCli).mock.calls.length
    try {
      await runCli(['--help'])

      expect(vi.mocked(buildCli).mock.calls.length).toBe(buildCallsBefore)
      const printed = logSpy.mock.calls.map((call) => call.join(' ')).join('\n')
      expect(printed).toContain('tools (each is an MCP tool; the CLI runs the same handler):')
      expect(printed).toContain('operator commands (not tools):')
      expect(process.exitCode).toBe(0)
    } finally {
      process.exitCode = originalExitCode
      logSpy.mockRestore()
    }
  })

  it('applies --profile <name> and --profile=<name> before calling the CLI and strips the flag', async () => {
    const cliSpy = vi.fn().mockResolvedValue(0)
    vi.mocked(buildCli).mockReturnValue(cliSpy)
    const originalProfile = process.env.WORKSPACE_PROFILE
    const originalExitCode = process.exitCode
    try {
      delete process.env.WORKSPACE_PROFILE
      await runCli(['--profile', 'work', 'status'])
      expect(process.env.WORKSPACE_PROFILE).toBe('work')
      expect(cliSpy).toHaveBeenCalledWith(['status'])
      expect(process.exitCode).toBe(0)

      delete process.env.WORKSPACE_PROFILE
      await runCli(['gmail', 'list', '--profile=personal'])
      expect(process.env.WORKSPACE_PROFILE).toBe('personal')
      expect(cliSpy).toHaveBeenCalledWith(['gmail', 'list'])
    } finally {
      if (originalProfile === undefined) delete process.env.WORKSPACE_PROFILE
      else process.env.WORKSPACE_PROFILE = originalProfile
      process.exitCode = originalExitCode
    }
  })

  it('exits 2 when --profile has a missing or invalid value', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const buildCallsBefore = vi.mocked(buildCli).mock.calls.length
    const originalProfile = process.env.WORKSPACE_PROFILE
    const originalExitCode = process.exitCode
    try {
      await runCli(['--profile'])
      expect(process.exitCode).toBe(2)
      expect(vi.mocked(buildCli).mock.calls.length).toBe(buildCallsBefore)

      process.exitCode = undefined
      await runCli(['--profile=bad/name'])
      expect(process.exitCode).toBe(2)
      expect(vi.mocked(buildCli).mock.calls.length).toBe(buildCallsBefore)
      expect(errSpy).toHaveBeenCalled()
    } finally {
      if (originalProfile === undefined) delete process.env.WORKSPACE_PROFILE
      else process.env.WORKSPACE_PROFILE = originalProfile
      process.exitCode = originalExitCode
      errSpy.mockRestore()
    }
  })
})

describe('built bin/cli.mjs fast version path', () => {
  const execFileAsync = promisify(execFile)
  const binPath = join(process.cwd(), 'bin', 'cli.mjs')
  const pkgVersion = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as { version: string })
    .version

  it.each(['--version', '-V'])('prints workspace version quickly for %s without loading heavy deps', async (flag) => {
    const start = Date.now()
    const { stdout } = await execFileAsync(process.execPath, [binPath, flag], { timeout: 5000 })
    const elapsed = Date.now() - start
    expect(stdout.trim()).toBe(`workspace ${pkgVersion}`)
    expect(elapsed).toBeLessThan(2000)
  })
})
