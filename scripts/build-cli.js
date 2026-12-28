import { chmod, cp, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { addJsExtensions } from './esm-specifiers.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(__dirname, '..')

const CLI_SHIM = `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
if (args[0] === '--version' || args[0] === '-V') {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf-8'))
    console.log(\`workspace \${pkg.version ?? '0.0.0'}\`)
  } catch {
    console.log('workspace 0.0.0')
  }
  process.exit(0)
}

const { runCli } = await import('./cli-main.mjs')
await runCli(args)
`

async function build() {
  // The tsc output `main` loads as plain Node ESM (bin/cli-main.mjs below is bundled)
  const rewritten = await addJsExtensions(join(projectRoot, 'build/src'))

  await esbuild.build({
    entryPoints: [join(projectRoot, 'src/main.ts')],
    bundle: true,
    minify: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outfile: 'bin/cli-main.mjs',
    banner: {
      js: "import { createRequire } from 'module';const require = createRequire(import.meta.url);"
    },
    external: [
      'util',
      'googleapis',
      'google-auth-library',
      '@modelcontextprotocol/server',
      '@modelcontextprotocol/node',
      '@n24q02m/hull',
      'zod'
    ]
  })

  await writeFile(join(projectRoot, 'bin/cli.mjs'), CLI_SHIM, 'utf-8')

  // Make the output files executable
  await chmod('./bin/cli.mjs', 0o755)
  await chmod('./bin/cli-main.mjs', 0o755)

  // Copy docs to build folder for resources
  await cp(join(projectRoot, 'src/docs'), join(projectRoot, 'build/src/docs'), { recursive: true })

  console.log(`build/src: ${rewritten} relative imports rewritten to name the file they load`)
  console.log('CLI built successfully: bin/cli.mjs -> bin/cli-main.mjs')
  console.log('Documentation copied to build/src/docs/')
}

build().catch((err) => {
  console.error('Build failed:', err)
  process.exit(1)
})
