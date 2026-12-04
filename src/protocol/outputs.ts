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

export interface OutputItem {
  outputId: string
  sourcePath: string
  realPath: string
  name: string
  note?: string
  size: number
  confirmedAt: number
  copy: { status: 'saved'; relativePath: string; sha256: string } | { status: 'source-only'; reason: string }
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
