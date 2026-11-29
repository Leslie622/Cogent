/** 工具链身份绑定依赖锁与入口实现，升级后使用独立 overlay。 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
export async function toolchainIdentity(repo) {
  const names = ['scripts/toolchain.lock.json', 'package-lock.json', 'scripts/prepare-toolchain.mjs', 'scripts/toolchain/entry.cs', 'scripts/toolchain/python-entry.py', 'scripts/toolchain/esm-register.mjs', 'scripts/toolchain/esm-loader.mjs']
  const bytes = await Promise.all(names.map(name => readFile(join(repo, name))))
  return createHash('sha256').update(Buffer.concat(bytes)).digest('hex')
}
