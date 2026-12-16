/** 技能新增/编辑/只读弹窗：与列表页分离，避免设置页单文件继续膨胀。 */
import { useEffect, useId, useState } from 'react'
import { IconChevronRight, IconFolderOpen } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { SettingsAction } from '@/features/settings/SettingsAction'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { FIELD_GAP, FIELD_LABEL } from '../models/models-recipes'
import type { SkillScope } from '@/env.d'

/** 编辑/查看弹窗载荷（skills.read 回填；新增传 null） */
export interface SkillDraft {
  name: string
  scope: SkillScope
  description: string
  body: string
  whenToUse: string
  manualOnly: boolean
  userInvocable: boolean
  argumentHint: string
  license?: string
  compatibility?: string
  allowedTools?: string[]
  /** frontmatter `context: fork`：加载时在独立的前台子会话里执行 */
  fork?: boolean
  resourceFiles: string[]
  readonly: boolean
}

export interface SkillSaveInput {
  name: string
  description: string
  body: string
  whenToUse: string
  manualOnly: boolean
  userInvocable: boolean
  argumentHint: string
}

/**
 * 表单就地校验 —— 规则是引擎 skills.save 入口（skill-store validateSkillName/
 * validateDescription）的 UI 镜像，引擎仍是权威校验层。
 */
function draftError(name: string, description: string): string | null {
  if (name.length === 0) return '名称必填（小写字母 / 数字 / 连字符）'
  if (name.length > 64) return `名称：超过 64 字符（${name.length}）`
  if (!/^[a-z0-9-]+$/.test(name)) return '名称：只能是小写字母、数字、连字符'
  if (name.startsWith('-') || name.endsWith('-')) return '名称：不能以连字符开头或结尾'
  if (name.includes('--')) return '名称：不能含连续连字符'
  if (description.length === 0) return '描述必填（模型按它判断何时调用技能）'
  if (description.length > 1024) return `描述：超过 1024 字符（${description.length}）`
  return null
}

