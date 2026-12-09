/** outputs领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { FileDescriptor } from './files'

export interface OutputTarget {
  sessionId: string
  turnId: string
  revision: number
  outputId: string
  version: 'delivery' | 'current'
}

export interface OutputDeclaration { path: string; note?: string }

/** 终审状态由 Host 检查器与受管审阅记录建立，交付 ready 本身不代表质量通过。 */
export interface OutputOfficeCheck {
  name: string
  status: 'pass' | 'fail' | 'unverified' | 'not-applicable'
  required: boolean
  reason?: string
}

export interface OutputOfficeEvidence {
  evidenceId: string
  kind: string
  name: string
  size: number
  relativePath: string
  sha256: string
}

export interface OutputOfficeCertification {
  candidateId: string
  members: string[]
  checks: OutputOfficeCheck[]
  engine: { id: string; version: string; fontIdentity?: string }
  evidence: OutputOfficeEvidence[]
}

export interface OutputItem {
  outputId: string
  sourcePath: string
  realPath: string
  name: string
  note?: string
  size: number
  confirmedAt: number
  copy: { status: 'saved'; relativePath: string; sha256: string } | { status: 'source-only'; reason: string }
  office?: OutputOfficeCertification
  warning?: string
}

export type OutputOutcome = 'completed' | 'aborted' | 'error'

export interface TurnOutputs {
  version: 1
  sessionId: string
  turnId: string
  revision: number
  state: 'running' | 'finalizing' | 'ready' | 'interrupted'
  declared: boolean
  active: OutputItem[]
  published: OutputItem[]
  outcome?: OutputOutcome
  warning?: string
}

export interface OutputMethods {
  'outputs.get': { params: { sessionId: string; turnId?: string }; result: TurnOutputs[] }
  'outputs.resolve': { params: OutputTarget; result: FileDescriptor }
}
