/** 从锁定的 playwright-core 1.59.1 生成主进程资产（仅提取字符串字面量，不执行生成模块，不把包带进运行时闭包）。 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import type { Plugin } from 'vite'

const runtimeRequire = createRequire(import.meta.url)
const GENERATED_ASSIGNMENT = /const source\s*=\s*/
const REQUIRED_MARKERS = [
  'InjectedScript',
  'incrementalAriaSnapshot',
  'parseSelector',
  'querySelectorAll',
  'elementState',
  'expectHitTarget'
] as const

function readStringLiteralEnd(source: string, start: number): number {
  const quote = source[start]
  if (quote !== '"' && quote !== "'") {
    throw new Error('playwright-core injectedScriptSource assignment is not a string literal')
  }
  let escaped = false
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === quote) return i + 1
  }
  throw new Error('playwright-core injectedScriptSource string literal is unterminated')
}

export function loadPlaywrightInjectedAsset(): { version: string; sha256: string; bytes: number; source: string; license: Buffer } {
  const pkgPath = runtimeRequire.resolve('playwright-core/package.json')
  const pkgRoot = dirname(pkgPath)
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
  if (typeof pkg.version !== 'string' || !pkg.version) {
    throw new Error('playwright-core package.json missing version')
  }
  const generatedPath = join(pkgRoot, 'lib', 'generated', 'injectedScriptSource.js')
  if (!existsSync(generatedPath)) {
    throw new Error(`Missing ${generatedPath}; verify pinned playwright-core version (expected 1.59.1)`)
  }
  const mod = readFileSync(generatedPath, 'utf8')
  const assignment = GENERATED_ASSIGNMENT.exec(mod)
  if (!assignment) {
    throw new Error('Unable to locate const source = assignment in playwright-core injectedScriptSource.js')
  }
  const start = assignment.index + assignment[0].length
  const end = readStringLiteralEnd(mod, start)
  const decoded: unknown = runInNewContext(mod.slice(start, end), Object.create(null) as Record<string, never>, { timeout: 1000 })
  if (typeof decoded !== 'string') {
    throw new Error('Decoded playwright injected source is not a string')
  }
  for (const marker of REQUIRED_MARKERS) {
    if (!decoded.includes(marker)) {
      throw new Error(`Playwright injected source failed integrity check: missing ${marker}`)
    }
  }
  const licensePath = join(pkgRoot, 'LICENSE')
  const fallbackLicense = resolve('licenses/browser-runtime/playwright-core-LICENSE')
  const license = existsSync(licensePath) ? readFileSync(licensePath) : readFileSync(fallbackLicense)
  const sha256 = createHash('sha256').update(decoded).digest('hex')
  return { version: pkg.version, sha256, bytes: Buffer.byteLength(decoded, 'utf8'), source: decoded, license }
}

/** 仅在主进程入口构建（非 host/mcp/worker）输出 assets/pw-injected.js 与许可元数据。 */
export function playwrightInjectedAsset(): Plugin {
  return {
    name: 'cogent-playwright-injected-asset',
    generateBundle() {
      const asset = loadPlaywrightInjectedAsset()
      this.emitFile({ type: 'asset', fileName: 'assets/pw-injected.js', source: asset.source })
      this.emitFile({
        type: 'asset',
        fileName: 'assets/pw-injected.meta.json',
        source: JSON.stringify({
          package: 'playwright-core',
          version: asset.version,
          license: 'Apache-2.0',
          bytes: asset.bytes,
          sha256: asset.sha256
        }, null, 2) + '\n'
      })
      this.emitFile({ type: 'asset', fileName: 'assets/pw-injected.LICENSE', source: asset.license })
    }
  }
}
