/**
 * 内置命令门控与结构化提交校验单测：
 * 验证会话态门控、独占命令约束，以及纯文本 $xxx / /xxx 绝不误触发。
 */
import { describe, expect, it } from 'vitest'
import {
  buildAgentSuggestions,
  buildCommandSuggestions,
  buildSkillSuggestions,
  prepareComposerSubmission
} from '../../../../src/renderer/src/features/home/composer/commands'
import { ENTITY_SENTINEL, type ComposerEntity } from '../../../../src/renderer/src/lib/composer/types'

describe('面板选区引用', () => {
  it('旧面板引用可独立提交为结构化材料', () => {
    const entity: ComposerEntity = { id: 'selection', kind: 'context-ref', label: '预算.xlsx', server: 'office', resourceUri: 'ui://office/panel.html', anchor: '汇总!A1:B2', content: '收入 42' }
    const result = prepareComposerSubmission(ENTITY_SENTINEL, [entity], 0)
    expect(result).toMatchObject({ kind: 'message', skills: [] })
    if (result.kind !== 'message') throw new Error('引用被错误地当成空消息')
    expect(result.text).toBe('')
    expect(result.references).toMatchObject({
      version: 1,
      items: [{ at: 0, label: '预算.xlsx', excerpt: '收入 42', source: { kind: 'mcp-app', anchor: '汇总!A1:B2' } }]
    })
    expect(prepareComposerSubmission('', [], 0)).toEqual({ kind: 'empty' })
  })
})

describe('buildCommandSuggestions', () => {
  it('新聊天草稿态不提供 /compact、/continue、/rename，无工作区时不提供 /init', () => {
    const ids = buildCommandSuggestions({
      isExistingSession: false,
      hasMessages: false,
      running: false,
      compacting: false,
      truncated: false,
      hasWorkspace: false
    }).map((item) => item.id)

    expect(ids).toContain('cmd:plan')
    expect(ids).toContain('cmd:new')
    expect(ids).toContain('cmd:settings')
    expect(ids).not.toContain('cmd:compact')
    expect(ids).not.toContain('cmd:continue')
    expect(ids).not.toContain('cmd:rename')
    expect(ids).not.toContain('cmd:init')
  })

  it('已有会话且有消息/截断/工作区时暴露全部对应命令', () => {
    const ids = buildCommandSuggestions({
      isExistingSession: true,
      hasMessages: true,
      running: false,
      compacting: false,
      truncated: true,
      hasWorkspace: true
    }).map((item) => item.id)

    expect(ids).toContain('cmd:compact')
    expect(ids).toContain('cmd:continue')
    expect(ids).toContain('cmd:rename')
    expect(ids).toContain('cmd:init')
    expect(ids).not.toContain('cmd:im')

    const withIm = buildCommandSuggestions({
      isExistingSession: true,
      hasMessages: true,
      running: false,
      compacting: false,
      truncated: false,
      hasWorkspace: false,
      hasIm3Pages: true
    }).map((item) => item.id)
    expect(withIm).toContain('cmd:im')
  })
})

describe('buildSkillSuggestions', () => {
  it('仅保留已启用且 userInvocable 非 false 技能，标注项目/用户/生态/内置徽标并带 argumentHint', () => {
    const items = buildSkillSuggestions([
      { name: 'a', description: '项目技能', scope: 'project', path: '/a', baseDir: '/', manualOnly: false, enabled: true, userDisabled: false, argumentHint: '[目标]' },
      { name: 'b', description: '禁用技能', scope: 'user', path: '/b', baseDir: '/', manualOnly: false, enabled: false, userDisabled: true },
      { name: 'c', description: '生态技能', scope: 'user', path: '/c', baseDir: '/', manualOnly: true, enabled: true, userDisabled: false, eco: true },
      { name: 'd', description: '仅模型技能', scope: 'user', path: '/d', baseDir: '/', manualOnly: false, userInvocable: false, enabled: true, userDisabled: false },
      { name: 'e', description: '内置技能', scope: 'bundled', origin: 'bundled', path: '/e', baseDir: '/', manualOnly: false, enabled: true, userDisabled: false }
    ])
    expect(items.map((x) => ({ label: x.label, badge: x.badge, argumentHint: x.argumentHint }))).toEqual([
      { label: 'a', badge: '项目', argumentHint: '[目标]' },
      { label: 'c', badge: '生态', argumentHint: undefined },
      { label: 'e', badge: '内置', argumentHint: undefined }
    ])
  })

  it('插件技能候选以 pluginId 区分身份，徽标显示来源插件，payload 透传 pluginId 与限定引用', () => {
    const items = buildSkillSuggestions([
      { name: 'pdf', description: '插件 PDF', scope: 'bundled', origin: 'plugin', path: '/p', baseDir: '/', manualOnly: false, enabled: true, userDisabled: false, pluginId: 'bundled:pdf', qualifiedRef: 'bundled:pdf:pdf' },
      { name: 'pdf', description: '用户 PDF', scope: 'user', origin: 'cogent', path: '/u', baseDir: '/', manualOnly: false, enabled: true, userDisabled: false }
    ])
    expect(items.map((x) => [x.id, x.badge])).toEqual([['skill:bundled:pdf:pdf', '插件 · pdf'], ['skill:user:pdf', '用户']])
    expect(items[0].payload).toEqual({ kind: 'skill', name: 'pdf', scope: 'bundled', pluginId: 'bundled:pdf', ref: 'bundled:pdf:pdf' })
    expect(items[1].payload).toEqual({ kind: 'skill', name: 'pdf', scope: 'user' })
  })
})

