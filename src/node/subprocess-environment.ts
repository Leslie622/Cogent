/** 默认子进程只继承操作系统/工具定位变量；应用凭据与注入开关必须由显式配置授予。 */
const SYSTEM_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER', 'LOGNAME',
  'APPDATA', 'LOCALAPPDATA', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'XDG_RUNTIME_DIR',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'FONTCONFIG_FILE', 'FONTCONFIG_PATH',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'COGENT_RUNTIME_READY', 'COGENT_NODE', 'COGENT_NODE_TOOLS', 'COGENT_BASH', 'COGENT_PYTHON', 'COGENT_OFFICE',
  'COGENT_PYTHON_OVERLAY', 'COGENT_OFFICE_FONTS_DIR', 'COGENT_RUNTIME_RESOURCES_DIR'
])

export function subprocessEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined && (SYSTEM_ENV.has(entry[0].toUpperCase()) || /^LC_[A-Z_]+$/.test(entry[0].toUpperCase()))))
}
