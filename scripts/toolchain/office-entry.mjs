/**
 * 极薄随包办公 CLI（bin/cogent-office(.exe) → office-entry.mjs）。
 * 复用 app.asar.unpacked/out/main/office-worker.js 与随包精简无头 LibreOffice/PyUNO + Typst。
 * 专供技能内部脚本（如 xlsx.py recalc、pdf.py convert.office）调用；内置超时、进程树清理与禁止覆写原件守卫。
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const TOOLCHAIN_ROOT = dirname(fileURLToPath(import.meta.url))

function resolveWorkerPath() {
  if (process.env.COGENT_OFFICE_WORKER && existsSync(process.env.COGENT_OFFICE_WORKER)) {
    return process.env.COGENT_OFFICE_WORKER
  }
  const candidates = [
    // 打包态：<app>/resources/runtime/toolchain/<target>/office-entry.mjs -> <app>/resources/app.asar.unpacked/out/main/office-worker.js
    resolve(TOOLCHAIN_ROOT, '../../../app.asar.unpacked/out/main/office-worker.js'),
    // 开发态：<repo>/resources/runtime/toolchain/<target>/office-entry.mjs -> <repo>/out/main/office-worker.js
    resolve(TOOLCHAIN_ROOT, '../../../../out/main/office-worker.js')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('未找到 office-worker.js（请先运行 npm run build 或设置 COGENT_OFFICE_WORKER）')
}

function samePhysicalPath(a, b) {
  const absA = resolve(a)
  const absB = resolve(b)
  const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p)
  if (norm(absA) === norm(absB)) return true
  if (existsSync(absA) && existsSync(absB)) {
    try {
      return norm(realpathSync.native(absA)) === norm(realpathSync.native(absB))
    } catch {
      return false
    }
  }
  return false
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* ignore */ } }
  }
}

function callWorker(op, params, timeoutMs) {
  const workerPath = resolveWorkerPath()
  const fontsDir = process.env.COGENT_OFFICE_FONTS_DIR ?? join(TOOLCHAIN_ROOT, 'fonts')
  const env = {
    ...process.env,
    ...(existsSync(fontsDir) ? { COGENT_OFFICE_FONTS_DIR: fontsDir } : {}),
    COGENT_TYPST: join(TOOLCHAIN_ROOT, 'engines/typst', process.platform === 'win32' ? 'typst.exe' : 'typst'),
    COGENT_LIBREOFFICE_ROOT: join(TOOLCHAIN_ROOT, 'engines/libreoffice')
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [workerPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32'
    })
    const id = randomUUID()
    let settled = false
    let stderr = ''
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      killTree(child)
      fn(value)
    }
    const onSignal = () => finish(rejectPromise, new Error('cogent-office 收到中断信号，已终止引擎子进程'))
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    const timer = setTimeout(() => {
      finish(rejectPromise, new Error(`cogent-office ${op} 超时（${timeoutMs} ms）`))
    }, timeoutMs)

    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', error => finish(rejectPromise, error))
    child.on('exit', (code, signal) => {
      if (!settled) {
        finish(rejectPromise, new Error(`office-worker 异常退出（code=${String(code)}, signal=${String(signal)}）${stderr ? `\n${stderr.trim()}` : ''}`))
      }
    })

    const rl = createInterface({ input: child.stdout })
    rl.on('line', line => {
      let frame
      try { frame = JSON.parse(line) } catch { return }
      if (frame?.id !== id) return
      if (frame.ok) finish(resolvePromise, frame.result)
      else finish(rejectPromise, new Error(`${frame.error?.code ?? 'OFFICE_ERROR'}: ${frame.error?.message ?? '未知错误'}`))
    })

    child.stdin.write(`${JSON.stringify({ id, op, params })}\n`)
  })
}

