/** Host 单写。派发前原子写入待核对记录，超时、退出和断线均保留原事实。 */
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import { isWorkspaceId } from '../../../protocol'

interface RecordEntry {
  action: string
  run: string
  object: string
  state: 'pending' | 'confirmed' | 'unexecuted' | 'reviewed'
  timestamp: number
}
function valid(value: unknown): value is RecordEntry {
  return !!value && typeof value === 'object' && 'action' in value && isWorkspaceId(value.action) &&
    'object' in value && isWorkspaceId(value.object) && 'run' in value && isWorkspaceId(value.run) &&
    'state' in value && (value.state === 'pending' || value.state === 'confirmed' || value.state === 'unexecuted' || value.state === 'reviewed') &&
    'timestamp' in value && Number.isSafeInteger(value.timestamp)
}

export class ActionLedger {
  private readonly file: string
  private readonly root: string
  constructor(root: string, sessionId: string) {
    this.root = join(root, 'browser-control', 'v1')
    this.file = join(this.root, createHash('sha256').update(sessionId).digest('hex') + '.json')
  }
  private read(): RecordEntry[] {
    if (!existsSync(this.file)) return []
    const data: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
    if (!data || typeof data !== 'object' || !('version' in data) || data.version !== 1 || !('records' in data) ||
        !Array.isArray(data.records) || data.records.length > 1024 || !data.records.every(valid))
      throw new Error('网页动作记录损坏')
    return data.records
  }
  private publish(records: RecordEntry[]) {
    if (records.length > 1024) throw new Error('网页记录已满，请先核对未决操作')
    mkdirSync(this.root, { recursive: true })
    writeAtomicFileSync(this.file, JSON.stringify({ version: 1, records }))
  }
  pending(object: string) {
    return this.read().find(record => record.object === object && record.state === 'pending')
  }
  begin(run: string, object: string) {
    if (!isWorkspaceId(run) || !isWorkspaceId(object)) throw new Error('网页操作身份无效')
    const records = this.read()
    if (records.some(r => r.object === object && r.state === 'pending')) return
    const action = randomUUID()
    const retained = records.filter((r, i) => r.state === 'pending' || i >= records.length - 255)
    this.publish([...retained, { action, object, run, state: 'pending', timestamp: Date.now() }])
    return action
  }
  finish(action: string, state: 'confirmed' | 'unexecuted' | 'reviewed') {
    const records = this.read()
    const record = records.find(r => r.action === action)
    if (!record || record.state !== 'pending') return
    record.state = state
    this.publish(records)
  }
  settle(object: string, action: string): boolean {
    const records = this.read()
    const record = records.find(r => r.action === action && r.object === object)
    if (!record || record.state !== 'pending') return false
    record.state = 'reviewed'
    this.publish(records)
    return true
  }
  remove() {
    if (existsSync(this.file)) unlinkSync(this.file)
  }
}
