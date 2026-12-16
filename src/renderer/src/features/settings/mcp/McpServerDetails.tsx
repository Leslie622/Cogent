/** MCP 详情以工具卡、资源组和诊断键值排列；配置仍由父级按原作用域持久化。 */
import { useEffect, useState } from 'react'
import { IconCopy } from '@tabler/icons-react'
import { SettingsAction, SettingsActions } from '@/features/settings/SettingsAction'
import { Switch } from '@/components/ui/switch'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { unwrapIpcError } from '@/lib/ipc'
import type { McpExposure, McpPromptInfo, McpResourceInfo, McpResourceTemplateInfo, McpScope, McpServerSummary } from '@shared/mcp'
import { BADGE } from '../models/models-recipes'

const CODE = 'scroll-fade-y scroll-fade-edges max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-accent-foreground/5 p-3 font-mono text-xs leading-relaxed text-muted-foreground'
const EXPOSURE_LABELS = { deferred: '按需调用', direct: '直接调用', hidden: '已隐藏', codemode: '按需调用' }

export function McpServerDetails({ server, scope, busy, readOnly = false, onExposure }: {
  server: McpServerSummary; scope: McpScope; busy: boolean; readOnly?: boolean
  onExposure: (tool: string | undefined, exposure: McpExposure) => void
}) {
  const [resources, setResources] = useState<McpResourceInfo[]>([])
  const [templates, setTemplates] = useState<McpResourceTemplateInfo[]>([])
  const [prompts, setPrompts] = useState<McpPromptInfo[]>([])
  const [error, setError] = useState<string>()
  const { cwd, projectId } = scope
  useEffect(() => {
    if (server.runtime?.state !== 'connected') return
    let active = true
    void Promise.all([
      window.cogent.engineRequest('mcp.resources.list', { server: server.name, cwd, projectId }),
      window.cogent.engineRequest('mcp.prompts.list', { cwd, projectId })
    ]).then(([resourceResult, promptResult]) => {
      if (!active) return
      setResources(resourceResult.resources)
      setTemplates(resourceResult.resourceTemplates)
      setPrompts(promptResult.prompts.filter((prompt) => prompt.server === server.name))
      setError(undefined)
    }, (cause: unknown) => { if (active) setError(unwrapIpcError(cause)) })
    return () => { active = false }
  }, [cwd, projectId, server.name, server.runtime?.state, server.runtime?.revision])

  const exposureSelect = (value: McpExposure, tool?: string) => readOnly ? (
    <span className={BADGE}>{EXPOSURE_LABELS[value]}</span>
  ) : (
    <Select value={value === 'codemode' ? 'deferred' : value} onValueChange={(next) => { if (next !== null) onExposure(tool, next) }}>
      <SelectTrigger aria-label={tool === undefined ? `${server.name} 暴露档` : `${tool} 暴露档`} disabled={busy}><SelectValue /></SelectTrigger>
      {/* SelectGroup 的内距让 Base UI 选中项与触发器正确重合，见设置页模块。 */}
      <SelectContent><SelectGroup>{(['deferred', 'direct', 'hidden'] as const).map((exposure) => <SelectItem key={exposure} value={exposure}>{exposure}</SelectItem>)}</SelectGroup></SelectContent>
    </Select>
  )
  const tools = server.runtime?.tools ?? []
  return (
    <div data-slot="mcp-details" className="flex min-w-0 flex-col gap-5 pb-4 pt-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-muted-foreground">服务器默认暴露档</span>
        {exposureSelect(server.exposure)}
      </div>
      <Tabs defaultValue="tools" className="min-w-0 gap-4">
        <TabsList variant="line" className="h-auto flex-wrap justify-start gap-3">
          <TabsTrigger value="tools">工具（{tools.length}）</TabsTrigger>
          <TabsTrigger value="resources">资源与提示词</TabsTrigger>
          <TabsTrigger value="diagnostics">诊断与日志</TabsTrigger>
        </TabsList>
        <TabsContent value="tools" className="flex min-w-0 flex-col gap-3">
          {tools.map((tool) => (
            <div key={tool.name} data-slot="mcp-tool" className="min-w-0 rounded-lg bg-accent-foreground/[0.03] p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 basis-40 flex-wrap items-center gap-2">
                  <code className="min-w-0 break-all text-sm font-medium">{tool.name}</code>
                  {tool.annotations?.readOnlyHint === true && <span className={BADGE}>只读</span>}
                  {tool.annotations?.destructiveHint === true && <span className={BADGE}>破坏性</span>}
                </div>
                <div className="ml-auto flex max-w-full flex-wrap items-center gap-3">
                  {!readOnly && <Switch aria-label={`${tool.name} 工具启用`} disabled={busy} checked={tool.effectiveExposure !== 'hidden'} onCheckedChange={(enabled) => onExposure(tool.name, enabled ? server.exposure === 'hidden' ? 'deferred' : server.exposure : 'hidden')} />}
                  {exposureSelect(tool.effectiveExposure, tool.name)}
                  <Dialog>
                    <DialogTrigger render={<SettingsAction aria-label={`查看 ${tool.name} 参数`} />}>查看参数</DialogTrigger>
                    <DialogContent className="sm:max-w-2xl">
                      <DialogHeader><DialogTitle className="break-all pr-8">{tool.name} 参数</DialogTitle></DialogHeader>
                      <div className="scroll-fade-y scroll-fade-edges -mx-4 flex min-h-0 flex-col gap-4 overflow-y-auto px-4">
                        {tool.description !== undefined && <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-foreground">{tool.description}</p>}
                        <pre className={CODE}>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
                      </div>
                    </DialogContent>
                  </Dialog>
                </div>
              </div>
              {tool.description !== undefined && <p className="mt-2 line-clamp-2 break-words text-sm leading-relaxed text-muted-foreground">{tool.description}</p>}
            </div>
          ))}
          {tools.length === 0 && <p className="py-4 text-sm text-muted-foreground">暂无可用工具</p>}
        </TabsContent>
        <TabsContent value="resources" className="flex min-w-0 flex-col gap-5">
          {resources.length > 0 && <section className="flex min-w-0 flex-col gap-3"><h4 className="text-sm font-medium">资源</h4>{resources.map((resource) => (
            <div key={resource.uri} className="min-w-0 rounded-lg bg-accent-foreground/[0.03] p-4"><p className="text-sm font-medium">{resource.name}</p><p className="mt-1 break-all text-sm text-muted-foreground">{resource.uri}</p></div>
          ))}</section>}
          {templates.length > 0 && <section className="flex min-w-0 flex-col gap-3"><h4 className="text-sm font-medium">资源模板</h4>{templates.map((template) => (
            <div key={template.uriTemplate} className="min-w-0 rounded-lg bg-accent-foreground/[0.03] p-4"><p className="text-sm font-medium">{template.name}</p><p className="mt-1 break-all text-sm text-muted-foreground">{template.uriTemplate}</p></div>
          ))}</section>}
          {prompts.length > 0 && <section className="flex min-w-0 flex-col gap-3"><h4 className="text-sm font-medium">提示词</h4>{prompts.map((prompt) => (
            <div key={prompt.name} className="min-w-0 rounded-lg bg-accent-foreground/[0.03] p-4"><code className="break-all text-sm">/mcp:{server.name}:{prompt.name}</code><p className="mt-1 break-words text-sm leading-relaxed text-muted-foreground">{prompt.description}</p></div>
          ))}</section>}
          {resources.length === 0 && templates.length === 0 && prompts.length === 0 && <p className="py-4 text-sm text-muted-foreground">此服务器未提供资源或提示词</p>}
        </TabsContent>
        <TabsContent value="diagnostics" className="flex min-w-0 flex-col gap-4">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm">
            <dt className="text-muted-foreground">注册名称</dt><dd className="break-all font-mono">{server.name}</dd>
            {server.pluginServerKey !== undefined && <><dt className="text-muted-foreground">配置名称</dt><dd className="break-all font-mono">{server.pluginServerKey}</dd></>}
            <dt className="text-muted-foreground">来源</dt><dd className="break-all">{server.source ?? '用户配置'}</dd>
            {server.runtime?.serverInfo !== undefined && <><dt className="text-muted-foreground">服务器</dt><dd className="break-words">{server.runtime.serverInfo.name} · {server.runtime.serverInfo.version}</dd></>}
            {server.runtime?.protocolVersion !== undefined && <><dt className="text-muted-foreground">协议</dt><dd>{server.runtime.protocolVersion}</dd></>}
          </dl>
          {server.runtime?.error !== undefined && <p role="alert" className="whitespace-pre-wrap break-words text-sm text-destructive">{server.runtime.error}</p>}
          <pre className={CODE}>{server.runtime?.stderrTail || '暂无 stderr 日志'}</pre>
          <SettingsActions className="justify-end"><SettingsAction onClick={() => void navigator.clipboard.writeText(JSON.stringify({ name: server.name, source: server.source, runtime: server.runtime }, null, 2)).catch((cause: unknown) => setError(unwrapIpcError(cause)))}><IconCopy className="size-4" />复制诊断</SettingsAction></SettingsActions>
        </TabsContent>
      </Tabs>
      {error !== undefined && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    </div>
  )
}
