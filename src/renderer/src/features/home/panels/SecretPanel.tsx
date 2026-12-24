/**
 * 私密凭据请求卡（docs/计划/通用凭据请求.md）：request_secret 挂起时替换输入区。
 * - 明文只存在本组件的受控输入 state（不进 chat store / 事件 / 日志）；提交后立即清空；
 * - 默认掩码输入与显隐切换（多字段可设 secret:false 显示用户名等非敏感字段）；
 * - 拒绝 / 保存都走桌面专属 IPC secret:respond，保存失败保留卡片并可重试。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { IconEye, IconEyeOff, IconInfoCircle, IconKey } from '@tabler/icons-react'
import { parseSecretRequestUrl } from '@shared/secrets'
import { SubagentSourceLine } from '@/components/agent/subagent/subagent-source'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { unwrapIpcError } from '@/lib/ipc'
import { useChatStore, type PendingSecret } from '@/stores/chat'

function FieldInput({
  id,
  value,
  onChange,
  placeholder,
  masked,
  onToggle,
  inputRef,
  autoFocus,
  ariaLabel
}: {
  id: string
  value: string
  onChange: (value: string) => void
  placeholder: string | undefined
  masked: boolean
  onToggle?: () => void
  inputRef?: React.Ref<HTMLInputElement>
  autoFocus?: boolean
  ariaLabel?: string
}) {
  return (
    <div className="relative">
      <Input
        id={id}
        ref={inputRef}
        type={masked ? 'password' : 'text'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={ariaLabel}
        placeholder={placeholder ?? '输入凭据'}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        autoFocus={autoFocus}
        className={onToggle === undefined ? 'rounded-lg text-sm' : 'rounded-lg pr-9 text-sm'}
      />
      {onToggle !== undefined && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onToggle}
          aria-label={masked ? '显示凭据' : '隐藏凭据'}
          className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground"
        >
          {masked ? <IconEye className="size-4" /> : <IconEyeOff className="size-4" />}
        </Button>
      )}
    </div>
  )
}

function PendingSecretCard({ pending, autoFocus }: { pending: PendingSecret; autoFocus: boolean }) {
  const respondSecret = useChatStore((s) => s.respondSecret)
  const baseId = useId()
  const cardRef = useRef<HTMLDivElement>(null)
  const singleRef = useRef<HTMLInputElement>(null)
  // 单值 / 多字段输入值只放组件本地 state，提交后立即清空；
  const [single, setSingle] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (autoFocus) (singleRef.current ?? cardRef.current)?.focus()
  }, [autoFocus])

  const fields = pending.fields
  const isSingle = fields === undefined
  const url = pending.url === undefined ? null : parseSecretRequestUrl(pending.url)
  const missingRequired = isSingle
    ? single.length === 0
    : fields.some((field) => field.optional !== true && (values[field.name] ?? '').length === 0)

  const save = async (): Promise<void> => {
    if (busy || missingRequired) return
    setBusy(true)
    setError(null)
    if (isSingle) {
      const secret = single
      // 提交即从界面 state 清空：即使后续 IPC 失败也不在卡片里继续保留明文。
      setSingle('')
      try { await respondSecret(pending.requestId, { action: 'save', secret }) }
      catch (failure) { setError(unwrapIpcError(failure)) }
      finally { setBusy(false) }
      return
    }
    const payload: Record<string, string> = {}
    for (const field of fields) {
      const value = values[field.name] ?? ''
      if (value !== '') payload[field.name] = value
    }
    setValues({})
    try { await respondSecret(pending.requestId, { action: 'save', values: payload }) }
    catch (failure) { setError(unwrapIpcError(failure)) }
    finally { setBusy(false) }
  }

  const decline = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    setSingle('')
    setValues({})
    try { await respondSecret(pending.requestId, { action: 'decline' }) }
    catch (failure) { setError(unwrapIpcError(failure)) }
    finally { setBusy(false) }
  }

  return (
    <div
      ref={cardRef}
      data-slot="interaction-panel"
      tabIndex={-1}
      className="rounded-2xl border border-border bg-background p-4"
    >
      {pending.source !== undefined && (
        <SubagentSourceLine source={pending.source} className="mb-1.5 text-xs text-muted-foreground" />
      )}
      <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <IconKey className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {pending.label}
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-sm text-muted-foreground">{pending.reason}</p>
      {url !== null && (
        <a
          href={url.href}
          target="_blank"
          rel="noreferrer"
          className="mt-1.5 inline-block max-w-full truncate text-xs text-primary underline-offset-2 hover:underline"
        >
          {url.href}
        </a>
      )}
      <p className="mt-2 rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground">
        {pending.delivery === 'file'
          ? '不会出现在聊天中，但将存入本机私密临时文件，命令在 24 小时内可读取。'
          : '不会出现在聊天中，仅在目标操作执行时一次性使用。'}
      </p>
      <form
        className="mt-3 flex flex-col gap-2.5"
        onSubmit={(event) => { event.preventDefault(); void save() }}
      >
        {isSingle ? (
          <FieldInput
            id={`${baseId}-single`}
            inputRef={singleRef}
            value={single}
            onChange={setSingle}
            placeholder={pending.placeholder}
            masked={revealed.value !== true}
            onToggle={() => setRevealed((old) => ({ ...old, value: old.value !== true }))}
            ariaLabel={pending.label}
          />
        ) : fields.map((field, index) => {
          const secret = field.secret !== false
          const masked = secret && revealed[field.name] !== true
          return (
            <div key={field.name} className="flex flex-col gap-1">
              <label htmlFor={`${baseId}-${field.name}`} className="text-xs text-muted-foreground">
                {field.label}
                {field.optional === true && <span className="ml-1 opacity-75">（选填）</span>}
              </label>
              <FieldInput
                id={`${baseId}-${field.name}`}
                inputRef={index === 0 ? singleRef : undefined}
                value={values[field.name] ?? ''}
                onChange={(value) => setValues((old) => ({ ...old, [field.name]: value }))}
                placeholder={field.placeholder}
                masked={masked}
                {...(secret && { onToggle: () => setRevealed((old) => ({ ...old, [field.name]: old[field.name] !== true })) })}
              />
            </div>
          )
        })}
        {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <IconInfoCircle className="size-3.5" aria-hidden="true" />
            凭据不会进入聊天记录
          </span>
          <span className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={busy} className="rounded-lg" onClick={() => void decline()}>
              拒绝
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || missingRequired}
              className="rounded-lg bg-foreground px-4 text-background hover:bg-foreground/85 active:bg-foreground/70"
            >
              安全保存
            </Button>
          </span>
        </div>
      </form>
    </div>
  )
}

/** 面板本体：与 ApprovalPanel/QuestionPanel 同位（输入区替换层） */
export function SecretPanel() {
  const pending = useChatStore(
    (s) => s.bySession[s.activeSessionId ?? '']?.pendingSecrets ?? undefined
  )
  if (pending === undefined || pending.length === 0) return null
  return (
    <div className="shrink-0 px-4 pb-4">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
        {pending.map((p, i) => (
          <PendingSecretCard key={p.requestId} pending={p} autoFocus={i === 0} />
        ))}
      </div>
    </div>
  )
}