function readFlag(args, name) {
  const idx = args.indexOf(name)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

function parseInputFile(rawPath) {
  if (!rawPath) throw new Error('缺少输入文件路径')
  const abs = resolve(rawPath)
  if (!existsSync(abs)) throw new Error(`输入文件不存在：${abs}`)
  const format = extname(abs).slice(1).toLowerCase()
  if (!format) throw new Error(`输入文件缺少扩展名：${abs}`)
  return { path: realpathSync.native(abs), format }
}

function parsePages(raw) {
  if (!raw) return undefined
  const pages = []
  for (const part of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(part)
    if (range) {
      const start = Number(range[1]), end = Number(range[2])
      if (start < 1 || end < start) throw new Error(`非法页码范围：${part}`)
      for (let p = start; p <= end; p++) pages.push(p)
    } else if (/^\d+$/.test(part) && Number(part) >= 1) {
      pages.push(Number(part))
    } else {
      throw new Error(`非法页码：${part}`)
    }
  }
  return [...new Set(pages)].sort((a, b) => a - b)
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const timeoutMs = Number(readFlag(rest, '--timeout') ?? '180000')
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) throw new Error('非法 --timeout 参数')

  if (!command || command === '--help' || command === '-h') {
    console.log([
      'Usage: cogent-office <capabilities|compile|convert|render|recalculate> [options]',
      '  cogent-office compile <input.typ> --output <output.pdf> [--timeout <ms>]',
      '  cogent-office update-fields <input.docx|xlsx|pptx> --output <new-file> [--timeout <ms>]',
      '  cogent-office capabilities | --version',
      '  cogent-office convert <input> --to <format> --output <outputPath> [--timeout <ms>]',
      '  cogent-office render <input> --output-dir <dir> [--pages 1,2-4] [--sheet <name>] [--range <A1:D20>] [--dpi <num>] [--timeout <ms>]',
      '  cogent-office recalculate <input> --output <outputPath> [--timeout <ms>]'
    ].join('\n'))
    return
  }

  if (command === '--version' || command === 'capabilities') {
    const result = await callWorker('capabilities', {}, timeoutMs)
    console.log(JSON.stringify({ ok: true, cli: 'cogent-office', ...result }))
    return
  }

  if (command === 'convert' || command === 'compile') {
    const input = parseInputFile(rest[0])
    const targetFormat = command === 'compile' ? 'pdf' : (readFlag(rest, '--to') ?? readFlag(rest, '-f') ?? '').toLowerCase()
    const output = readFlag(rest, '--output') ?? readFlag(rest, '-o')
    if (!targetFormat) throw new Error('convert 需要 --to <format>')
    if (!output) throw new Error('convert 需要 --output <outputPath>（禁止原地覆写原件）')
    if (samePhysicalPath(input.path, output)) throw new Error('禁止原地覆写输入原件，请指定新的 --output 路径')
    const workDir = mkdtempSync(join(tmpdir(), 'cogent-office-convert-'))
    try {
      const result = await callWorker('convert', { input, targetFormat, outputDir: workDir }, timeoutMs)
      const produced = result.files?.[0]?.path
      if (!produced) throw new Error('office-worker convert 未返回输出文件')
      const dest = resolve(output)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(produced, dest)
      console.log(JSON.stringify({ ok: true, operation: 'convert', input: input.path, output: dest, format: targetFormat, backend: result.backend, warnings: result.warnings }))
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
    return
  }

  if (command === 'recalculate' || command === 'update-fields') {
    const input = parseInputFile(rest[0])
    const output = readFlag(rest, '--output') ?? readFlag(rest, '-o')
    if (!output) throw new Error('recalculate 需要 --output <outputPath>（禁止原地覆写原件）')
    if (samePhysicalPath(input.path, output)) throw new Error('禁止原地覆写输入原件，请指定新的 --output 路径')
    const workDir = mkdtempSync(join(tmpdir(), 'cogent-office-recalc-'))
    try {
      const result = await callWorker(command === 'update-fields' ? 'update_fields' : 'recalculate', { input, outputDir: workDir }, timeoutMs)
      const produced = result.files?.[0]?.path
      if (!produced) throw new Error('office-worker recalculate 未返回输出文件')
      const dest = resolve(output)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(produced, dest)
      console.log(JSON.stringify({ ok: true, operation: 'recalculate', input: input.path, output: dest, format: input.format, backend: result.backend, warnings: result.warnings }))
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
    return
  }

  if (command === 'render') {
    const input = parseInputFile(rest[0])
    const outputDir = readFlag(rest, '--output-dir') ?? readFlag(rest, '-o')
    if (!outputDir) throw new Error('render 需要 --output-dir <dir>')
    const destDir = resolve(outputDir)
    mkdirSync(destDir, { recursive: true })
    const pages = parsePages(readFlag(rest, '--pages'))
    const sheet = readFlag(rest, '--sheet')
    const range = readFlag(rest, '--range')
    const dpiRaw = readFlag(rest, '--dpi')
    const dpi = dpiRaw ? Number(dpiRaw) : undefined
    const options = {
      ...(pages ? { pages } : {}),
      ...(dpi && Number.isFinite(dpi) ? { scale: dpi / 96 } : {})
    }
    const result = await callWorker('render', { input, outputDir: destDir, options }, timeoutMs)
    console.log(JSON.stringify({ ok: true, operation: 'render', input: input.path, outputDir: destDir, ...result }))
    return
  }

  throw new Error(`未知子命令：${command}`)
}

main().catch(error => {
  console.error(`[cogent-office] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
