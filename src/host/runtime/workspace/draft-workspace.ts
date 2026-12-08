/**
 * 受管默认会话工作目录（docs/模块/工作区与项目.md）：无项目、无显式 cwd 的新会话由 Host 分配
 * `<hostRoot>/workspace/draft-<draftId>`，同一目录既作会话 cwd 又作唯一工作区根 —— office_* 的
 * 根内校验随之成立，产物与临时脚本不再散落用户主目录。
 *
 * 事实归属（单写者 = 本服务，只经 SessionManager / SessionStore 调用）：
 * - 目录路径由 draftId 确定性推导，mkdir 幂等；目录存在即「已准备」。先 mkdir 再写记录：
 *   两步之间崩溃，下一次 prepare 按目录事实补写记录，不产生孤儿目录。
 * - 准备记录（`drafts/<draftId>.json`，经 StorageDriver 原子写）只证明「该目录已交付过」。
 *   记录在而目录不在 = 被移走，只报告缺失，不用 mkdir 静默重建空目录冒充原目录（对齐 zcode
 *   `reference/zcode/packages/services/src/project/index.ts:295-298` 的 prepareSession）。记录是可重建的投影：
 *   目录仍存在时损坏记录旁置并留诊断，按目录事实继续；目录也缺失则保留错误，不冒充首次准备。
 * - 「草稿已被哪个会话接管」的真源是会话文档（SessionSummary.cwd 指向本目录），这里不另存一份
 *   权威映射；claim() 只写观测信息，失败不影响接管事实。
 *
 * 边界：不把 homedir 放宽为工作区根；不迁移历史无根会话；删除会话不递归删目录（里面是用户交付物）。
 */
import { lstatSync, mkdirSync, rmdirSync, type Stats } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import { localRealpathSync } from '../../../node/local-path'
import type { StorageDriver } from '../../storage'

/** 准备记录集合（`<root>/drafts/<draftId>.json`）；目录本身在 `<root>/workspace/`，记录与目录内容分开存放 */
export const DRAFT_COLLECTION = 'drafts'

/** 工作目录创建身份仅收小写，避免 Windows 把不同大小写身份映到同一目录；附件草稿合同独立。 */
const DRAFT_ID_PATTERN = /^[a-z0-9_-]{1,100}$/

interface DraftRecord {
  version: 1
  draftId: string
  createdAt: number
  claimed?: { sessionId: string; at: number }
}

export interface PreparedDraft {
  draftId: string
  cwd: string
  /** 本次调用是否新建了目录（调用方据此决定失败时是否撤回） */
  created: boolean
}

/** 草稿身份形状校验（信任边界：draftId 来自 renderer / HTTP / MCP 调用方，拼进目录名前先收窄） */
export function assertDraftId(draftId: string): string {
  if (!DRAFT_ID_PATTERN.test(draftId)) {
    throw new ProtocolError(RpcErrorCode.InvalidParams, '工作目录 draftId 必须是 1–100 位的小写字母、数字、下划线或连字符')
  }
  return draftId
}

const canonicalPath = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)

export class DraftWorkspaceService {
  constructor(
    private readonly storage: StorageDriver,
    private readonly hostRoot: string
  ) {}

  /** 草稿目录的确定性路径（先校验 draftId 形状） */
  pathFor(draftId: string): string {
    return join(this.hostRoot, 'workspace', `draft-${assertDraftId(draftId)}`)
  }

  /** 受管目录不接受 workspace 或草稿段被 junction / symlink 换根；数据根本身沿启动时的本地路径规则。 */
  private workspaceParent(): string {
    const root = localRealpathSync(this.hostRoot)
    const workspace = join(this.hostRoot, 'workspace')
    const info = statOrNull(workspace)
    if (info?.isSymbolicLink()) throw new Error('受管工作目录根不能是符号链接或 junction')
    if (info !== undefined && !info.isDirectory()) throw new Error('受管工作目录根被普通文件占用')
    return join(root, 'workspace')
  }

  /** 对外只返回已核验的真实根，供文件读取与导航的 owner 限定私有域例外每次重查。 */
  assertManagedPath(path: string): string {
    const name = basename(path)
    if (!name.toLowerCase().startsWith('draft-') || canonicalPath(path) !== canonicalPath(this.pathFor(name.slice(6).toLowerCase()))) {
      throw new Error('路径不是 Host 受管草稿工作目录')
    }
    const parent = this.workspaceParent()
    const info = statOrNull(path)
    if (info === undefined) throw new Error(`草稿工作目录不存在或已被移走：${path}`)
    if (info.isSymbolicLink()) throw new Error('草稿工作目录不能是符号链接或 junction')
    if (!info.isDirectory()) throw new Error(`草稿工作目录位置被普通文件占用：${path}`)
    const real = localRealpathSync(path)
    const expected = join(parent, name)
    if (canonicalPath(real) !== canonicalPath(expected)) {
      throw new Error('受管草稿工作目录的真实位置已变化')
    }
    return real
  }

