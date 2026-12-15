/** 完整无头 LibreOffice/PyUNO 统一后端：从唯一真源字体表注入替换、托管常驻守护实例与失败自恢复。 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DOMParser } from '@xmldom/xmldom'
import fontRolesSpec from '../../../../shared/office-font-roles.json' with { type: 'json' }
import type { OfficeFormat, OfficeJobResult } from '../engine'
import { OfficeEngineError, OFFICE_LIMITS } from '../input'
import { readOfficeXml } from '../archive'
import { subprocessEnvironment } from '../../../../node/subprocess-environment'
import { UNO_SCRIPT } from './uno-script'

let cachedSystemInstallation: { program: string; python: string; pythonPath?: string } | null | undefined

export function resolveFullOfficeInstallation(): { program: string; python: string; pythonPath?: string } | undefined {
  const root = process.env.COGENT_LIBREOFFICE_ROOT
  if (root !== undefined) {
    if (!root) return undefined
    const program = join(root, 'program')
    const python = join(program, process.platform === 'win32' ? 'python.exe' : 'python')
    return existsSync(python) && existsSync(join(program, 'uno.py')) ? { program, python } : undefined
  }
  if (process.platform !== 'linux') return undefined
  if (cachedSystemInstallation !== undefined) return cachedSystemInstallation ?? undefined
  const systemPython = '/usr/bin/python3'
  if (existsSync(systemPython)) {
    for (const program of ['/usr/lib/libreoffice/program', '/usr/lib64/libreoffice/program']) {
      if (!existsSync(join(program, 'soffice'))) continue
      const env = { ...subprocessEnvironment(process.env), PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: program }
      const probe = spawnSync(systemPython, ['-c', 'import uno'], { env, encoding: 'utf8', timeout: 5000 })
      if (probe.status === 0) {
        cachedSystemInstallation = { program, python: systemPython, pythonPath: program }
        return cachedSystemInstallation
      }
    }
  }
  cachedSystemInstallation = null
  return undefined
}

export function fullOfficeProgram(): string | undefined {
  return resolveFullOfficeInstallation()?.program
}

/** 唯一真源：从 src/shared/office-font-roles.json 投影 LibreOffice 字体替换表。 */
export function libreOfficeFontAliases(): Record<string, string> {
  const roles = fontRolesSpec.roles as Record<string, { family?: string } | undefined>
  const resolved: Record<string, string> = {}
  for (const [original, roleName] of Object.entries(fontRolesSpec.aliases)) {
    const family = roles[roleName]?.family
    if (family) resolved[original] = family
  }
  return resolved
}

export function libreOfficeFontAliasesDigest(): string {
  return createHash('sha256').update(JSON.stringify(libreOfficeFontAliases())).digest('hex')
}

