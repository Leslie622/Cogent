/** Linux desktop entry 解析：只取 [Desktop Entry]，候选要能真正启动。 */
import { describe, expect, it } from 'vitest'
import { parseDesktopEntry, parseGioMime, selectLinuxApplications } from '../../../../src/node/file-open-with/linux-desktop-entry'

describe('desktop entry 解析', () => {
  it('只取 [Desktop Entry] 分组，忽略动作分组与注释', () => {
    const fields = parseDesktopEntry([
      '# comment',
      '[Desktop Entry]',
      'Type=Application',
      'Name=Text Editor',
      'Name[zh_CN]=文本编辑器',
      'Exec=gnome-text-editor %U',
      'Icon=org.gnome.TextEditor',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Exec=gnome-text-editor --new-window'
    ].join('\n'))
    expect(fields).toMatchObject({ Type: 'Application', Name: 'Text Editor', Exec: 'gnome-text-editor %U' })
    expect(fields['Name[zh_CN]']).toBe('文本编辑器')
    expect(fields.Exec).not.toContain('--new-window')
  })

  it('GIO 输出解析出默认项与注册/推荐项并去重', () => {
    const listing = parseGioMime([
      'Default application for “text/plain”: org.gnome.TextEditor.desktop',
      'Registered applications:',
      '\torg.gnome.TextEditor.desktop',
      '\tvim.desktop',
      'Recommended applications:',
      '\torg.gnome.TextEditor.desktop',
      '\torg.gnome.Gedit.desktop'
    ].join('\n'))
    expect(listing.defaultId).toBe('org.gnome.TextEditor.desktop')
    expect(listing.ids).toEqual(['org.gnome.TextEditor.desktop', 'vim.desktop', 'org.gnome.Gedit.desktop'])
  })

  it('过滤不可启动的候选，默认项标记唯一，图标只认绝对路径', async () => {
    const entries = [
      { path: '/usr/share/applications/a.desktop', id: 'a.desktop', fields: { Type: 'Application', Name: 'A', Exec: 'a %f', Icon: '/usr/share/icons/a.png' } },
      { path: '/usr/share/applications/b.desktop', id: 'b.desktop', fields: { Type: 'Application', Name: 'B', Exec: 'b %f', Icon: 'theme-name' } },
      { path: '/usr/share/applications/hidden.desktop', id: 'hidden.desktop', fields: { Type: 'Application', Name: 'Hidden', Exec: 'h', Hidden: 'true' } },
      { path: '/usr/share/applications/nonapp.desktop', id: 'nonapp.desktop', fields: { Type: 'Link', Name: 'Link' } },
      { path: '/usr/share/applications/noexec.desktop', id: 'noexec.desktop', fields: { Type: 'Application', Name: 'No Exec' } },
      { path: '/usr/share/applications/missing.desktop', id: 'missing.desktop', fields: { Type: 'Application', Name: 'Missing', Exec: 'm', TryExec: 'm-bin' } },
      { path: '/usr/share/applications/dbus.desktop', id: 'dbus.desktop', fields: { Type: 'Application', Name: 'DBus', DBusActivatable: 'true' } }
    ]
    const applications = await selectLinuxApplications(entries, 'a.desktop', executable => Promise.resolve(executable !== 'm-bin'))
    expect(applications.map(application => application.identity)).toEqual([
      'linux-desktop:a.desktop',
      'linux-desktop:b.desktop',
      'linux-desktop:dbus.desktop'
    ])
    expect(applications[0]).toMatchObject({ key: '/usr/share/applications/a.desktop', isDefault: true, iconPath: '/usr/share/icons/a.png' })
    expect(applications[1]).not.toHaveProperty('iconPath')
    expect(applications[1]?.isDefault).toBe(false)
  })
})
