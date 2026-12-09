/** Typst 源稿定稿：私有单文件根、固定随包字体、空本地包目录和失败即停的离线代理。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { OfficeJobResult } from '../engine'
import { OfficeEngineError, OFFICE_LIMITS } from '../input'
import { runOfficeProcess } from './process'

export function typstAvailable(): boolean { return !!process.env.COGENT_TYPST && existsSync(process.env.COGENT_TYPST) }
export async function compileTypst(bytes: Buffer, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult> {
  const command = process.env.COGENT_TYPST, fonts = process.env.COGENT_OFFICE_FONTS_DIR
  if (!command || !typstAvailable() || !fonts || !existsSync(fonts)) throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', '随包 Typst 或字体尚未就绪')
  const root = mkdtempSync(join(tmpdir(), 'cogent-typst-'))
  mkdirSync(outputDir, { recursive: true })
  try {
    const input = join(root, 'main.typ'), output = join(outputDir, 'compiled.pdf'), packages = join(root, 'packages')
    writeFileSync(input, bytes); mkdirSync(packages)
    await runOfficeProcess(command, ['compile', '--root', root, '--font-path', fonts, '--ignore-system-fonts', '--ignore-embedded-fonts', '--package-path', packages, '--package-cache-path', packages, '--creation-timestamp', '0', '--jobs', '2', input, output], { signal, env: { HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' } })
    const size = statSync(output).size
    if (size > OFFICE_LIMITS.inputBytes || readFileSync(output).subarray(0, 5).toString() !== '%PDF-') throw new OfficeEngineError('OFFICE_LIMIT', 'Typst PDF 输出无效或超限')
    return { outputDir, files: [{ path: output, relPath: 'compiled.pdf', bytes: size, mime: 'application/pdf' }], backend: 'typst', warnings: [], details: { offline: true, systemFonts: false, packages: 'bundled-core-only' } }
  } finally { rmSync(root, { recursive: true, force: true }) }
}