  /** 只查询已经准备的目录，供改选项目后保留原目录入口；不创建目录或补写记录。 */
  preparedPath(draftId: string): { path: string; realPath: string } | undefined {
    const path = this.pathFor(draftId)
    this.workspaceParent()
    if (statOrNull(path) === undefined) {
      if (this.readRecord(draftId) === undefined) return undefined
      throw new Error(`草稿工作目录不存在或已被移走：${path}`)
    }
    return { path, realPath: this.assertManagedPath(path) }
  }

  /**
   * 首次准备 / 幂等复用：
   * - 无记录且目录不存在：reuse=true 报「尚未准备」，否则新建目录并写记录；
   * - 有记录但目录缺失或不是目录：报「已被移走」，绝不重建（reuse 与否都一样 —— 记录证明它交付过）；
   * - 目录已在（含上次写到一半崩溃的情形）：补记录，返回 created=false。
   */
  prepare(draftId: string, options: { reuse?: boolean } = {}): PreparedDraft {
    const cwd = this.pathFor(draftId)
    this.workspaceParent()
    const present = statOrNull(cwd)
    if (present?.isSymbolicLink()) throw new Error('草稿工作目录不能是符号链接或 junction')
    // 记录损坏时只能按仍存在的目录重建投影；目录也丢失则保留坏记录并报错，不能伪装成首次准备。
    const record = this.readRecord(draftId, present?.isDirectory() === true)
    if (record !== undefined && present === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `草稿工作目录不存在或已被移走：${cwd}`)
    }
    if (present !== undefined && !present.isDirectory()) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `草稿工作目录位置被普通文件占用：${cwd}`)
    }
    let created = false
    if (present === undefined) {
      if (options.reuse === true) throw new ProtocolError(RpcErrorCode.InvalidParams, `草稿工作目录尚未准备：${cwd}`)
      try {
        mkdirSync(cwd, { recursive: true })
      } catch (error) {
        throw new Error(`创建草稿工作目录失败（${cwd}）：${error instanceof Error ? error.message : String(error)}`)
      }
      created = true
    }
    this.assertManagedPath(cwd)
    if (record === undefined) {
      try {
        this.storage.put(DRAFT_COLLECTION, draftId, { version: 1, draftId, createdAt: Date.now() } satisfies DraftRecord)
      } catch (error) {
        // 记录没落成就不发布新目录：调用方拿到的是失败，重试会重新准备，不留无主目录
        if (created) {
          try { rmdirSync(cwd) } catch { /* 刚建的空目录删不掉也不盖住原始错误 */ }
        }
        throw error
      }
    }
    return { draftId, cwd, created }
  }

  /** 接管登记（观测信息，供人手查 `drafts/` 目录；接管事实以会话文档为准，写失败只记诊断） */
  claim(draftId: string, sessionId: string): void {
    assertDraftId(draftId)
    try {
      const record = this.readRecord(draftId) ?? { version: 1, draftId, createdAt: Date.now() }
      this.storage.put(DRAFT_COLLECTION, draftId, { ...record, claimed: { sessionId, at: Date.now() } } satisfies DraftRecord)
    } catch (error) {
      process.stderr.write(`[drafts] 草稿接管登记失败（${draftId}）：${error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  /**
   * 撤回本次调用新建、却没能落成会话的目录：只删空目录（非递归，非空即连同记录一起保留），
   * 让调用方的重试重新准备，不留无主目录。
   */
  releaseUnclaimed(prepared: PreparedDraft): void {
    if (!prepared.created) return
    try {
      this.assertManagedPath(prepared.cwd)
      rmdirSync(prepared.cwd)
    } catch {
      return
    }
    try {
      this.storage.delete(DRAFT_COLLECTION, prepared.draftId)
    } catch (error) {
      process.stderr.write(`[drafts] 草稿记录清理失败（${prepared.draftId}）：${error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  /** 准备记录读取：不存在 = undefined；损坏即旁置（.corrupt）并留诊断，按无记录继续（记录是可重建的投影）。draftId 须已校验 */
  private readRecord(draftId: string, recoverFromDirectory = false): DraftRecord | undefined {
    try {
      const doc = this.storage.get(DRAFT_COLLECTION, draftId)
      if (doc === null) return undefined
      if (doc.version !== 1 || doc.draftId !== draftId || typeof doc.createdAt !== 'number' || !Number.isFinite(doc.createdAt)) {
        throw new Error('形状不符（期望草稿准备记录）')
      }
      return doc as unknown as DraftRecord
    } catch (error) {
      if (!recoverFromDirectory) throw new Error(`草稿准备记录无法读取，且无可核验目录供恢复：${error instanceof Error ? error.message : String(error)}`)
      this.storage.quarantine(DRAFT_COLLECTION, draftId)
      process.stderr.write(`[drafts] 草稿准备记录损坏已旁置（${join(this.hostRoot, DRAFT_COLLECTION, `${draftId}.json`)} → .corrupt）: ${error instanceof Error ? error.message : String(error)}\n`)
      return undefined
    }
  }
}

function statOrNull(path: string): Stats | undefined {
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