/** 不让受控域刷新隐式执行外部数据源；普通超链接不触发数据更新，可保留。 */
export function rejectActiveOfficeLinks(bytes: Buffer): void {
  const entries = readOfficeXml(bytes)
  for (const [name, entry] of Object.entries(entries)) {
    const xml = new TextDecoder().decode(entry)
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new OfficeEngineError('OFFICE_UNSUPPORTED', '完整引擎不接受实体/DTD声明')
    const document = new DOMParser({ onError: () => { throw new OfficeEngineError('OFFICE_CORRUPT', `办公XML格式错误：${name}`) } }).parseFromString(xml, 'application/xml')
    const nodes = Array.from(document.getElementsByTagName('*'))
    const externalData = nodes.some(node => node.localName === 'Relationship' && node.getAttribute('TargetMode')?.toLowerCase() === 'external' && !node.getAttribute('Type')?.endsWith('/hyperlink'))
    const activeNode = nodes.some(node => /^(ddeLink|externalLink|dataConnection|oleObject|control)$/i.test(node.localName ?? ''))
    const fields: string[] = [], orphan: string[] = [], stack: Array<{ parts: string[]; reading: boolean }> = []
    for (const node of nodes) {
      const attribute = (local: string) => Array.from(node.attributes).find(item => item.localName === local)?.value
      if (node.localName === 'fldSimple') fields.push(attribute('instr') ?? '')
      else if (node.localName === 'fldChar') {
        const type = attribute('fldCharType')
        if (type === 'begin') stack.push({ parts: [], reading: true })
        else if (type === 'separate' && stack.length) stack[stack.length - 1].reading = false
        else if (type === 'end' && stack.length) fields.push(stack.pop()!.parts.join(''))
      } else if (node.localName === 'instrText') {
        const field = stack.at(-1)
        if (!field) orphan.push(node.textContent ?? '')
        else if (field.reading) field.parts.push(node.textContent ?? '')
      }
    }
    fields.push(orphan.join(''), ...stack.map(field => field.parts.join('')))
    // 只核字段命令；正常HYPERLINK参数中的/link或/database并非外部数据指令。
    if (externalData || activeNode || fields.some(field => /^\s*(?:DDE|DDEAUTO|INCLUDETEXT|INCLUDEPICTURE|LINK|DATABASE)\b/i.test(field)) || /^xl\/(?:externalLinks|connections|queryTables)/i.test(name) || /(?:vbaProject|activeX)/i.test(name)) {
      throw new OfficeEngineError('OFFICE_UNSUPPORTED', `受控完整引擎不刷新外部数据源：${name}`)
    }
  }
}

interface UnoPending {
  resolve: (result: Record<string, unknown>) => void
  reject: (error: Error) => void
}

function killDaemonTree(child: ChildProcess | undefined, sofficePid: number | undefined): void {
  if (child?.pid !== undefined) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => { try { child.kill() } catch { /* ignore */ } })
    } else {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      if (sofficePid !== undefined && sofficePid > 0) {
        const pid = sofficePid
        const t = setTimeout(() => { try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ } }, 1500)
        t.unref()
      }
      const fallback = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 1500)
      fallback.unref()
    }
  } else if (sofficePid !== undefined && sofficePid > 0) {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(sofficePid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {})
    else { try { process.kill(sofficePid, 'SIGKILL') } catch { /* ignore */ } }
  }
}

/** 单个常驻无头 LibreOffice/PyUNO 守护会话：串行复用同一热实例，取消/超时强杀整棵子树，空闲与退场回收。 */
export class ResidentUnoSession {
  private proc?: ChildProcess
  private sofficePid?: number
  private readyPromise?: Promise<void>
  private readyConfigKey?: string
  private readonly pending = new Map<string, UnoPending>()
  private stderr = ''
  private queue: Promise<void> = Promise.resolve()
  private disposed = false

  private configSignature(program: string, fonts: string | undefined): string {
    return `${program}\0${fonts ?? ''}\0${libreOfficeFontAliasesDigest()}`
  }

  private async ensureDaemon(program: string, fonts: string | undefined, signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw new OfficeEngineError('OFFICE_BACKEND_REQUIRED', '办公守护会话已关闭')
    const key = this.configSignature(program, fonts)
    if (this.proc !== undefined && this.proc.exitCode === null && !this.proc.killed && this.readyConfigKey === key && this.readyPromise !== undefined) {
      await raceSignal(this.readyPromise, signal)
      return
    }
    await this.killAndReset('配置变更或旧实例退出')
    this.stderr = ''
    const installation = resolveFullOfficeInstallation()
    const python = installation?.python ?? join(program, process.platform === 'win32' ? 'python.exe' : 'python')
    const env = {
      ...subprocessEnvironment(process.env),
      ...(installation?.pythonPath !== undefined ? { PYTHONPATH: installation.pythonPath } : {}),
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONNOUSERSITE: '1',
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: ''
    }
    const child = spawn(python, ['-u', '-c', UNO_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: false, env })
    this.proc = child
    this.sofficePid = undefined
    this.readyConfigKey = key

    let markReady!: () => void
    let failReady!: (error: Error) => void
    const readyPromise = new Promise<void>((resolve, reject) => { markReady = resolve; failReady = reject })
    this.readyPromise = readyPromise

    child.stderr.on('data', (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-16_000) })
    const rejectAll = (error: Error): void => {
      failReady(error)
      for (const [id, waiter] of this.pending) {
        this.pending.delete(id)
        waiter.reject(error)
      }
      if (this.proc === child) {
        this.proc = undefined
        this.readyPromise = undefined
        this.sofficePid = undefined
      }
    }
    child.stdin.on('error', error => rejectAll(error instanceof Error ? error : new Error(String(error))))
    child.once('error', error => rejectAll(error instanceof Error ? error : new Error(String(error))))
    child.once('close', code => {
      const detail = this.stderr.trim()
      rejectAll(new OfficeEngineError('OFFICE_CORRUPT', `LibreOffice UNO 守护异常退出 (${String(code)})${detail ? `：${detail}` : ''}`))
    })

