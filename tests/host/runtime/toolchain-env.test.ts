/** 专用入口环境与用户系统解释器正交；overlay 定址在用户可写 STORAGE_ROOT，字体接入原生引擎。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { delimiter, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { applyToolchainEnvironment, describeToolchain, resolveToolchainLayout } from '../../../src/host/runtime/toolchain-env'
import { resolveOfficeFontDirectories } from '../../../src/host/runtime/office/engine'
import { currentToolchainTarget } from '../../../src/node/runtime-toolchain'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('toolchain environment', () => {
  it('不注入共享 CA 变量，完整保留用户/企业已有证书配置', () => {
    const layout = { ready: true, binDir: '/managed/bin', nodePackages: [] }
    const empty: NodeJS.ProcessEnv = { PATH: '/user/bin' }
    applyToolchainEnvironment(layout, empty)
    for (const key of ['SSL_CERT_FILE', 'GIT_SSL_CAINFO', 'CURL_CA_BUNDLE']) expect(empty[key]).toBeUndefined()
    const configured: NodeJS.ProcessEnv = { PATH: '/user/bin', SSL_CERT_FILE: '/enterprise/python.pem', GIT_SSL_CAINFO: '/enterprise/git.pem', CURL_CA_BUNDLE: '/enterprise/curl.pem' }
    applyToolchainEnvironment(layout, configured)
    expect(configured).toMatchObject({ SSL_CERT_FILE: '/enterprise/python.pem', GIT_SSL_CAINFO: '/enterprise/git.pem', CURL_CA_BUNDLE: '/enterprise/curl.pem' })
  })

  it('只前置专用 bin，保留用户 PATH、NODE_OPTIONS、NODE_PATH 和 Python 环境', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/user/bin',
      NODE_OPTIONS: '--trace-warnings',
      NODE_PATH: '/project/node_modules',
      PYTHONPATH: '/venv/lib',
      PYTHONHOME: '/venv',
      VIRTUAL_ENV: '/venv'
    }
    applyToolchainEnvironment(
      {
        ready: true,
        binDir: '/runtime/shims',
        nodeBin: '/runtime/node',
        officeBin: '/runtime/shims/cogent-office',
        fontsDir: '/runtime/fonts',
        overlayDir: '/user-storage/runtime-overlay/abc',
        nodePackages: ['docx']
      },
      env
    )
    expect(env.PATH).toBe(`/runtime/shims${delimiter}/user/bin`)
    expect(env).toMatchObject({
      NODE_OPTIONS: '--trace-warnings',
      NODE_PATH: '/project/node_modules',
      PYTHONPATH: '/venv/lib',
      PYTHONHOME: '/venv',
      VIRTUAL_ENV: '/venv',
      COGENT_OFFICE: '/runtime/shims/cogent-office',
      COGENT_OFFICE_FONTS_DIR: '/runtime/fonts',
      COGENT_PYTHON_OVERLAY: '/user-storage/runtime-overlay/abc'
    })
    expect(env.PATH).not.toContain('/runtime/node')
  })

  it('resolveToolchainLayout 将 overlay 定址到用户 STORAGE_ROOT 而非只读安装目录，并输出清晰提示词', () => {
    const base = mkdtempSync(join(tmpdir(), 'cogent-tc-env-'))
    roots.push(base)
    const runtimeDir = join(base, 'readonly-app', 'resources', 'runtime')
    const storageRoot = join(base, 'user-storage')
    const target = currentToolchainTarget()
    const ext = process.platform === 'win32' ? '.exe' : ''
    const lockId = 'f'.repeat(64)
    const tcDir = join(runtimeDir, 'toolchain', target)
    mkdirSync(join(runtimeDir, target, 'bin'), { recursive: true })
    mkdirSync(join(tcDir, 'bin'), { recursive: true })
    mkdirSync(join(tcDir, 'fonts'), { recursive: true })
    mkdirSync(join(tcDir, 'python', ...(process.platform === 'win32' ? [] : ['bin'])), { recursive: true })
    writeFileSync(join(runtimeDir, target, 'bin', `node${ext}`), '')
    writeFileSync(join(tcDir, 'bin', `cogent-node${ext}`), '')
    writeFileSync(join(tcDir, 'bin', `cogent-python${ext}`), '')
    writeFileSync(join(tcDir, 'bin', `cogent-office${ext}`), '')
    writeFileSync(join(tcDir, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3'), '')
    writeFileSync(
      join(tcDir, 'runtime.json'),
      JSON.stringify({
        version: 2,
        target,
        lockId,
        nodeVersion: '22.23.5',
        pythonVersion: '3.12.14',
        nodePackages: { docx: '9.5.1', pptxgenjs: '4.0.1' },
        pythonPackages: { pypdf: '7.2.0', pdfplumber: '0.11.11' }
      })
    )

    const prevTcDir = process.env.COGENT_TOOLCHAIN_DIR
    delete process.env.COGENT_TOOLCHAIN_DIR
    try {
      const layout = resolveToolchainLayout(runtimeDir, storageRoot)
      expect(layout.ready).toBe(true)
      expect(layout.overlayDir).toBe(join(storageRoot, 'runtime-overlay', lockId))
      expect(layout.overlayDir).not.toContain('readonly-app')
      expect(layout.fontsDir).toBe(join(tcDir, 'fonts'))
      expect(layout.officeBin).toBe(join(tcDir, 'bin', `cogent-office${ext}`))
      expect(layout.fallbackBinDir).toBe(join(tcDir, 'fallback-bin'))
      if (process.platform === 'win32') expect(layout.bashPath).toBe(join(tcDir, 'bash', 'usr', 'bin', 'bash.exe'))

      const prompt = describeToolchain(layout)!
      expect(prompt).toContain('不含 npm')
      expect(prompt).toContain('cogent-python')
      expect(prompt).toContain('cogent-office')
      expect(prompt).toContain('COGENT_OFFICE_FONTS_DIR')
      // 预装库清单是客观环境陈述：说明它的用途，并把读取附件文字指向内置 read_attachment，
      // 避免模型一看到 pdfplumber/pdf 解析库就绕过专用工具手写脚本
      expect(prompt).toContain('预装库供技能脚本或确需自定义处理时编写脚本使用')
      expect(prompt).toContain('读取用户附件的文字内容用 read_attachment 即可')
      expect(prompt).not.toContain('尚未启用')
      expect(prompt).not.toContain('内网镜像')
      expect(prompt).not.toContain('导入离线工具链')
    } finally {
      if (prevTcDir !== undefined) process.env.COGENT_TOOLCHAIN_DIR = prevTcDir
    }
  })

  it('Host与main共用平台映射，macOS不读取Linux目录，显式指定其他平台也拒绝', () => {
    const runtime = mkdtempSync(join(tmpdir(), 'cogent-tc-platform-')); roots.push(runtime)
    const foreign = join(runtime, 'toolchain', 'linux-x64')
    mkdirSync(foreign, { recursive: true })
    writeFileSync(join(foreign, 'runtime.json'), JSON.stringify({ version: 2, target: 'linux-x64', lockId: 'f'.repeat(64), nodePackages: {}, pythonPackages: {} }))
    const native = process
    vi.stubGlobal('process', new Proxy(native, { get: (target, field): unknown => field === 'platform' ? 'darwin' : field === 'arch' ? 'x64' : Reflect.get(target, field, target) }))
    vi.stubEnv('COGENT_TOOLCHAIN_DIR', undefined)
    expect(resolveToolchainLayout(runtime).toolchainDir).toBeUndefined()
    vi.stubEnv('COGENT_TOOLCHAIN_DIR', foreign)
    expect(() => resolveToolchainLayout(runtime)).toThrow('平台与当前系统不符')
  })

  it('专用入口前置、标准解释器后置兜底，重复应用不改变用户 PATH 优先级', () => {
    const layout = { ready: true, binDir: '/managed/bin', fallbackBinDir: '/managed/fallback-bin', nodePackages: [] }
    const env = { PATH: ['/project/.venv/bin', '/user/python', '/managed/bin', '/managed/fallback-bin'].join(delimiter) }
    applyToolchainEnvironment(layout, env)
    const expected = ['/managed/bin', '/project/.venv/bin', '/user/python', '/managed/fallback-bin'].join(delimiter)
    expect(env.PATH).toBe(expected)
    applyToolchainEnvironment(layout, env)
    expect(env.PATH).toBe(expected)
  })

  it.skipIf(process.platform !== 'win32')('WindowsApps 位于标准名兜底之后，GNU 命令优先于 System32 同名命令', () => {
    const env = { Path: 'C:\\Windows\\System32;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Python;C:\\project\\.venv\\Scripts', SystemRoot: 'C:\\Windows' }
    applyToolchainEnvironment({ ready: true, binDir: 'C:\\managed\\bin', fallbackBinDir: 'C:\\managed\\fallback-bin',
      bashBinDirs: ['C:\\managed\\bash\\usr\\bin'], nodePackages: [] }, env)
    expect(env.Path.split(';')).toEqual(['C:\\managed\\bin', 'C:\\Python', 'C:\\project\\.venv\\Scripts',
      'C:\\managed\\fallback-bin', 'C:\\managed\\bash\\usr\\bin', 'C:\\Windows\\System32', 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps'])
  })

  it('resolveOfficeFontDirectories 合并随包字体目录与平台系统默认字体目录', () => {
    const winDirs = resolveOfficeFontDirectories('C:\\Cogent\\fonts', { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u')
    expect(winDirs[0]).toBe('C:\\Cogent\\fonts')
    expect(winDirs).toContain('C:\\Windows\\Fonts')
    expect(winDirs).toContain('C:\\Users\\u\\AppData\\Local\\Microsoft\\Windows\\Fonts')

    const linuxDirs = resolveOfficeFontDirectories('/opt/cogent/fonts', { XDG_DATA_DIRS: '/usr/local/share:/usr/share', XDG_DATA_HOME: '/home/u/.local/share' }, 'linux', '/home/u')
    expect(linuxDirs[0]).toBe('/opt/cogent/fonts')
    expect(linuxDirs).toContain('/usr/share/fonts')
    expect(linuxDirs).toContain('/home/u/.local/share/fonts')
  })
})
