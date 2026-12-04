/** Windows 关联查询输出：默认标记只认 effective 关联的 ProgID/AppID/可执行路径。 */
import { describe, expect, it } from 'vitest'
import { applyWindowsDefaultAssociation, parseWindowsApplications, type WindowsFileApplication } from '../../../../src/node/file-open-with/windows-parse'

const app = (key: string, extra: Partial<WindowsFileApplication> = {}): WindowsFileApplication => ({
  key, name: key, isDefault: false, ...extra
})

describe('Windows 关联输出解析', () => {
  it('非 JSON、坏形状与坏记录都降级为空，不抛给菜单', () => {
    expect(parseWindowsApplications('not json')).toEqual([])
    expect(parseWindowsApplications('[]')).toEqual([])
    expect(parseWindowsApplications('{"applications":"x"}')).toEqual([])
    expect(parseWindowsApplications('{"applications":[{},null,{"key":"C:\\\\a.exe","name":""},{"key":"C:\\\\b.exe","name":"B"}]}')).toMatchObject([
      { key: 'C:\\b.exe', name: 'B', isDefault: false }
    ])
  })

  it('默认标记按 ProgID → AppID → 可执行路径逐级收窄，大小写不敏感', () => {
    const applications = [
      app('C:\\Program Files\\Code\\Code.exe', { name: 'Visual Studio Code', progId: 'VSCode.md', appId: 'Microsoft.VisualStudioCode' }),
      app('C:\\Windows\\notepad.exe', { name: 'Notepad', progId: 'AppX.notepad', appId: 'Microsoft.WindowsNotepad' }),
      app('C:\\Tools\\other.exe', { name: 'Other', progId: 'Other.md' })
    ]
    const byProgId = applyWindowsDefaultAssociation(applications, { progId: 'vscode.MD' })
    expect(byProgId.filter(application => application.isDefault).map(application => application.name)).toEqual(['Visual Studio Code'])
    const byAppId = applyWindowsDefaultAssociation(applications, { appId: 'microsoft.windowsnotepad' })
    expect(byAppId.filter(application => application.isDefault).map(application => application.name)).toEqual(['Notepad'])
    const byExecutable = applyWindowsDefaultAssociation(applications, { executable: 'C:/Tools/Other.exe' })
    expect(byExecutable.filter(application => application.isDefault).map(application => application.name)).toEqual(['Other'])
  })

  it('高优先级命中多个候选时用下一级继续收窄；仍不唯一就不标默认', () => {
    const applications = [
      app('C:\\A\\same.exe', { name: 'A', appId: 'Shared.App' }),
      app('C:\\B\\same.exe', { name: 'B', appId: 'Shared.App' })
    ]
    expect(applyWindowsDefaultAssociation(applications, { appId: 'shared.app' }).every(application => !application.isDefault)).toBe(true)
    const narrowed = applyWindowsDefaultAssociation(applications, { appId: 'shared.app', executable: 'C:\\B\\same.exe' })
    expect(narrowed.filter(application => application.isDefault).map(application => application.name)).toEqual(['B'])
  })

  it('没有有效默认信息时不猜：列表顺序与首项都不能当默认', () => {
    const applications = [app('C:\\A\\a.exe', { name: 'A', progId: 'A.x' }), app('C:\\B\\b.exe', { name: 'B', progId: 'B.x' })]
    expect(applyWindowsDefaultAssociation(applications, null).some(application => application.isDefault)).toBe(false)
    expect(applyWindowsDefaultAssociation(applications, { progId: 'Missing.x' }).some(application => application.isDefault)).toBe(false)
  })

  it('结构完整的 JSON 解析出应用与默认标记', () => {
    const text = JSON.stringify({
      applications: [
        { key: 'D:\\VSCode\\Code.exe', name: 'Visual Studio Code', identity: 'windows-executable:d:\\vscode\\code.exe', progId: 'VSCode.md', appId: 'Microsoft.VisualStudioCode', iconDataUrl: null },
        { key: 'E:\\ima\\ima.copilot.exe', name: 'ima', identity: 'windows-executable:e:\\ima\\ima.copilot.exe', progId: 'imaMD.x', appId: null }
      ],
      defaultAssociation: { progId: 'VSCode.md', appId: 'Microsoft.VisualStudioCode', executable: 'D:\\VSCode\\Code.exe' }
    })
    expect(parseWindowsApplications(text)).toMatchObject([
      { key: 'D:\\VSCode\\Code.exe', name: 'Visual Studio Code', isDefault: true },
      { key: 'E:\\ima\\ima.copilot.exe', name: 'ima', isDefault: false }
    ])
  })
})