/** 新增/编辑/只读查看弹窗 */
export function SkillDialog({
  open,
  initial,
  saving,
  saveError,
  onClose,
  onSave,
  onReveal
}: {
  open: boolean
  initial: SkillDraft | null
  saving: boolean
  saveError: string | null
  onClose: () => void
  onSave: (draft: SkillSaveInput) => void
  onReveal?: (name: string, scope: SkillScope) => void
}) {
  const formId = useId()

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [body, setBody] = useState('')
  const [whenToUse, setWhenToUse] = useState('')
  const [manualOnly, setManualOnly] = useState(false)
  const [userInvocable, setUserInvocable] = useState(true)
  const [argumentHint, setArgumentHint] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const readonly = initial?.readonly === true

  useEffect(() => {
    if (!open) return
    setName(initial?.name ?? '')
    setDescription(initial?.description ?? '')
    setBody(initial?.body ?? '')
    setWhenToUse(initial?.whenToUse ?? '')
    setManualOnly(initial?.manualOnly ?? false)
    setUserInvocable(initial?.userInvocable ?? true)
    setArgumentHint(initial?.argumentHint ?? '')
    setShowAdvanced(
      initial !== null &&
      (initial.whenToUse.length > 0 ||
        initial.manualOnly ||
        !initial.userInvocable ||
        initial.argumentHint.length > 0 ||
        initial.resourceFiles.length > 0 ||
        initial.allowedTools !== undefined ||
        initial.license !== undefined ||
        initial.compatibility !== undefined ||
        initial.fork === true)
    )
    setFormError(null)
  }, [open, initial])

  const save = (): void => {
    if (readonly) return
    const error = draftError(name.trim(), description.trim())
    if (error !== null) {
      setFormError(error)
      return
    }
    onSave({
      name: name.trim(),
      description: description.trim(),
      body,
      whenToUse: whenToUse.trim(),
      manualOnly,
      userInvocable,
      argumentHint: argumentHint.trim()
    })
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="overflow-hidden sm:max-w-xl">
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>
            {initial === null ? '新建技能' : readonly ? `查看技能 · ${initial.name}` : '编辑技能'}
          </DialogTitle>
        </DialogHeader>
        <div data-slot="skill-dialog-scroll" className="scroll-fade-y scroll-fade-edges -mx-4 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-1">
          <div>
            <label htmlFor={formId + "-field-0"} className={FIELD_LABEL}>名称</label>
            <Input id={formId + "-field-0"}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如 commit-check"
              disabled={initial !== null}
              className="mt-1.5"
            />
          </div>
          <div className={FIELD_GAP}>
            <label htmlFor={formId + "-field-1"} className={FIELD_LABEL}>描述（模型按它决定何时调用 skill 工具）</label>
            <Input id={formId + "-field-1"}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="如 提交前的检查清单与顺序"
              disabled={readonly}
              className="mt-1.5"
            />
          </div>
          <div className={FIELD_GAP}>
            <label htmlFor={formId + "-field-2"} className={FIELD_LABEL}>正文（Markdown 指令；支持 ${'{COGENT_SKILL_DIR}'} 与 $ARGUMENTS，保存时无损保留其他 frontmatter）</label>
            <Textarea id={formId + "-field-2"}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={'1. …\n2. …'}
              rows={10}
              aria-label="技能正文"
              readOnly={readonly}
              className="mt-1.5 font-mono text-xs"
            />
          </div>

          <Collapsible open={showAdvanced} onOpenChange={setShowAdvanced} className="rounded-lg border border-border">
            <CollapsibleTrigger render={<SettingsAction className="w-full justify-between" />}>
              <span>高级设置与附带文件</span>
              <IconChevronRight className="size-4 transition-transform duration-(--hover-transition-duration) group-aria-expanded/button:rotate-90 motion-reduce:transition-none" />
            </CollapsibleTrigger>
            <CollapsibleContent variant="settings">
              <div className="flex flex-col gap-3.5 px-2.5 py-3">
                <div>
                  <label htmlFor={formId + "-field-3"} className={FIELD_LABEL}>触发场景补充（when_to_use，可选）</label>
                  <Input id={formId + "-field-3"}
                    value={whenToUse}
                    onChange={(e) => setWhenToUse(e.target.value)}
                    placeholder="如 当用户要求代码审查、提交检查时"
                    disabled={readonly}
                    className="mt-1.5"
                  />
                </div>
                <div>
                  <label htmlFor={formId + "-field-4"} className={FIELD_LABEL}>参数提示（argument-hint，可选，输入框面板显示）</label>
                  <Input id={formId + "-field-4"}
                    value={argumentHint}
                    onChange={(e) => setArgumentHint(e.target.value)}
                    placeholder="如 [目标目录或文件路径]"
                    disabled={readonly}
                    className="mt-1.5"
                  />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-xs font-medium">仅手动调用（disable-model-invocation）</div>
                    <div className="text-xs text-muted-foreground">开启后不进模型自动清单，只能由用户经 $ / /skill: 触发</div>
                  </div>
                  <Switch checked={manualOnly} disabled={readonly} onCheckedChange={setManualOnly} aria-label="仅手动调用" />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-xs font-medium">允许在输入框面板选择（user-invocable）</div>
                    <div className="text-xs text-muted-foreground">关闭后仅由模型按清单自主调用，不显示在 $ / 候选面板</div>
                  </div>
                  <Switch checked={userInvocable} disabled={readonly} onCheckedChange={setUserInvocable} aria-label="允许输入框面板选择" />
                </div>

                {initial?.fork === true && (
                  <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    执行方式：<span className="font-mono">context: fork</span>——加载时在独立的前台子会话里执行，技能正文作它的系统提示、参数作任务，结束后把报告作为工具结果返回。
                  </div>
                )}

                {(initial?.license !== undefined || initial?.compatibility !== undefined || initial?.allowedTools !== undefined) && (
                  <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    {initial.license !== undefined && <div>许可协议：{initial.license}</div>}
                    {initial.compatibility !== undefined && <div>兼容性声明：{initial.compatibility}</div>}
                    {initial.allowedTools !== undefined && (
                      <div>
                        声明工具（allowed-tools，仅静态保留展示，审批统一走 Cogent 规则）：
                        <span className="ml-1 font-mono text-foreground">{initial.allowedTools.join(', ')}</span>
                      </div>
                    )}
                  </div>
                )}

                {initial !== null && (
                  <div>
                    <div className="flex items-center justify-between">
                      <span className={FIELD_LABEL}>
                        附带文件（{initial.resourceFiles.length} 个）
                      </span>
                      {onReveal !== undefined && (
                        <SettingsAction
                          type="button"
                          onClick={() => onReveal(initial.name, initial.scope)}
                        >
                          <IconFolderOpen className="size-3.5" />
                          打开目录
                        </SettingsAction>
                      )}
                    </div>
                    {initial.resourceFiles.length === 0 ? (
                      <div className="mt-1 text-xs text-muted-foreground">
                        暂无附带文件。可将 scripts/、references/、assets/ 放入技能目录中。
                      </div>
                    ) : (
                      <div className="scroll-fade-y scroll-fade-edges mt-1.5 max-h-28 overflow-y-auto rounded-md border border-border bg-muted/20 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
                        {initial.resourceFiles.map((file) => (
                          <div key={file} className="truncate py-0.5">
                            {file}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>
        {(formError ?? saveError) !== null && (
          <div className="shrink-0 text-sm text-destructive">{formError ?? saveError}</div>
        )}
        <DialogFooter className="shrink-0">
          <SettingsAction disabled={saving} onClick={onClose}>
            {readonly ? '关闭' : '取消'}
          </SettingsAction>
          {!readonly && (
            <Button size="default" disabled={saving} onClick={save}>
              {saving ? '保存中…' : '保存'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

