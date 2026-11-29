/** 插件生产依赖：状态、离线导入导出与内网镜像。版本切换在下次应用启动生效。 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { unwrapIpcError } from '@/lib/ipc'
import type { RuntimeToolchainStatus } from '@shared/runtime-toolchain'
export function RuntimeToolchainSection() {
  const [status, setStatus] = useState<RuntimeToolchainStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mirror, setMirror] = useState(false)
  const [url, setUrl] = useState('')
  const [sha256, setSha256] = useState('')
  const diagnostic = error ?? status?.diagnostic
  useEffect(() => { let alive = true; void window.cogent.runtimeToolchain.status().then(value => { if (alive) setStatus(value) }, error => { if (alive) setError(unwrapIpcError(error)) }); return () => { alive = false } }, [])
  const run = (operation: () => Promise<unknown>): void => {
    setBusy(true); setError(null)
    void operation().then(() => window.cogent.runtimeToolchain.status()).then(setStatus).catch(error => setError(unwrapIpcError(error))).finally(() => setBusy(false))
  }
  return <section className="my-5 rounded-lg border p-4" aria-label="办公生产环境">
    <div className="text-sm font-medium">办公生产环境</div>
    <p className="my-2 text-xs text-muted-foreground">{status === null ? '正在读取…' : status.source === 'unavailable' ? '尚未装配。请导入离线工具链，或从已核实的内网镜像下载。' : `Node 工具箱：${Object.keys(status.nodePackages).join('、')}；${status.pythonVersion === undefined ? '完整 Python 环境可通过下载或离线包启用' : `Python ${status.pythonVersion}，${Object.keys(status.pythonPackages).length} 个核心依赖`}。`}</p>
    {status?.pendingRestart === true && <p className="mb-2 text-xs">新版本已保存，重启应用后生效；当前任务继续使用原版本。</p>}
    {diagnostic !== undefined && <p role="alert" className="mb-2 text-xs text-destructive">{diagnostic}</p>}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => run(() => window.cogent.runtimeToolchain.importArchive())}>导入离线包</Button>
      <Button variant="outline" size="sm" disabled={busy || status?.source === 'unavailable'} onClick={() => run(() => window.cogent.runtimeToolchain.exportArchive())}>导出离线包</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => setMirror(value => !value)}>内网镜像</Button>
    </div>
    {mirror && <div className="mt-3 flex flex-col gap-2">
      <Input aria-label="工具链镜像 HTTPS 地址" placeholder="工具链离线包的 HTTPS 地址" value={url} onChange={event => setUrl(event.target.value)} />
      <Input aria-label="工具链归档 SHA-256" placeholder="发布方提供的 SHA-256" value={sha256} onChange={event => setSha256(event.target.value.trim())} />
      <Button variant="outline" size="sm" disabled={busy || !url.startsWith('https://') || !/^[a-f0-9]{64}$/.test(sha256)} onClick={() => run(() => window.cogent.runtimeToolchain.download({ url, sha256 }))}>{busy ? '正在处理…' : '下载并校验'}</Button>
    </div>}
  </section>
}