    const rl = createInterface({ input: child.stdout })
    rl.on('line', line => {
      let frame: { op?: string; ok?: boolean; id?: string; sofficePid?: number; result?: Record<string, unknown>; error?: { code?: string; message?: string } }
      try { frame = JSON.parse(line) as typeof frame } catch { return }
      if (frame.op === 'init') {
        if (typeof frame.sofficePid === 'number') this.sofficePid = frame.sofficePid
        if (frame.ok === true) markReady()
        else failReady(new OfficeEngineError('OFFICE_CORRUPT', 'LibreOffice UNO 守护初始化失败'))
        return
      }
      if (typeof frame.id === 'string') {
        const waiter = this.pending.get(frame.id)
        if (waiter === undefined) return
        this.pending.delete(frame.id)
        if (frame.ok === true) waiter.resolve(frame.result ?? {})
        else {
          const code = frame.error?.code === 'pagination_unresolved' ? 'pagination_unresolved' : 'OFFICE_CORRUPT'
          waiter.reject(new OfficeEngineError(code, frame.error?.message ?? 'LibreOffice 转换失败'))
        }
      }
    })

    child.stdin.write(`${JSON.stringify({ op: 'init', program, fonts, aliases: libreOfficeFontAliases() })}\n`)
    await raceSignal(readyPromise, signal)
  }

  private async killAndReset(reason: string): Promise<void> {
    const child = this.proc
    const pid = this.sofficePid
    this.proc = undefined
    this.sofficePid = undefined
    this.readyPromise = undefined
    this.readyConfigKey = undefined
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id)
      waiter.reject(new OfficeEngineError('OFFICE_CORRUPT', reason))
    }
    if (child !== undefined && child.exitCode === null) {
      await new Promise<void>(resolve => {
        const done = () => resolve()
        child.once('close', done)
        killDaemonTree(child, pid)
        const guard = setTimeout(done, 4000)
        guard.unref()
      })
    }
  }

  run(input: string, output: string, target: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const program = fullOfficeProgram()
    if (!program) return Promise.reject(new OfficeEngineError('OFFICE_BACKEND_REQUIRED', '随包完整 LibreOffice/PyUNO 尚未就绪'))
    const task = async (): Promise<Record<string, unknown>> => {
      const jobSignal = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal === undefined ? [] : [signal])])
      jobSignal.throwIfAborted()
      await this.ensureDaemon(program, process.env.COGENT_OFFICE_FONTS_DIR, jobSignal)
      const child = this.proc
      if (child === undefined || child.exitCode !== null || child.stdin === null) throw new OfficeEngineError('OFFICE_CORRUPT', 'LibreOffice UNO 守护未运行')
      const stdin = child.stdin
      const id = randomUUID()
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        let settled = false
        const cleanup = () => jobSignal.removeEventListener('abort', onAbort)
        const onAbort = () => {
          if (settled) return
          settled = true
          this.pending.delete(id)
          cleanup()
          const err = jobSignal.reason instanceof Error ? jobSignal.reason : new Error('办公原生进程已取消')
          void this.killAndReset(err.message).finally(() => reject(err))
        }
        jobSignal.addEventListener('abort', onAbort, { once: true })
        if (jobSignal.aborted) { onAbort(); return }
        this.pending.set(id, {
          resolve: res => { if (!settled) { settled = true; cleanup(); resolve(res) } },
          reject: err => { if (!settled) { settled = true; cleanup(); reject(err) } }
        })
        try {
          stdin.write(`${JSON.stringify({ id, input, output, target })}\n`)
        } catch (err) {
          this.pending.delete(id)
          cleanup()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    }
    const chained = this.queue.then(task, task)
    this.queue = chained.then(() => undefined, () => undefined)
    return chained
  }

  async convert(bytes: Buffer, source: OfficeFormat, target: string, outputDir: string, signal?: AbortSignal, op: 'convert' | 'recalculate' | 'update_fields' = 'convert'): Promise<OfficeJobResult> {
    if (source === 'pdf' || !/^(pdf|docx|odt|xlsx|ods|pptx|odp|csv|txt)$/.test(target)) throw new OfficeEngineError('OFFICE_UNSUPPORTED', '完整引擎当前不支持此转换边')
    rejectActiveOfficeLinks(bytes)
    mkdirSync(outputDir, { recursive: true })
    const temporary = mkdtempSync(join(tmpdir(), 'cogent-full-office-'))
    try {
      const input = join(temporary, `input.${source}`)
      const fileName = op === 'recalculate' ? 'recalculated.xlsx' : op === 'update_fields' ? `updated.${target}` : `converted.${target}`
      const output = join(outputDir, fileName)
      writeFileSync(input, bytes)
      const details = await this.run(input, output, target, signal)
      const size = statSync(output).size
      if (size > OFFICE_LIMITS.inputBytes) throw new OfficeEngineError('OFFICE_LIMIT', '完整办公引擎输出超限')
      if (target === 'pdf' && readFileSync(output).subarray(0, 5).toString() !== '%PDF-') throw new OfficeEngineError('OFFICE_CORRUPT', '完整办公引擎未产生 PDF')
      return {
        outputDir,
        files: [{ path: output, relPath: fileName, bytes: size, mime: target === 'pdf' ? 'application/pdf' : 'application/octet-stream' }],
        backend: 'libreoffice-uno',
        warnings: ['保存往返可能规范化 OOXML；复杂保护部件须另行比对。'],
        details
      }
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const child = this.proc
    const stdin = child?.stdin
    if (child === undefined || child.exitCode !== null || stdin == null) return
    await new Promise<void>(resolve => {
      let finished = false
      const done = () => { if (!finished) { finished = true; resolve() } }
      child.once('close', done)
      try { stdin.end(`${JSON.stringify({ id: randomUUID(), op: 'shutdown' })}\n`) } catch { /* ignore */ }
      const force = setTimeout(() => { void this.killAndReset('UNO 守护退场强杀').finally(done) }, 2500)
      force.unref()
    })
  }
}

async function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return await promise
  signal.throwIfAborted()
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('办公原生进程已取消'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      val => { signal.removeEventListener('abort', onAbort); resolve(val) },
      err => { signal.removeEventListener('abort', onAbort); reject(err instanceof Error ? err : new Error(String(err))) }
    )
  })
}

/** 一次性便捷调用：执行完成立即关闭，防止独立脚本或单测遗留常驻进程。 */
export async function fullOfficeConvert(bytes: Buffer, source: OfficeFormat, target: string, outputDir: string, signal?: AbortSignal): Promise<OfficeJobResult> {
  const session = new ResidentUnoSession()
  try {
    return await session.convert(bytes, source, target, outputDir, signal)
  } finally {
    await session.dispose()
  }
}