describe('buildAgentSuggestions', () => {
  it('仅列已启用类型；/agent:<名> 前缀原样带限定名，徽标区分内置/插件/项目/用户', () => {
    const items = buildAgentSuggestions([
      { name: 'reviewer', description: '审查改动', source: 'builtin', enabled: true },
      { name: 'pdf:lint', description: '插件类型', source: 'plugin', pluginId: 'pdf', enabled: true },
      { name: 'local-helper', description: '项目类型', source: 'project', enabled: true },
      { name: 'mine', description: '用户类型', source: 'user', enabled: true },
      { name: 'off', description: '已禁用类型', source: 'user', enabled: false }
    ])
    expect(items.map((x) => [x.id, x.label, x.badge, x.group])).toEqual([
      ['agent:reviewer', '/agent:reviewer', '内置', 'agent'],
      ['agent:pdf:lint', '/agent:pdf:lint', '插件 · pdf', 'agent'],
      ['agent:local-helper', '/agent:local-helper', '项目', 'agent'],
      ['agent:mine', '/agent:mine', '用户', 'agent']
    ])
    expect(items[0].payload).toEqual({ kind: 'agent', name: 'reviewer' })
  })
})

describe('prepareComposerSubmission', () => {
  it('/agent:<类型> <任务> 是键入式点名：渲染层不改写，正文原样交给 Host 在受理时解析', () => {
    expect(prepareComposerSubmission('/agent:reviewer 检查登录流程', [], 0)).toEqual({
      kind: 'message',
      text: '/agent:reviewer 检查登录流程',
      skills: []
    })
  })

  it('纯文本 $control-browser 与 /compact 不产生任何实体或独占命令', () => {
    expect(prepareComposerSubmission('$control-browser 请帮我查一下', [], 0)).toEqual({
      kind: 'message',
      text: '$control-browser 请帮我查一下',
      skills: []
    })
    expect(prepareComposerSubmission('/compact', [], 0)).toEqual({
      kind: 'message',
      text: '/compact',
      skills: []
    })
  })

  it('/compact 独占实体支持无参或附带压缩说明，禁止混带技能/附件/前置正文', () => {
    const compactEntity: ComposerEntity = { id: 'c1', kind: 'command', name: 'compact', mode: 'standalone' }
    const skillEntity: ComposerEntity = { id: 's1', kind: 'skill', name: 'control-browser', scope: 'user' }

    expect(prepareComposerSubmission(`${ENTITY_SENTINEL} `, [compactEntity], 0)).toEqual({
      kind: 'standalone',
      name: 'compact'
    })
    expect(prepareComposerSubmission(`${ENTITY_SENTINEL} 保留架构决策`, [compactEntity], 0)).toEqual({
      kind: 'standalone',
      name: 'compact',
      instructions: '保留架构决策'
    })
    expect(prepareComposerSubmission(`前面有字 ${ENTITY_SENTINEL}`, [compactEntity], 0).kind).toBe('error')
    expect(prepareComposerSubmission(`${ENTITY_SENTINEL} ${ENTITY_SENTINEL}`, [compactEntity, skillEntity], 0).kind).toBe('error')
    expect(prepareComposerSubmission(`${ENTITY_SENTINEL}`, [compactEntity], 1).kind).toBe('error')
  })

  it('/continue 严格无参独占', () => {
    const cont: ComposerEntity = { id: 'c2', kind: 'command', name: 'continue', mode: 'standalone' }
    expect(prepareComposerSubmission(`${ENTITY_SENTINEL}`, [cont], 0)).toEqual({
      kind: 'standalone',
      name: 'continue'
    })
    expect(prepareComposerSubmission(`${ENTITY_SENTINEL} 多余参数`, [cont], 0).kind).toBe('error')
  })

  it('技能实体与 /init 命令可自由组合并自动去重；插件技能按限定引用去重并透传 pluginId/ref', () => {
    const entities: ComposerEntity[] = [
      { id: 'c3', kind: 'command', name: 'init', mode: 'prompt' },
      { id: 's1', kind: 'skill', name: 'browser', scope: 'user' },
      { id: 's2', kind: 'skill', name: 'browser', scope: 'user' },
      // 同短名的插件技能与用户技能是两枚不同实体：按限定引用各自保留
      { id: 's3', kind: 'skill', name: 'browser', scope: 'bundled', pluginId: 'bundled:web', ref: 'bundled:web:browser' },
      { id: 's4', kind: 'skill', name: 'browser', scope: 'bundled', pluginId: 'bundled:web', ref: 'bundled:web:browser' }
    ]
    expect(
      prepareComposerSubmission(`${ENTITY_SENTINEL} ${ENTITY_SENTINEL} ${ENTITY_SENTINEL} ${ENTITY_SENTINEL} ${ENTITY_SENTINEL} 重点写测试规范`, entities, 0)
    ).toEqual({
      kind: 'message',
      text: '重点写测试规范',
      skills: [{ name: 'browser' }, { name: 'browser', pluginId: 'bundled:web', ref: 'bundled:web:browser' }],
      command: { name: 'init' }
    })
  })
})
