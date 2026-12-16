/**
 * API Key 字段（2026-11-10 从 ModelsSection.tsx 拆出）：自定义与内置 provider
 * 详情共用的密钥输入件。key 走 credentials 域单独通道（不走 saveProviders）：
 * 写 setApiKey / 读 getApiKey（全量回显），状态位走 listApiKeys（经 store 的
 * refreshKeys 同步给左侧清单状态点）。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { IconEye, IconEyeOff } from '@tabler/icons-react'
import { SettingsAction } from '@/features/settings/SettingsAction'
import { Input } from '@/components/ui/input'
import { useEngineStore } from '@/stores/engine'
import { FIELD_GAP, FIELD_LABEL } from './models-recipes'
import { unwrapIpcError } from '@/lib/ipc'

/** API Key 字段：全量回显存量 key（挂载即经 credentials:get 拉入），默认密文态、
    点眼睛看明文 —— 眼睛钮 mousedown 不抢焦点，查看不打断输入。失焦/Enter 提交
    有变化的值，清空后提交 = 写空串 = 清除（credentials 链路 has() 按非空判定）。
    已配置 key 时标签行挂「清除」次要动作：走 removeApiKey 通道（壳侧落盘移除 +
    引擎内存表移除，env.d 注释定调的"清 key 正路"），比写空串多删一条落盘记录 */
export function ApiKeyField({ providerId }: { providerId: string }) {
  const [value, setValue] = useState('')
  const [committed, setCommitted] = useState('')
  const [show, setShow] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const identity = useId(), version = useRef(0), saved = useRef('')
  const saveApiKey = useEngineStore((s) => s.saveApiKey)

  useEffect(() => {
    let current = true
    const at = ++version.current; setError(null); setValue(''); setCommitted(''); saved.current = ''
    void window.cogent.getApiKey(providerId).then((apiKey) => {
      if (!current || version.current !== at) return
      setValue(apiKey)
      setCommitted(apiKey)
      saved.current = apiKey
    }, error => { if (current && version.current === at) setError(unwrapIpcError(error)) })
    return () => { current = false; version.current++ }
  }, [providerId])

  const commit = async () => {
    const key = value.trim()
    if (key === committed) return
    const at = ++version.current
    try { await saveApiKey(providerId, key); if (version.current === at) { saved.current = key; setCommitted(key); setError(null) } }
    catch (error) { if (version.current === at) { setValue(saved.current); setCommitted(saved.current); setError(unwrapIpcError(error)) } }
  }

  /** 清除（仅已配置 key 时出现）：清空显示与提交基线 → removeApiKey 删记录 →
      刷状态位（左栏状态点随之下线）。不动 commit 路径 */
  const clear = async () => {
    const at = ++version.current
    try { await saveApiKey(providerId, null); if (version.current === at) { saved.current = ''; setValue(''); setCommitted(''); setError(null) } }
    catch (error) { if (version.current === at) setError(unwrapIpcError(error)) }
  }

  return (
    <div className={FIELD_GAP}>
      <div className="flex items-center justify-between">
        <label htmlFor={identity} className={FIELD_LABEL}>API Key</label>
        {committed !== '' && (
          <SettingsAction
            onClick={() => void clear()}
          >
            清除
          </SettingsAction>
        )}
      </div>
      <div className="relative mt-1.5">
        <Input
          id={identity}
          type={show ? 'text' : 'password'}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => event.key === 'Enter' && void commit()}
          placeholder="输入 API Key"
          className="rounded-lg pr-9 text-sm"
          autoComplete="off"
        />
        <SettingsAction icon
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setShow((v) => !v)}
          aria-label={show ? '隐藏 Key' : '显示 Key'}
          className="absolute top-1/2 right-1 -translate-y-1/2"
        >
          {show ? <IconEyeOff className="size-4" /> : <IconEye className="size-4" />}
        </SettingsAction>
      </div>
      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  )
}
