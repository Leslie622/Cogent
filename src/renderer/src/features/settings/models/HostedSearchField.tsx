/** 内置与自定义供应商共用。此处只改凭据授权，避免全量保存模型时覆盖刚撤销的授权。 */
import { useId, useState } from 'react'
import { DEEPSEEK_SEARCH_PROVIDER_ID, isOfficialDeepSeekBaseUrl } from '@shared/models/hosted-search'
import { Switch } from '@/components/ui/switch'
import { unwrapIpcError } from '@/lib/ipc'
import { useEngineStore } from '@/stores/engine'
import { FIELD_GAP, FIELD_LABEL } from './models-recipes'

export function HostedSearchField({ providerId, baseUrl, api }: { providerId: string; baseUrl: string; api: string }) {
  const id = useId()
  const credential = useEngineStore((s) => s.credentialStatus[providerId])
  const nativeWeb = useEngineStore((s) => s.nativeWebEnabled)
  const save = useEngineStore((s) => s.setHostedSearch)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const authorized = credential?.hostedSearch === DEEPSEEK_SEARCH_PROVIDER_ID
  const official = isOfficialDeepSeekBaseUrl(baseUrl, api)
  if (!official && !authorized && providerId !== 'deepseek') return null

  const toggle = async (enabled: boolean) => {
    if (!credential?.revision) return
    setSaving(true)
    setError(undefined)
    try { await save(providerId, credential.revision, enabled) }
    catch (cause) { setError(unwrapIpcError(cause)) }
    finally { setSaving(false) }
  }

  return (
    <div className={FIELD_GAP}>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <label htmlFor={id} className={FIELD_LABEL}>允许托管搜索</label>
          <p className="text-xs text-muted-foreground">
            使用当前 API Key 向 DeepSeek 官方服务单独发送查询，按模型 Token 计费，不按次收费。更换 Key 后需重新授权。
          </p>
          {!official ? (
            <p className="text-xs text-muted-foreground">当前地址或协议与 DeepSeek 官方接口不匹配，搜索已停用。</p>
          ) : !credential?.keyConfigured ? (
            <p className="text-xs text-muted-foreground">请先保存 API Key。</p>
          ) : !nativeWeb && (
            <p className="text-xs text-muted-foreground">需同时开启「常规」中的「允许原生联网」。</p>
          )}
        </div>
        <Switch id={id} checked={authorized} disabled={saving || !credential?.revision || (!official && !authorized)}
          onCheckedChange={(enabled) => void toggle(enabled)} />
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  )
}
