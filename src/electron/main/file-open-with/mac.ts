/** macOS 适配器：LaunchServices 是唯一来源，用系统自带 osascript 读 NSWorkspace。 */
import { sanitizeApplications } from '../../../node/file-open-with/contract'
import type { FileApplicationAdapter, NativeFileApplication } from '../../../node/file-open-with/contract'
import type { RunNative } from './windows'

/**
 * JXA：`URLsForApplicationsToOpenURL` 给出可打开该文件的全部应用，
 * `URLForApplicationToOpenURL` 给出系统默认；bundle identifier 作身份，用于同名多副本去重。
 */
export const MAC_APPLICATION_QUERY = `
ObjC.import('AppKit')
function run(argv) {
  var file = $.NSURL.fileURLWithPath(argv[0])
  var workspace = $.NSWorkspace.sharedWorkspace
  var urls = workspace.URLsForApplicationsToOpenURL(file)
  var defaultUrl = workspace.URLForApplicationToOpenURL(file)
  var defaultPath = defaultUrl ? ObjC.unwrap(defaultUrl.URLByResolvingSymlinksInPath.path) : ''
  var result = []
  for (var i = 0; i < urls.count; i++) {
    var url = urls.objectAtIndex(i)
    var bundle = $.NSBundle.bundleWithURL(url)
    var path = ObjC.unwrap(url.URLByResolvingSymlinksInPath.path)
    if (!path) continue
    var bundleId = bundle.bundleIdentifier ? ObjC.unwrap(bundle.bundleIdentifier) : ''
    var name = bundle.objectForInfoDictionaryKey('CFBundleDisplayName')
    if (!name) name = bundle.objectForInfoDictionaryKey('CFBundleName')
    var version = bundle.objectForInfoDictionaryKey('CFBundleShortVersionString')
    result.push({
      key: path,
      iconPath: path,
      identity: bundleId ? 'darwin-bundle:' + bundleId.toLowerCase() : 'darwin-path:' + path,
      version: version ? ObjC.unwrap(version) : '',
      name: name ? ObjC.unwrap(name) : ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(url.path)),
      isDefault: path === defaultPath
    })
  }
  return JSON.stringify(result)
}`

export function createMacAdapter(run: RunNative): FileApplicationAdapter {
  return {
    async query(path): Promise<NativeFileApplication[]> {
      const output = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_APPLICATION_QUERY, path])
      try {
        // 输出来自系统脚本，仍按不可信 JSON 校验（sanitize 会保留 iconPath 供 main 取图）。
        return sanitizeApplications(JSON.parse(output.replace(/^\uFEFF/, '').trim()))
      } catch {
        return []
      }
    },
    async open(application: NativeFileApplication, path: string): Promise<void> {
      await run('/usr/bin/open', ['-a', application.key, '--', path])
    }
  }
}
