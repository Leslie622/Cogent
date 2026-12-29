/**
 * 设置 · 浏览器分区：管理 AI 浏览器控制总开关、新开默认浏览器、IM3 业务页开关与外部浏览器连接。
 * 偏好落盘于 browser-settings.json，外部浏览器授权与端点按账号隔离落盘于 external-browser.json。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { CheckIcon, CopyIcon, FolderOpenIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { showErrorToast } from '@/components/ui/sonner'
import { Switch } from '@/components/ui/switch'
import type { BrowserSettingsPatch, ExternalBrowserStatusWire } from '@shared/ipc'
import { ensureIm3PreviewSync, useIm3PreviewStore } from '@/stores/im3-preview'
import { SettingsGroup, SettingsPage, SettingsRow } from './SettingsParts'
import { SETTING_COPY } from './search/catalog'

const DEFAULT_OPEN_OPTIONS = [
  { value: 'builtin', label: '内置浏览器' },
  { value: 'chrome', label: 'Google Chrome' },
  { value: 'edge', label: 'Microsoft Edge' }
] as const

const ISO_BRAND_OPTIONS = [
  { value: 'chrome', label: 'Chrome' },
  { value: 'edge', label: 'Edge' }
] as const

function copyText(text: string, label: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(`已复制${label}`),
    () => showErrorToast(`复制${label}失败`)
  )
}

function ExternalBrowserBrandCard({
  brand,
  searchId,
  profiles,
  extensionDir,
  busy,
  aiEnabled,
  onRun,
  onOpenDir
}: {
  brand: 'chrome' | 'edge'
  searchId: 'browser.external-chrome' | 'browser.external-edge'
  profiles: ExternalBrowserStatusWire['profiles']
  extensionDir: string | null
  busy: boolean
  aiEnabled: boolean
  onRun: (action: () => Promise<ExternalBrowserStatusWire>, successMsg?: string) => void
  onOpenDir: () => void
}) {
  const api = window.cogent.externalBrowser
  const connected = profiles.length > 0
  const selected = profiles.find((p) => p.selected) ?? profiles.at(0)
  const brandTitle = brand === 'edge' ? 'Microsoft Edge' : 'Google Chrome'
  const manageUrl = brand === 'edge' ? 'edge://extensions' : 'chrome://extensions'
  const profileItems = useMemo(
    () => profiles.map((p) => ({ value: p.installId, label: p.alias || p.id })),
    [profiles]
  )

  return (
    <SettingsRow
      searchId={searchId}
      title={
        <div className="flex flex-wrap items-center gap-2">
          <span>{`控制我的 ${brandTitle}`}</span>
          {connected ? (
            <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/12 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              <CheckIcon className="size-3.5" aria-hidden="true" />
              <span>已连接{selected?.alias ? ` · ${selected.alias}` : ''}</span>
            </span>
          ) : (
            <span className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              未连接
            </span>
          )}
        </div>
      }
      desc={
        connected ? (
          SETTING_COPY[searchId].desc
        ) : (
          <div className="mt-1 space-y-1.5 text-xs leading-relaxed text-muted-foreground">
            <div>未检测到扩展。请在 {brandTitle} 中安装「Cogent 浏览器连接器」扩展。</div>
            <div>
              安装方法：在浏览器中打开{' '}
              <button
                type="button"
                className="cursor-pointer font-medium text-primary underline-offset-2 hover:underline"
                onClick={() => copyText(manageUrl, '管理页地址')}
              >
                {manageUrl}
              </button>
              ，打开右上角「开发者模式」，再点「加载解压缩的扩展」，选择下面文件夹：
            </div>
            {extensionDir && (
              <div className="flex flex-wrap items-center gap-1.5">
                <code className="max-w-full truncate rounded bg-muted px-2 py-0.5 text-xs text-foreground/85">
                  {extensionDir}
                </code>
                <button
                  type="button"
                  className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  onClick={() => copyText(extensionDir, '扩展目录路径')}
                >
                  <CopyIcon className="size-3" aria-hidden="true" />
                  <span>复制路径</span>
                </button>
              </div>
            )}
          </div>
        )
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        {!connected ? (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !aiEnabled}
              onClick={() => {
                if (!api) return
                onRun(
                  () => api.connect(brand),
                  `已开启连接桥，请在 ${manageUrl} 加载扩展文件夹后自动连接`
                )
              }}
            >
              连接
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={onOpenDir}
            >
              <FolderOpenIcon className="size-3.5" aria-hidden="true" />
              <span>打开扩展文件夹</span>
            </Button>
          </>
        ) : (
          <>
            {profiles.length > 1 && (
              <Select
                value={selected?.installId ?? ''}
                items={profileItems}
                onValueChange={(installId) => {
                  if (api && installId) onRun(() => api.selectProfile(brand, installId))
                }}
              >
                <SelectTrigger className="h-8 w-36 text-xs">
                  <SelectValue placeholder="选择资料" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {profiles.map((p) => (
                      <SelectItem key={p.installId} value={p.installId}>
                        {p.alias || p.id}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !selected}
              onClick={() => {
                if (api && selected) onRun(() => api.disconnect(selected.installId, false), '已断开连接')
              }}
            >
              断开
            </Button>
          </>
        )}
      </div>
    </SettingsRow>
  )
}

function ExternalBrowserRows() {
  const api = window.cogent.externalBrowser
  const aiEnabled = useIm3PreviewStore((s) => s.settings?.aiControlEnabled ?? false)
  const [status, setStatus] = useState<ExternalBrowserStatusWire | null>(null)
  const [busy, setBusy] = useState(false)
  const [endpointLabel, setEndpointLabel] = useState('')
  const [endpointUrl, setEndpointUrl] = useState('')
  const [isoLabel, setIsoLabel] = useState('')
  const [isoBrand, setIsoBrand] = useState<'chrome' | 'edge'>('chrome')
  const [customChrome, setCustomChrome] = useState('')
  const [customEdge, setCustomEdge] = useState('')

  const applyStatus = useCallback((next: ExternalBrowserStatusWire) => {
    setStatus(next)
    setCustomChrome(next.customPaths.chrome ?? '')
    setCustomEdge(next.customPaths.edge ?? '')
  }, [])

  useEffect(() => {
    if (!api) return
    let active = true
    void api.status().then((snap) => { if (active) applyStatus(snap) }).catch(() => {})
    return () => { active = false }
  }, [api, applyStatus])

  if (!api) return null

  const runAction = (action: () => Promise<ExternalBrowserStatusWire>, successMsg?: string) => {
    if (busy) return
    setBusy(true)
    void action()
      .then((next) => {
        applyStatus(next)
        if (successMsg) toast.success(successMsg)
      })
      .catch((err: unknown) => {
        showErrorToast(err instanceof Error ? err.message : '操作失败')
      })
      .finally(() => setBusy(false))
  }

  const openExtDir = () => {
    void api.openExtensionDir().then((res) => {
      if (!res.ok) showErrorToast('未找到随包扩展目录')
    }).catch(() => showErrorToast('打开扩展目录失败'))
  }

  return (
    <>
      <SettingsGroup label="我的浏览器">
        <ExternalBrowserBrandCard
          brand="chrome"
          searchId="browser.external-chrome"
          profiles={(status?.profiles ?? []).filter((p) => p.browser === 'chrome')}
          extensionDir={status?.extensionDir ?? null}
          busy={busy}
          aiEnabled={aiEnabled}
          onRun={runAction}
          onOpenDir={openExtDir}
        />
        <ExternalBrowserBrandCard
          brand="edge"
          searchId="browser.external-edge"
          profiles={(status?.profiles ?? []).filter((p) => p.browser === 'edge')}
          extensionDir={status?.extensionDir ?? null}
          busy={busy}
          aiEnabled={aiEnabled}
          onRun={runAction}
          onOpenDir={openExtDir}
        />
        {(status?.profiles ?? []).length > 0 && (
          <SettingsRow
            title="已连接资料别名"
            desc="为不同浏览器资料设置「工作」「个人」等标签，便于识别"
          >
            <div className="flex flex-col gap-1.5">
              {(status?.profiles ?? []).map((p) => (
                <div key={p.installId} className="flex items-center gap-2">
                  <span className="w-16 text-xs text-muted-foreground">{p.browser === 'edge' ? 'Edge' : 'Chrome'}</span>
                  <Input
                    className="h-7 w-36 text-xs"
                    defaultValue={p.alias}
                    placeholder={p.id}
                    onBlur={(e) => {
                      if (e.target.value !== p.alias) {
                        runAction(() => api.setAlias(p.installId, e.target.value))
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive dark:hover:bg-destructive/20 dark:focus-visible:bg-destructive/20"
                    onClick={() => runAction(() => api.disconnect(p.installId, true), '已取消授权')}
                  >
                    撤销
                  </Button>
                </div>
              ))}
            </div>
          </SettingsRow>
        )}
      </SettingsGroup>

      <details className="group mt-6 rounded-lg border bg-card/40 px-4 py-2">
        <summary className="cursor-pointer select-none py-1 text-sm font-medium text-foreground">
          高级（独立隔离环境与已有调试端口）
        </summary>
        <div className="mt-3 space-y-4 pb-2">
          <div className="space-y-2">
            <div className="text-xs font-medium text-muted-foreground">连接已有本机调试实例（仅限回环端口 / Electron）</div>
            <div className="flex flex-wrap items-center gap-2">
              <Input className="h-8 w-36 text-xs" placeholder="别名（如 审批客户端）" value={endpointLabel} onChange={(e) => setEndpointLabel(e.target.value)} />
              <Input className="h-8 w-56 text-xs" placeholder="端口或 http://127.0.0.1:9222" value={endpointUrl} onChange={(e) => setEndpointUrl(e.target.value)} />
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !aiEnabled || !endpointUrl.trim()}
                onClick={() => runAction(async () => {
                  const next = await api.addEndpoint(endpointLabel.trim(), endpointUrl.trim())
                  setEndpointLabel('')
                  setEndpointUrl('')
                  return next
                }, '已连接调试实例')}
              >
                连接实例
              </Button>
            </div>
            {(status?.directEndpoints ?? []).map((ep) => (
              <div key={ep.id} className="flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-xs">
                <span className="truncate">{ep.label} · {ep.url}（{ep.connected ? `在线 · ${ep.targetCount} 页` : '离线'}）</span>
                <Button size="sm" variant="ghost" disabled={busy} className="text-destructive hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive dark:hover:bg-destructive/20 dark:focus-visible:bg-destructive/20" onClick={() => runAction(() => api.removeEndpoint(ep.id), '已断开并移除')}>断开</Button>
              </div>
            ))}
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-muted-foreground">具名独立隔离资料（自动使用 port=0 与独立目录）</div>
            <div className="flex flex-wrap items-center gap-2">
              <Input className="h-8 w-40 text-xs" placeholder="资料名（如 qa-test）" value={isoLabel} onChange={(e) => setIsoLabel(e.target.value)} />
              <Select
                value={isoBrand}
                items={ISO_BRAND_OPTIONS}
                onValueChange={(v) => setIsoBrand(v === 'edge' ? 'edge' : 'chrome')}
              >
                <SelectTrigger className="h-8 w-28 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {ISO_BRAND_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !isoLabel.trim()}
                onClick={() => runAction(async () => {
                  const next = await api.addIsolated(isoLabel.trim(), isoBrand)
                  setIsoLabel('')
                  return next
                }, '已创建隔离资料')}
              >
                新建资料
              </Button>
            </div>
            {(status?.isolatedProfiles ?? []).map((iso) => (
              <div key={iso.id} className="flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-xs">
                <span className="truncate">{iso.label} · {iso.browser === 'edge' ? 'Edge' : 'Chrome'}（{iso.running ? '运行中' : '空闲'}{iso.executableFound ? '' : ' · 未找到浏览器'}）</span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !aiEnabled || !iso.executableFound}
                    onClick={() => runAction(() => api.launchIsolated(iso.id), iso.running ? '已打开新空白标签' : '已启动隔离浏览器')}
                  >
                    {iso.running ? '新开空白页' : '启动'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} className="text-destructive hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive dark:hover:bg-destructive/20 dark:focus-visible:bg-destructive/20" onClick={() => runAction(() => api.removeIsolated(iso.id), '已删除隔离资料')}>删除</Button>
                </div>
              </div>
            ))}
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-muted-foreground">自定义可执行文件路径（找不到浏览器时使用）</div>
            <div className="flex flex-wrap items-center gap-2">
              <Input className="h-8 w-64 text-xs" placeholder="Chrome 路径" value={customChrome} onChange={(e) => setCustomChrome(e.target.value)} />
              <Button size="sm" variant="outline" disabled={busy} onClick={() => runAction(() => api.setCustomPath('chrome', customChrome.trim() || undefined), '已保存')}>保存 Chrome</Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input className="h-8 w-64 text-xs" placeholder="Edge 路径" value={customEdge} onChange={(e) => setCustomEdge(e.target.value)} />
              <Button size="sm" variant="outline" disabled={busy} onClick={() => runAction(() => api.setCustomPath('edge', customEdge.trim() || undefined), '已保存')}>保存 Edge</Button>
            </div>
          </div>
        </div>
      </details>
    </>
  )
}

export function BrowserSection() {
  const api = window.cogent.browserSettings
  const settings = useIm3PreviewStore((s) => s.settings)
  const updateStore = useIm3PreviewStore((s) => s.update)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!api) return
    ensureIm3PreviewSync()
  }, [api])

  const update = (patch: BrowserSettingsPatch) => {
    if (!api || saving) return
    setSaving(true)
    void updateStore(patch).catch((err: unknown) => {
      showErrorToast(err instanceof Error ? err.message : '保存浏览器设置失败')
    }).finally(() => {
      setSaving(false)
    })
  }

  return (
    <SettingsPage title="浏览器">
      <SettingsGroup label="浏览器控制">
        <SettingsRow
          searchId="browser.ai-control"
          title={SETTING_COPY['browser.ai-control'].title}
          desc={SETTING_COPY['browser.ai-control'].desc}
        >
          <Switch
            checked={settings?.aiControlEnabled ?? false}
            disabled={!api || settings === null || saving}
            onCheckedChange={(checked) => update({ aiControlEnabled: checked })}
            aria-label={SETTING_COPY['browser.ai-control'].title}
          />
        </SettingsRow>
        <SettingsRow
          searchId="browser.default-open"
          title={SETTING_COPY['browser.default-open'].title}
          desc={SETTING_COPY['browser.default-open'].desc}
        >
          <Select
            value={settings?.defaultOpenBrowser ?? 'builtin'}
            items={DEFAULT_OPEN_OPTIONS}
            disabled={!api || settings === null || saving}
            onValueChange={(value) => {
              if (value === 'builtin' || value === 'chrome' || value === 'edge') {
                update({ defaultOpenBrowser: value })
              }
            }}
          >
            <SelectTrigger className="h-8 w-40 text-xs" aria-label={SETTING_COPY['browser.default-open'].title}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {DEFAULT_OPEN_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>
        {settings?.isIm3Plugin && (
          <>
            <SettingsRow
              searchId="browser.im3-browser"
              title={SETTING_COPY['browser.im3-browser'].title}
              desc={SETTING_COPY['browser.im3-browser'].desc}
            >
              <Switch
                checked={settings.im3BrowserEnabled}
                disabled={!api || saving}
                onCheckedChange={(checked) => update({ im3BrowserEnabled: checked })}
                aria-label={SETTING_COPY['browser.im3-browser'].title}
              />
            </SettingsRow>
            <SettingsRow
              searchId="browser.im3-preview"
              title={SETTING_COPY['browser.im3-preview'].title}
              desc={SETTING_COPY['browser.im3-preview'].desc}
            >
              <Switch
                checked={settings.aiControlEnabled && settings.im3BrowserEnabled && settings.im3PreviewButtonEnabled}
                disabled={!api || saving || !settings.aiControlEnabled || !settings.im3BrowserEnabled}
                onCheckedChange={(checked) => update({ im3PreviewButtonEnabled: checked })}
                aria-label={SETTING_COPY['browser.im3-preview'].title}
              />
            </SettingsRow>
          </>
        )}
      </SettingsGroup>
      <ExternalBrowserRows />
    </SettingsPage>
  )
}
