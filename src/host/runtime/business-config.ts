/** Host 独占的业务配置：启动恢复、旧默认迁移、候选构造成功后写盘再发布。 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { SessionDefaults } from '../../shared/host-config'
import type { ProvidersCustomSyncParams } from '../../protocol'
import { writeAtomicFileSync } from '../../node/atomic-file'
import { preserveCorruptFile } from '../../node/corrupt-file'

import { providersSchema, defaultsSchema } from '../../shared/provider-schema'
export { providersSchema, defaultsSchema, defaultsPatchSchema } from '../../shared/provider-schema'

export class BusinessConfig {
  defaults: SessionDefaults
  providers: ProvidersCustomSyncParams
  constructor(private root: string) {
    this.defaults = this.read('session-defaults.json', defaultsSchema) ?? this.migrateDefaults()
    this.providers = this.read('custom-providers.json', providersSchema) ?? { providers: [], overrides: [] }
  }
  private read<T>(name: string, schema: z.ZodType<T>): T | undefined {
    const path = join(this.root, name)
    if (!existsSync(path)) return undefined
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const file = z.object({ version: z.literal(1) }).passthrough().parse(raw)
      return schema.parse(file)
    } catch (cause) {
      if (cause instanceof SyntaxError || cause instanceof z.ZodError) preserveCorruptFile(path)
      throw new Error(`业务配置读取失败（${path}），原件与损坏旁置已保留: ${String(cause)}`, { cause })
    }
  }
  private migrateDefaults(): SessionDefaults {
    const legacy = this.read('settings.json', z.object({ defaultPermissionMode: z.enum(['ask', 'auto']).optional() }))
    const value: SessionDefaults = { defaultPermissionMode: legacy?.defaultPermissionMode ?? 'ask' }
    this.write('session-defaults.json', value)
    return value
  }
  private write(name: string, value: object): void {
    mkdirSync(this.root, { recursive: true })
    writeAtomicFileSync(join(this.root, name), JSON.stringify({ version: 1, ...value }, null, 2))
  }
  setDefaults(patch: Partial<SessionDefaults>): SessionDefaults {
    // 局部更新保留未传字段，防止只提交 defaultPermissionMode 时重置 nativeWebEnabled。
    const next: SessionDefaults = {
      defaultPermissionMode: patch.defaultPermissionMode ?? this.defaults.defaultPermissionMode,
      ...(patch.nativeWebEnabled !== undefined
        ? { nativeWebEnabled: patch.nativeWebEnabled }
        : this.defaults.nativeWebEnabled !== undefined
          ? { nativeWebEnabled: this.defaults.nativeWebEnabled }
          : {})
    }
    this.write('session-defaults.json', next)
    this.defaults = next
    return { ...next }
  }
  setProviders(value: ProvidersCustomSyncParams, prepare: () => () => number): number {
    const commit = prepare()
    this.write('custom-providers.json', value)
    this.providers = value
    try { return commit() } catch (cause) { throw new Error(`供应商已保存，应用到引擎失败: ${String(cause)}`, { cause }) }
  }
}
