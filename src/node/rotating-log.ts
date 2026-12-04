/** 诊断/审计JSONL有界轮转；单写者调用，文件权限不继承宽松默认值。 */
import { appendFileSync, existsSync, renameSync, rmSync, statSync } from 'node:fs'

export function appendRotatingLog(path: string, value: object, maxBytes = 5 * 1024 * 1024, backups = 3): void {
  const text = JSON.stringify(value) + '\n'
  const bytes = Buffer.byteLength(text)
  if (bytes > maxBytes) throw new Error('审计单条记录超过日志预算')
  if (existsSync(path) && statSync(path).size + bytes > maxBytes) {
    for (let index = backups; index >= 1; index--) {
      const target = `${path}.${index}`, source = index === 1 ? path : `${path}.${index - 1}`
      if (index === backups) rmSync(target, { force: true })
      if (existsSync(source)) renameSync(source, target)
    }
  }
  appendFileSync(path, text, { mode: 0o600 })
}
