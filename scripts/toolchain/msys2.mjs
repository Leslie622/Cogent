/**
 * Windows 声明式 MSYS2 + Git for Windows（ucrt64 拆分包）工具箱：
 * pacman DB 解析 → 确定性依赖闭包（含 %PROVIDES% 虚拟包与禁止包守卫）→ 锁表 v3 钉板 → 许可优先解压 → PE32+ Import Table 静态校验 → postExtract。
 * 仓库缓存与安装包之间只经 toolchain.lock.json 传递：装配期不再访问 DB，只按钉板的 .pkg.tar.{zst,xz} 下载并校验 SHA-256。
 */
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, linkSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync, cpSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import * as zlib from 'node:zlib'
import { NOTICE_TEMPLATE, buildBundledSourcesManifest, normalizeShellSourceManifest } from './source-manifest.mjs'

export const MSYS2_REPO_KEYS = ['git-for-windows', 'msys', 'ucrt64']
export const FALLBACK_COMMANDS = ['python3', 'python', 'pip3', 'pip', 'node']
export const DEFAULT_REPO_ORDER = ['git-for-windows', 'msys', 'ucrt64']
export const DEFAULT_REPOS = {
  'git-for-windows': {
    dbUrl: 'https://raw.githubusercontent.com/git-for-windows/pacman-repo/refs/heads/x86_64/git-for-windows-x86_64.db',
    pkgBaseUrl: 'https://raw.githubusercontent.com/git-for-windows/pacman-repo/refs/heads/x86_64/',
    releasesApi: 'https://api.github.com/repos/git-for-windows/pacman-repo/releases?per_page=100'
  },
  msys: {
    dbUrl: 'https://repo.msys2.org/msys/x86_64/msys.db',
    pkgBaseUrl: 'https://repo.msys2.org/msys/x86_64/',
    srcBaseUrl: 'https://repo.msys2.org/msys/sources/'
  },
  ucrt64: {
    dbUrl: 'https://repo.msys2.org/mingw/ucrt64/ucrt64.db',
    pkgBaseUrl: 'https://repo.msys2.org/mingw/ucrt64/',
    srcBaseUrl: 'https://repo.msys2.org/mingw/sources/'
  }
}
export const DEFAULT_FORBIDDEN_PACKAGES = [
  'perl', 'vim', 'nano', 'mintty', 'less', 'openssh', 'gnupg', 'subversion', 'tig', 'winpty',
  'mingw-w64-ucrt-x86_64-git-perl', 'mingw-w64-ucrt-x86_64-git-credential-manager', 'mingw-w64-ucrt-x86_64-git-lfs',
  'mingw-w64-ucrt-x86_64-git-gui', 'mingw-w64-ucrt-x86_64-gitk', 'mingw-w64-ucrt-x86_64-git-send-email',
  'mingw-w64-ucrt-x86_64-git-subtree', 'mingw-w64-ucrt-x86_64-git-for-windows-addons', 'mingw-w64-ucrt-x86_64-git-doc-html',
  'mingw-w64-ucrt-x86_64-git-doc-man', 'mingw-w64-ucrt-x86_64-git-svn', 'mingw-w64-ucrt-x86_64-git-cvs', 'mingw-w64-ucrt-x86_64-git-p4',
  'mingw-w64-ucrt-x86_64-tcl', 'mingw-w64-ucrt-x86_64-tk', 'mingw-w64-ucrt-x86_64-gtk3', 'mingw-w64-ucrt-x86_64-qt5',
  'mingw-w64-ucrt-x86_64-credential-manager', 'mingw-w64-x86_64-git'
]
export const DEFAULT_IGNORE_DEPENDENCIES = [
  { package: 'mingw-w64-ucrt-x86_64-git', dependency: 'vim', reason: 'Cogent 只以非交互方式调用 git（commit/merge 均 -m/-F），不随包编辑器；用户 ~/.gitconfig 的 core.editor 优先级更高' },
  { package: 'gzip', dependency: 'less', reason: 'zless 仅在交互分页时调用 less；无头 Agent 使用 zcat/gunzip/zdiff' },
  { package: 'mingw-w64-ucrt-x86_64-ca-certificates', dependency: 'mingw-w64-ucrt-x86_64-p11-kit', reason: 'p11-kit 的 trust.exe 仅用于安装期 update-ca-trust 重新生成证书束；Cogent 用纯 Node 按码元序合并随包锚点 PEM' }
]
export const DEFAULT_PROVIDES_PREFERENCE = ['mingw-w64-ucrt-x86_64-curl-winssl', 'sh']
export const LICENSE_NAME_RE = /^(?:LICENSE|LICENCE|COPYING|COPYRIGHT|NOTICE|UNLICENSE|CYGWIN_LICENSE|.*(?:LICENSE|LICENCE|COPYING|COPYRIGHT|NOTICE|EXCEPTION))(?:\..+)?$/i
export const PACKAGE_METADATA_FILES = new Set(['.PKGINFO', '.MTREE', '.BUILDINFO', '.INSTALL', '.CHANGELOG', '.SRCINFO'])
export const WINDOWS_SYSTEM_DLL_RE = /^(?:api-ms-win-|ext-ms-)/i
export const WINDOWS_SYSTEM_DLLS = new Set([
  'kernel32.dll', 'ntdll.dll', 'user32.dll', 'advapi32.dll', 'ws2_32.dll', 'bcrypt.dll', 'bcryptprimitives.dll', 'crypt32.dll', 'secur32.dll',
  'shell32.dll', 'ole32.dll', 'oleaut32.dll', 'shlwapi.dll', 'version.dll', 'winmm.dll', 'gdi32.dll', 'comdlg32.dll', 'comctl32.dll',
  'dbghelp.dll', 'iphlpapi.dll', 'userenv.dll', 'netapi32.dll', 'wtsapi32.dll', 'powrprof.dll', 'setupapi.dll', 'cfgmgr32.dll', 'mpr.dll',
  'imm32.dll', 'uxtheme.dll', 'dwmapi.dll', 'propsys.dll', 'rpcrt4.dll', 'msvcrt.dll', 'ucrtbase.dll', 'ncrypt.dll', 'cryptbase.dll',
  'sechost.dll', 'imagehlp.dll', 'psapi.dll', 'shcore.dll', 'normaliz.dll', 'authz.dll', 'wintrust.dll', 'msi.dll', 'opengl32.dll',
  'winsta.dll', 'cabinet.dll', 'winscard.dll', 'wlanapi.dll', 'dnsapi.dll', 'ntdsapi.dll', 'rstrtmgr.dll', 'avrt.dll', 'msimg32.dll',
  'oledlg.dll', 'comsvcs.dll', 'usp10.dll', 'd2d1.dll', 'dwrite.dll', 'shobjidl_core.dll', 'windows.storage.dll', 'wintypes.dll',
  'kernelbase.dll', 'sspicli.dll', 'samcli.dll', 'logoncli.dll', 'cryptsp.dll', 'devobj.dll', 'wininet.dll', 'wldap32.dll'
])
const SHA256_RE = /^[a-f0-9]{64}$/

export function digestBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** pacman `desc` 文本：`%KEY%` 后每行一个值，空行分段；多值字段以数组返回，单值字段取首值。 */
export function parseDesc(text) {
  const fields = {}
  let current = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line.startsWith('%') && line.endsWith('%')) { current = line.slice(1, -1); fields[current] = []; continue }
    if (current && line.length > 0) fields[current].push(line)
  }
  const single = key => fields[key]?.[0]
  if (!single('NAME') || !single('VERSION') || !single('FILENAME') || !SHA256_RE.test(single('SHA256SUM') ?? '')) {
    throw new Error(`pacman desc 缺少 NAME/VERSION/FILENAME/SHA256SUM：${single('NAME') ?? text.slice(0, 80)}`)
  }
  return {
    name: single('NAME'),
    base: single('BASE') ?? single('NAME'),
    version: single('VERSION'),
    filename: single('FILENAME'),
    sha256: single('SHA256SUM'),
    bytes: Number(single('CSIZE') ?? 0),
    isize: Number(single('ISIZE') ?? 0),
    arch: single('ARCH'),
    description: single('DESC'),
    url: single('URL'),
    licenses: fields.LICENSE ?? [],
    depends: fields.DEPENDS ?? [],
    optionalDepends: fields.OPTDEPENDS ?? [],
    provides: fields.PROVIDES ?? [],
    conflicts: fields.CONFLICTS ?? [],
    replaces: fields.REPLACES ?? [],
    builddate: single('BUILDDATE')
  }
}

/** `name`、`name>=1.2`、`name=1.2-3` → { name, op, version }。 */
export function parseDepend(spec) {
  const match = /^([A-Za-z0-9@._+~-]+?)(?:(>=|<=|=|<|>)([A-Za-z0-9._:+~-]+))?$/.exec(spec.trim())
  if (!match) throw new Error(`无法解析 pacman 依赖：${spec}`)
  return { name: match[1], op: match[2], version: match[3] }
}

/** pacman vercmp：epoch、`~` 排在最前，数字段按数值、字母段按字典序比较；`-pkgrel` 作为最后一段。 */
export function vercmp(a, b) {
  const split = version => {
    const [epoch, rest] = version.includes(':') ? version.split(/:(.+)/) : ['0', version]
    const base = rest.includes('-') ? rest.slice(0, rest.lastIndexOf('-')) : rest
    const rel = rest.includes('-') ? rest.slice(rest.lastIndexOf('-') + 1) : '0'
    return { epoch: Number(epoch), parts: tokenize(base), rel }
  }
  const tokenize = text => {
    const out = []
    let buffer = ''
    for (const ch of text) {
      if (/[0-9]/.test(ch) === /[0-9]/.test(buffer[0] ?? ch) && buffer.length > 0) buffer += ch
      else { if (buffer) out.push(buffer); buffer = ch }
    }
    if (buffer) out.push(buffer)
    return out
  }
  const compareParts = (left, right) => {
    const n = Math.max(left.length, right.length)
    for (let i = 0; i < n; i++) {
      const l = left[i] ?? ''
      const r = right[i] ?? ''
      if (l === r) continue
      if (l === '~' || r === '~') return l === '~' ? -1 : 1
      if (l === '' || r === '') return l === '' ? -1 : 1
      if (/^[0-9]+$/.test(l) && /^[0-9]+$/.test(r)) {
        const ln = l.replace(/^0+/, '') || '0'
        const rn = r.replace(/^0+/, '') || '0'
        if (ln === rn) continue
        return ln.length === rn.length ? (ln < rn ? -1 : 1) : ln.length < rn.length ? -1 : 1
      }
      return l < r ? -1 : 1
    }
    return 0
  }
  const va = split(a)
  const vb = split(b)
  if (va.epoch !== vb.epoch) return va.epoch < vb.epoch ? -1 : 1
  const base = compareParts(va.parts, vb.parts)
  if (base !== 0) return base
  return compareParts(tokenize(va.rel), tokenize(vb.rel))
}

export function satisfies(desc, dep) {
  if (!dep.op) return true
  const provided = desc.name === dep.name ? undefined : (desc.provides ?? []).map(parseDepend).find(item => item.name === dep.name)
  if (desc.name !== dep.name && !provided?.version) return false
  const cmp = vercmp(provided?.version ?? desc.version, dep.version)
  if (dep.op === '=') return cmp === 0
  if (dep.op === '>=') return cmp >= 0
  if (dep.op === '<=') return cmp <= 0
  if (dep.op === '>') return cmp > 0
  if (dep.op === '<') return cmp < 0
  throw new Error(`未知版本约束：${dep.op}`)
}

/** 解包 DB tar（zst/xz/gz 由 bsdtar/GNU tar 自动识别）后读取每个包目录下的 desc 文件。 */
export function extractTarEntries(tarBin, archive, destDir) {
  mkdirSync(destDir, { recursive: true })
  let result = spawnSync(tarBin, ['-xf', archive, '-C', destDir], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  // 老版 Windows bsdtar 无 zstd：构建期 Node 24 自带解码，无需额外二进制或桌面运行时依赖。
  if (result.status !== 0 && archive.endsWith('.zst') && /zstd|unsupported|unrecognized/i.test(result.stderr ?? '')) {
    if (!zlib.zstdDecompressSync) throw new Error('zstd 解包需要 Node 24 或支持 zstd 的 tar')
    const uncompressed = `${destDir}.tar`
    try {
      writeFileSync(uncompressed, zlib.zstdDecompressSync(readFileSync(archive)))
      result = spawnSync(tarBin, ['-xf', uncompressed, '-C', destDir], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
    } finally {
      rmSync(uncompressed, { force: true })
    }
  }
  if (result.status !== 0) throw new Error(`tar 解包失败 ${archive}：${result.stderr || result.error}`)
  return destDir
}

export function loadPacmanDbDirectory(dir) {
  const packages = new Map()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const descFile = join(dir, entry.name, 'desc')
    if (!existsSync(descFile)) continue
    const desc = parseDesc(readFileSync(descFile, 'utf8'))
    const previous = packages.get(desc.name)
    if (previous && vercmp(previous.version, desc.version) >= 0) continue
    packages.set(desc.name, desc)
  }
  return packages
}

export function windowsTarBin() {
  return process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
}

/**
 * 确定性闭包：按 repoOrder 查找依赖名；命中 %PROVIDES% 时按 providesPreference 选定（否则报错要求维护者裁决）；
 * 版本约束不满足、禁止包命中、无提供者均作为 problems 返回，不猜测。
 */
export function resolveClosure({ databases, repoOrder = DEFAULT_REPO_ORDER, base, direct, ignoreDependencies = DEFAULT_IGNORE_DEPENDENCIES, providesPreference = DEFAULT_PROVIDES_PREFERENCE, forbiddenPackages = DEFAULT_FORBIDDEN_PACKAGES }) {
  const problems = []
  const resolved = new Map()
  const ignored = []
  /** 候选 = 精确同名包 + %PROVIDES% 提供者；providesPreference 中列出的包优先（用于 Schannel 版 curl 等裁决），其次仓库顺序，再取最高版本。 */
  const findProvider = (name, requiredBy, dep, requestedRepo) => {
    const candidates = []
    for (const repo of repoOrder) {
      if (requestedRepo && repo !== requestedRepo) continue
      const db = databases[repo]
      if (!db) continue
      if (db.has(name)) candidates.push({ repo, desc: db.get(name), exact: true })
      for (const desc of db.values()) if (desc.provides.some(spec => parseDepend(spec).name === name)) candidates.push({ repo, desc, exact: false })
    }
    const compatible = candidates.filter(item => !dep || satisfies(item.desc, dep))
    if (compatible.length === 0) return null
    const preferred = compatible.filter(item => providesPreference.includes(item.desc.name))
    const pool = preferred.length > 0 ? preferred : compatible
    const rank = item => [providesPreference.indexOf(item.desc.name), repoOrder.indexOf(item.repo), Number(!item.exact)]
    const compare = (a, b) => {
      const ra = rank(a)
      const rb = rank(b)
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i]
      return vercmp(b.desc.version, a.desc.version)
    }
    pool.sort(compare)
    // 同一名次出现不同提供者才需要维护者裁决（例如两个仓库各自Provides 且无精确同名包）。
    if (pool.length > 1 && pool.some(item => item.desc.name !== pool[0].desc.name && rank(item).join('/') === rank(pool[0]).join('/'))) {
      problems.push(`${requiredBy} 依赖的 ${name} 有多个同级候选（${[...new Set(pool.filter(item => rank(item).join('/') === rank(pool[0]).join('/')).map(item => item.desc.name))].join(', ')}），请在 shell.providesPreference 中裁决`)
    }
    return pool[0]
  }
  const visit = (name, requiredBy, dep, requestedRepo) => {
    const existing = resolved.get(name)
    if (existing) {
      if (!existing.requiredBy.includes(requiredBy)) existing.requiredBy.push(requiredBy)
      if (dep && !satisfies(existing, dep)) problems.push(`${requiredBy} 需要 ${dep.name}${dep.op}${dep.version}，但闭包已固定 ${existing.name} ${existing.version}`)
      return
    }
    const ignoredRule = ignoreDependencies.find(rule => rule.dependency === name && (!rule.package || rule.package === requiredBy))
    if (ignoredRule) { ignored.push({ ...ignoredRule, resolved: false }); return }
    const found = findProvider(name, requiredBy, dep, requestedRepo)
    if (!found) { problems.push(`${requiredBy} 依赖的 ${name} 在所有仓库中均未找到`); return }
    const { repo, desc } = found
    const key = desc.name
    if (resolved.has(key)) {
      const already = resolved.get(key)
      if (!already.requiredBy.includes(requiredBy)) already.requiredBy.push(requiredBy)
      if (dep && !satisfies(already, dep)) problems.push(`${requiredBy} 需要 ${dep.name}${dep.op}${dep.version}，但闭包已固定 ${already.name} ${already.version}`)
      return
    }
    if (forbiddenPackages.includes(desc.name)) {
      problems.push(`${requiredBy} → ${desc.name} ${desc.version} 命中禁止包（${repo}）`)
      return
    }
    if (dep && !satisfies(desc, dep)) { problems.push(`${requiredBy} 需要 ${name}${dep.op}${dep.version}，仓库只有 ${desc.version}`); return }
    const entry = {
      name: desc.name,
      base: desc.base,
      version: desc.version,
      repo,
      filename: desc.filename,
      sha256: desc.sha256,
      bytes: desc.bytes,
      isize: desc.isize,
      depends: desc.depends,
      provides: desc.provides,
      licenses: desc.licenses,
      requiredBy: [requiredBy]
    }
    resolved.set(key, entry)
    for (const spec of desc.depends) {
      const child = parseDepend(spec)
      visit(child.name, `${desc.name}`, child)
    }
  }
  for (const item of base) visit(item.name, '<base>', parseDepend(item.name + (item.spec ?? '')), item.repo)
  for (const item of direct) visit(item.name, `<direct:${item.layer}>`, parseDepend(item.name + (item.spec ?? '')), item.repo)
  return { packages: [...resolved.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)), ignored, problems }
}

/** 许可优先解压过滤：第一优先级无条件保留；第二优先级跳过文档/头文件/非 en-zh locale/导入库/元数据。 */
export function classifyPackagePath(relPath, licenseFiles = []) {
  const path = relPath.replaceAll('\\', '/').replace(/^\.\//, '')
  const segments = path.split('/')
  const base = segments.at(-1)
  if (segments.length === 1 && PACKAGE_METADATA_FILES.has(base)) return { decision: 'skip', reason: 'package-metadata' }
  if (licenseFiles.includes(path)) return { decision: 'license', reason: 'declared' }
  if (segments.includes('licenses') || segments.includes('licences')) return { decision: 'license', reason: 'share/licenses' }
  if (LICENSE_NAME_RE.test(base)) return { decision: 'license', reason: 'license-filename' }
  const [, ...rest] = segments
  const joined = rest.join('/')
  if (/^(?:share\/(?:man|doc|info|gtk-doc|aclocal|cmake[^/]*|readline|vim|nano|terminfo|bash-completion|git\/(?:doc|web-git)))(?:\/|$)/.test(joined)) return { decision: 'skip', reason: `docs:${joined.split('/')[0]}/${joined.split('/')[1]}` }
  // 终端能力数据库只服务交互式 ncurses/readline 程序（less/vim 不随包）；gawk 以 -f/脚本方式运行不需要。
  if (/^(?:lib\/terminfo|share\/tabset)\//.test(joined)) return { decision: 'skip', reason: 'terminfo' }
  if (/^include\//.test(joined)) return { decision: 'skip', reason: 'include' }
  if (/^share\/locale\//.test(joined) && !/^share\/locale\/(?:en|zh)[^/]*\//.test(joined)) return { decision: 'skip', reason: 'locale' }
  if (/^lib\/pkgconfig\//.test(joined) || /^share\/pkgconfig\//.test(joined)) return { decision: 'skip', reason: 'pkgconfig' }
  if (/\.(?:pdb|a|la|def|pc|m4|h|hpp|hxx|in|am|ac|xs|pyc|pod)$/i.test(base) && !/^usr\/bin\//.test(path)) return { decision: 'skip', reason: 'dev-file' }
  if (/\.(?:exe|dll)$/i.test(base) && /-pdb\.dll$/i.test(base)) return { decision: 'skip', reason: 'pdb' }
  return { decision: 'keep', reason: '' }
}

/** 包内链接可实体化复制；真实目标必须留在解包根内，目录链接不得形成环。 */
export function listFilesRecursive(dir) {
  const out = []
  if (!existsSync(dir)) return out
  const root = realpathSync.native(dir)
  const walk = (current, ancestors = new Set()) => {
    const real = realpathSync.native(current)
    if (ancestors.has(real)) throw new Error(`包内目录链接成环：${current}`)
    const parents = new Set([...ancestors, real])
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) {
        const target = realpathSync.native(full)
        const rel = relative(root, target)
        if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error(`包内链接越界：${full}`)
        const stat = statSync(target)
        if (stat.isDirectory()) walk(full, parents)
        else if (stat.isFile()) out.push(full)
        else throw new Error(`包内链接目标不是普通文件或目录：${full}`)
      } else if (entry.isDirectory()) walk(full, parents)
      else if (entry.isFile()) out.push(full)
    }
  }
  walk(dir)
  return out
}

/**
 * 解压单个包到 scratch，按过滤规则把保留文件合并进 root；返回保留/跳过明细与许可文件清单。
 * 同名文件冲突视为打包错误（pacman 闭包不应有两个包提供同一路径）。
 */
export function extractPackageIntoRoot({ tarBin, archive, scratch, root, licenseFiles = [] }) {
  rmSync(scratch, { recursive: true, force: true })
  extractTarEntries(tarBin, archive, scratch)
  const kept = []
  const skipped = {}
  const licenses = []
  let keptBytes = 0
  for (const file of listFilesRecursive(scratch)) {
    const rel = relative(scratch, file).split(sep).join('/')
    const verdict = classifyPackagePath(rel, licenseFiles)
    if (verdict.decision === 'skip') { skipped[verdict.reason] = (skipped[verdict.reason] ?? 0) + 1; continue }
    const dest = join(root, ...rel.split('/'))
    if (existsSync(dest)) throw new Error(`包内路径与已有文件冲突：${rel}`)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(file, dest, { dereference: true })
    const bytes = statSync(dest).size
    keptBytes += bytes
    kept.push(rel)
    if (verdict.decision === 'license') licenses.push(rel)
  }
  rmSync(scratch, { recursive: true, force: true })
  return { kept, keptBytes, skipped, licenses: licenses.sort() }
}

/**
 * pacman 包内以硬链接共享同一二进制（git-upload-pack/git-receive-pack/git.exe 等同一 5 MiB 文件；git-remote-* 同一 3.4 MiB 文件），
 * bsdtar 在 Windows 上会展开成完整副本。按内容摘要把重复文件改为 NTFS 硬链接（失败则保留副本），保证与上游分发包体一致。
 */
export function dedupeHardlinks(root) {
  const groups = new Map()
  for (const file of listFilesRecursive(root)) {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size === 0 || stat.nlink > 1) continue
    const key = `${stat.size}:${digestBytes(readFileSync(file))}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(file)
  }
  let linked = 0
  let savedBytes = 0
  const failures = []
  for (const files of groups.values()) {
    if (files.length < 2) continue
    const [canonical, ...duplicates] = files.sort()
    for (const duplicate of duplicates) {
      try {
        rmSync(duplicate)
        linkSync(canonical, duplicate)
        linked += 1
        savedBytes += statSync(canonical).size
      } catch (error) {
        failures.push(`${duplicate}: ${error instanceof Error ? error.message : String(error)}`)
        cpSync(canonical, duplicate)
      }
    }
  }
  return { groups: [...groups.values()].filter(files => files.length > 1).length, linked, savedBytes, failures }
}

/** 表观字节数与按 inode 去重后的字节数（硬链接只计一次），与 du -sb 口径一致。 */
export function directoryBytesUnique(root) {
  const seen = new Set()
  let apparent = 0
  let unique = 0
  for (const file of listFilesRecursive(root)) {
    const stat = statSync(file, { bigint: true })
    apparent += Number(stat.size)
    const key = `${stat.dev}:${stat.ino}`
    if (seen.has(key)) continue
    seen.add(key)
    unique += Number(stat.size)
  }
  return { apparent, unique }
}

// ---------- PE32+ Import Table 静态扫描 ----------

function rvaToOffset(sections, rva) {
  for (const section of sections) {
    const size = Math.max(section.virtualSize, section.rawSize)
    if (rva >= section.virtualAddress && rva < section.virtualAddress + size) {
      return section.rawPointer + (rva - section.virtualAddress)
    }
  }
  return null
}

function readCString(buf, offset) {
  let end = offset
  while (end < buf.length && buf[end] !== 0) end++
  return buf.subarray(offset, end).toString('latin1')
}

/** 解析 PE 的 Import Table 与 Delay-Import Table，返回导入 DLL 名（小写）。 */
export function readPeImports(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) throw new Error('不是 PE 文件（缺 MZ）')
  const peOffset = buf.readUInt32LE(0x3c)
  if (peOffset + 26 > buf.length) throw new Error('PE Header 越界')
  if (buf.readUInt32LE(peOffset) !== 0x00004550) throw new Error('不是 PE 文件（缺 PE\\0\\0）')
  const coff = peOffset + 4
  const sectionCount = buf.readUInt16LE(coff + 2)
  const optionalSize = buf.readUInt16LE(coff + 16)
  const optional = coff + 20
  const magic = buf.readUInt16LE(optional)
  if (![0x20b, 0x10b].includes(magic) || optionalSize < (magic === 0x20b ? 112 : 96) || optional + optionalSize > buf.length) throw new Error('PE Optional Header 非法')
  const directoryOffset = optional + (magic === 0x20b ? 112 : 96)
  const directoryCount = buf.readUInt32LE(optional + (magic === 0x20b ? 108 : 92))
  const sectionTable = optional + optionalSize
  if (sectionTable + sectionCount * 40 > buf.length || directoryOffset + directoryCount * 8 > optional + optionalSize) throw new Error('PE 目录或节表越界')
  const sections = []
  for (let i = 0; i < sectionCount; i++) {
    const at = sectionTable + i * 40
    sections.push({ virtualSize: buf.readUInt32LE(at + 8), virtualAddress: buf.readUInt32LE(at + 12), rawSize: buf.readUInt32LE(at + 16), rawPointer: buf.readUInt32LE(at + 20) })
  }
  const imports = new Set()
  const readDirectory = (index) => {
    if (directoryCount <= index) return
    const rva = buf.readUInt32LE(directoryOffset + index * 8)
    if (rva === 0) return
    const offset = rvaToOffset(sections, rva)
    if (offset === null) return
    if (index === 1) {
      for (let at = offset; at + 20 <= buf.length; at += 20) {
        const nameRva = buf.readUInt32LE(at + 12)
        if (nameRva === 0) break
        const nameOffset = rvaToOffset(sections, nameRva)
        if (nameOffset !== null) imports.add(readCString(buf, nameOffset))
      }
    } else if (index === 13) {
      for (let at = offset; at + 32 <= buf.length; at += 32) {
        const nameRva = buf.readUInt32LE(at + 4)
        if (nameRva === 0) break
        const nameOffset = rvaToOffset(sections, nameRva)
        if (nameOffset !== null) imports.add(readCString(buf, nameOffset))
      }
    }
  }
  readDirectory(1)
  readDirectory(13)
  return [...imports].map(name => name.toLowerCase()).sort()
}

/**
 * 校验 bashRoot 下全部 PE 文件的导入 DLL：必须存在于随包搜索路径（同目录、usr/bin、ucrt64/bin、libexec/git-core）
 * 或 Windows 系统 DLL/Api-Set 名单。任一未知缺失即列为 problem。
 */
export function verifyPeDllClosure(bashRoot, { extraSystemDlls = [] } = {}) {
  const searchDirs = ['usr/bin', 'ucrt64/bin', 'ucrt64/libexec/git-core', 'ucrt64/libexec/git-core/git-core', 'mingw64/bin', 'usr/lib', 'ucrt64/lib']
    .map(rel => join(bashRoot, rel))
    .filter(existsSync)
  const bundled = new Set()
  for (const dir of searchDirs) for (const entry of readdirSync(dir)) if (/\.(?:dll|exe)$/i.test(entry)) bundled.add(entry.toLowerCase())
  const pathDlls = new Set(['usr/bin', 'ucrt64/bin'].flatMap(rel => existsSync(join(bashRoot, rel)) ? readdirSync(join(bashRoot, rel)).map(name => name.toLowerCase()) : []))
  const systemDlls = new Set([...WINDOWS_SYSTEM_DLLS, ...extraSystemDlls.map(name => name.toLowerCase())])
  const problems = []
  let scanned = 0
  const missing = new Map()
  for (const dir of searchDirs) {
    const localFiles = new Set(readdirSync(dir).map(name => name.toLowerCase()))
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:dll|exe)$/i.test(entry.name)) continue
      scanned += 1
      const imports = readPeImports(readFileSync(join(dir, entry.name)))
      for (const dll of imports) {
        if (pathDlls.has(dll) || localFiles.has(dll)) continue
        if (systemDlls.has(dll) || WINDOWS_SYSTEM_DLL_RE.test(dll)) continue
        const key = `${relative(bashRoot, dir).split(sep).join('/')}/${entry.name}`
        missing.set(dll, [...(missing.get(dll) ?? []), key])
      }
    }
  }
  for (const [dll, importers] of [...missing].sort()) problems.push(`缺失 DLL ${dll}（被 ${importers.slice(0, 3).join(', ')}${importers.length > 3 ? ` 等 ${importers.length} 个` : ''} 导入）`)
  return { ok: problems.length === 0, scanned, problems, bundled: [...bundled].sort() }
}

// ---------- postExtract ----------

/** 最小确定性 fstab + nsswitch：/tmp 走用户临时目录（安装目录可只读）；HOME/shell 先取环境变量再取 Windows 用户目录，保证用户 ~/.gitconfig 优先于随包系统配置。 */
export function writeMsys2Fstab(bashRoot) {
  const fstab = [
    '# Generated by Cogent prepare-toolchain (msys2-fstab).',
    'none / cygdrive binary,posix=0,noacl,user 0 0',
    'none /tmp usertemp binary,posix=0,noacl 0 0',
    ''
  ].join('\n')
  const nsswitch = [
    '# Generated by Cogent prepare-toolchain (msys2-fstab).',
    'passwd: files db',
    'group: files db',
    '',
    'db_enum: cache builtin',
    '',
    'db_home: env windows cygwin desc',
    'db_shell: env windows',
    'db_gecos: env',
    ''
  ].join('\n')
  mkdirSync(join(bashRoot, 'etc'), { recursive: true })
  writeFileSync(join(bashRoot, 'etc/fstab'), fstab)
  writeFileSync(join(bashRoot, 'etc/nsswitch.conf'), nsswitch)
  for (const dir of ['dev', 'tmp', 'proc']) mkdirSync(join(bashRoot, dir), { recursive: true })
  return { fstab: 'etc/fstab', nsswitch: 'etc/nsswitch.conf', mountPoints: ['dev', 'tmp', 'proc'] }
}

/**
 * 纯 Node 复现 update-ca-trust 的 server-auth 过滤：解析随包 p11-kit-object-v1 信任源（Mozilla ca-bundle.trust.crt），
 * 仅收录 trusted: true、允许 TLS server-auth 且尚未触及 distrust-after 的证书，按码元序拼成 PEM 束；
 * 不运行 p11-kit trust.exe，也不依赖其 DLL 闭包。
 */
export function writeUcrt64CaBundle(bashRoot, { now = new Date() } = {}) {
  const sources = [
    join(bashRoot, 'ucrt64/share/pki/ca-trust-source/ca-bundle.trust.crt'),
    join(bashRoot, 'etc/pki/ca-trust-source/ca-bundle.trust.crt')
  ].filter(existsSync)
  if (sources.length === 0) throw new Error('随包缺少 ca-trust-source/ca-bundle.trust.crt，无法生成证书束')
  const blocks = new Map()
  let excluded = 0
  for (const source of sources) {
    const filtered = filterServerCaCertificates(readFileSync(source, 'utf8'), { now })
    excluded += filtered.excluded
    for (const pem of filtered.certificates) blocks.set(pem, true)
  }
  if (blocks.size < 100) throw new Error(`随包 CA 证书束仅解析出 ${blocks.size} 个可信证书（来源 ${sources.length} 个信任源，排除 ${excluded} 个）`)
  const bundle = [...blocks.keys()].sort().join('\n') + '\n'
  const outputs = ['ucrt64/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem', 'ucrt64/etc/ssl/certs/ca-bundle.crt', 'ucrt64/etc/ssl/cert.pem', 'usr/ssl/certs/ca-bundle.crt']
  for (const rel of outputs) {
    mkdirSync(dirname(join(bashRoot, rel)), { recursive: true })
    writeFileSync(join(bashRoot, rel), bundle)
  }
  return { certificates: blocks.size, excluded, sha256: digestBytes(Buffer.from(bundle)), outputs }
}

/** p11-kit 将用途限制作为公钥对应的扩展对象保存，不能只读证书块上的 trusted 标记。 */
export function filterServerCaCertificates(text, { now } = {}) {
  if (!now || !Number.isFinite(now.getTime())) throw new Error('CA 信任快照日期非法')
  const chunks = text.replace(/\r\n/g, '\n').split('[p11-kit-object-v1]').slice(1)
  const compact = pem => pem.replace(/\s/g, '')
  const restrictions = new Map()
  const serverOid = Buffer.from([6, 8, 43, 6, 1, 5, 5, 7, 3, 1])
  const anyPurposeOid = Buffer.from([6, 4, 85, 29, 37, 0])
  for (const chunk of chunks) {
    if (!/^object-id: 2\.5\.29\.37$/m.test(chunk)) continue
    const key = chunk.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/)?.[0]
    const value = chunk.match(/^value: "([^"]*)"$/m)?.[1]
    if (!key || !value) throw new Error('CA 用途限制对象缺少公钥或 DER 扩展')
    const der = Buffer.from(value.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1')
    restrictions.set(compact(key), der.includes(serverOid) || der.includes(anyPurposeOid))
  }
  const certificates = []
  let excluded = 0
  for (const chunk of chunks) {
    const pem = chunk.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)?.[0]
    if (!pem) continue
    const cert = new X509Certificate(pem)
    const publicKey = compact(cert.publicKey.export({ type: 'spki', format: 'pem' }).toString())
    const purposeAllowed = restrictions.get(publicKey) !== false && (!cert.keyUsage || cert.keyUsage.some(oid => ['1.3.6.1.5.5.7.3.1', '2.5.29.37.0'].includes(oid)))
    const distrust = /^nss-server-distrust-after: "([^"]*)"$/m.exec(chunk)?.[1] ?? '%00'
    const deadline = distrust === '%00' ? null : new Date(distrust.replace(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/, '20$1-$2-$3T$4:$5:$6Z'))
    if (deadline && !Number.isFinite(deadline.getTime())) throw new Error('CA distrust-after 日期非法')
    if (!/^trusted: true$/m.test(chunk) || !purposeAllowed || (deadline && deadline.getTime() <= now.getTime())) { excluded++; continue }
    certificates.push(pem)
  }
  return { certificates, excluded }
}

/**
 * 仅写随包系统级 gitconfig：不设置 http.sslCAInfo（随包 curl-winssl 走 Schannel/Windows 证书库，MSYS 风格路径在 bash 外无法解析）、
 * 不设置编辑器（Cogent 只以 -m/-F 非交互调用 git）；绝不向 Host 环境注入 SSL_CERT_FILE/GIT_SSL_CAINFO，用户 ~/.gitconfig 与环境变量优先级更高。
 * curl-winssl 仅支持 Schannel；生成的 PEM 束供显式选择该信任源的 TLS 工具使用，不给 Git 配置不受支持的 backend。
 */
export function writeUcrt64DefaultGitconfig(bashRoot) {
  const content = [
    '# Generated by Cogent prepare-toolchain (ucrt64-default-gitconfig). System level: user ~/.gitconfig overrides.',
    '[core]',
    '\tsymlinks = false',
    '\tfscache = true',
    '[credential]',
    '\thelper =',
    '[init]',
    '\tdefaultBranch = main',
    ''
  ].join('\n')
  mkdirSync(join(bashRoot, 'etc'), { recursive: true })
  writeFileSync(join(bashRoot, 'etc/gitconfig'), content)
  return { gitconfig: 'etc/gitconfig' }
}

export const POST_EXTRACT_STEPS = {
  'msys2-fstab': writeMsys2Fstab,
  'ucrt64-ca-bundle': writeUcrt64CaBundle,
  'ucrt64-default-gitconfig': writeUcrt64DefaultGitconfig
}

export function applyPostExtract(bashRoot, steps, { caTrustDate } = {}) {
  const results = {}
  for (const step of steps) {
    const fn = POST_EXTRACT_STEPS[step]
    if (!fn) throw new Error(`未知的 postExtract 步骤：${step}`)
    results[step] = step === 'ucrt64-ca-bundle' ? fn(bashRoot, { now: new Date(caTrustDate) }) : fn(bashRoot)
  }
  return results
}

// ---------- 源码反查 ----------

/** 复用同名同版本钉板；新版本按 MSYS2 source 包名或 Git for Windows Release 资产下载后登记摘要。 */
export async function resolvePackageSources({ entry, repos, download, githubReleaseAssets, reuse }) {
  const key = `${entry.name} ${entry.version}`
  const fromReuse = reuse?.[key]
  if (fromReuse && fromReuse.length > 0) return fromReuse
  const repoConfig = repos[entry.repo]
  const candidates = []
  if (repoConfig.srcBaseUrl) {
    for (const name of [...new Set([entry.base, entry.name])]) for (const ext of ['src.tar.zst', 'src.tar.gz', 'src.tar.xz']) candidates.push({ url: `${repoConfig.srcBaseUrl}${name}-${entry.version}.${ext}`, archive: `${name}-${entry.version}.${ext}` })
  }
  if (repoConfig.releasesApi && githubReleaseAssets) {
    const asset = githubReleaseAssets.get(`${entry.base}-${entry.version}.src.tar.gz`)
    if (asset) candidates.push({ url: asset.browser_download_url, archive: asset.name })
  }
  for (const candidate of candidates) {
    try {
      const file = await download(candidate.url, undefined, candidate.archive)
      const bytes = await readFile(file)
      return [{ role: 'upstream', archive: candidate.archive, url: candidate.url, sha256: digestBytes(bytes), bytes: bytes.length }]
    } catch (error) {
      if (!/HTTP 404|Not Found/.test(error instanceof Error ? error.message : String(error))) throw error
    }
  }
  throw new Error(`无法反查 ${key} 的对应源码（尝试：${candidates.map(item => item.url).join(', ') || '无'}）`)
}


// ---------- 锁表 v3 编排 ----------

export const MSYS2_REQUIRED_FILES = [
  'usr/bin/bash.exe', 'usr/bin/sh.exe', 'usr/bin/msys-2.0.dll',
  'usr/bin/find.exe', 'usr/bin/sort.exe', 'usr/bin/sed.exe', 'usr/bin/awk.exe',
  'usr/bin/tar.exe', 'usr/bin/cp.exe', 'usr/bin/mkdir.exe',
  'ucrt64/etc/ssl/certs/ca-bundle.crt',
  'etc/fstab', 'etc/nsswitch.conf', 'etc/gitconfig', 'etc/package-versions.txt'
]
export const GIT_REQUIRED_FILES = ['ucrt64/bin/git.exe', 'ucrt64/libexec/git-core/git.exe']
export const SHELL_BASE = [
  { name: 'msys2-runtime', purpose: 'MSYS2 POSIX 兼容层与 msys-2.0.dll（Git for Windows 构建）' },
  { name: 'filesystem', purpose: '标准 /etc、/usr 目录骨架' }
]
export const SHELL_DIRECT = [
  { name: 'bash', layer: 'shell-core', purpose: '统一非登录 Bash 解释器' },
  { name: 'coreutils', layer: 'shell-core', purpose: 'ls/cp/mv/rm/sort/head/tail/mkdir 等基础命令' },
  { name: 'findutils', layer: 'shell-core', purpose: 'find/xargs' },
  { name: 'grep', layer: 'shell-core', purpose: '文本检索' },
  { name: 'sed', layer: 'shell-core', purpose: '流编辑器' },
  { name: 'gawk', layer: 'shell-core', purpose: '字段文本处理' },
  { name: 'tar', layer: 'shell-core', purpose: '归档读写' },
  { name: 'gzip', layer: 'shell-core', purpose: 'gzip 压缩解压' },
  { name: 'bzip2', layer: 'shell-core', purpose: 'bzip2 压缩解压' },
  { name: 'diffutils', layer: 'shell-core', purpose: 'diff/cmp' },
  { name: 'file', layer: 'shell-core', purpose: '文件类型识别' },
  { name: 'which', layer: 'shell-core', purpose: '命令定位' },
  { name: 'mingw-w64-ucrt-x86_64-ca-certificates', layer: 'shell-core', purpose: '锁定 Mozilla TLS 根证书信任源' },
  { name: 'mingw-w64-ucrt-x86_64-git', layer: 'shell-git', purpose: '方案 A：拆分版最小 Git（仅标准名兜底）' }
]
export const SHELL_POST_EXTRACT = ['msys2-fstab', 'ucrt64-ca-bundle', 'ucrt64-default-gitconfig']

async function fetchBytes(url, { timeoutMs = 300_000 } = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'cogent-toolchain' } })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

export async function downloadCached({ url, sha256, fileName, cacheDir, bytes }) {
  const file = join(cacheDir, fileName)
  // 尚未钉板摘要的源码必须重新获取，不能把旧的同名文件作为信任根。
  if (sha256 && existsSync(file)) {
    const cached = readFileSync(file)
    if (digestBytes(cached) === sha256 && (bytes === undefined || cached.length === bytes)) return file
  }
  const data = await fetchBytes(url)
  if (sha256 && digestBytes(data) !== sha256) throw new Error(`SHA-256 不符：${fileName}`)
  if (bytes !== undefined && data.length !== bytes) throw new Error(`字节数不符：${fileName}（期望 ${bytes}，实际 ${data.length}）`)
  mkdirSync(cacheDir, { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(temporary, data, { flag: 'wx' })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
  return file
}

/** 下载三份 pacman DB 并解析；记录各自 SHA-256 供锁表钉板（DB 变化即意味着闭包需要复核）。 */
export async function fetchRepoDatabases({ repos, repoOrder, cacheDir, tarBin, expectedSha256 = {} }) {
  mkdirSync(cacheDir, { recursive: true })
  const databases = {}
  const records = {}
  for (const key of repoOrder) {
    const url = repos[key].dbUrl
    const data = await fetchBytes(url)
    const sha256 = digestBytes(data)
    const scratch = join(cacheDir, `${key}-db`)
    rmSync(scratch, { recursive: true, force: true })
    const dbFile = join(cacheDir, `${key}.db`)
    writeFileSync(dbFile, data)
    extractTarEntries(tarBin, dbFile, scratch)
    databases[key] = loadPacmanDbDirectory(scratch)
    records[key] = { url, sha256, bytes: data.length, packages: databases[key].size, changed: expectedSha256[key] !== undefined && expectedSha256[key] !== sha256 }
  }
  return { databases, records }
}

/** 下载闭包内每个包并解压扫描许可文件（第一优先级判定的实际落盘清单），钉板 URL/SHA-256/字节数。 */
export async function pinShellClosure({ closure, repos, cacheDir, tarBin, scratchRoot }) {
  const packages = []
  for (const entry of closure.packages) {
    const url = `${repos[entry.repo].pkgBaseUrl}${entry.filename}`
    const file = await downloadCached({ url, sha256: entry.sha256, fileName: entry.filename, cacheDir, bytes: entry.bytes })
    const scratch = join(scratchRoot, `pin-${entry.name}`)
    rmSync(scratch, { recursive: true, force: true })
    extractTarEntries(tarBin, file, scratch)
    const licenseFiles = []
    for (const pkgFile of listFilesRecursive(scratch)) {
      const rel = relative(scratch, pkgFile).split(sep).join('/')
      if (classifyPackagePath(rel).decision === 'license') licenseFiles.push(rel)
    }
    rmSync(scratch, { recursive: true, force: true })
    packages.push({
      name: entry.name,
      base: entry.base,
      version: entry.version,
      repo: entry.repo,
      filename: entry.filename,
      url,
      sha256: entry.sha256,
      bytes: entry.bytes,
      isize: entry.isize,
      licenses: entry.licenses,
      licenseFiles: licenseFiles.sort(),
      depends: entry.depends.map(spec => parseDepend(spec)),
      provides: entry.provides,
      ...shellProvenance(entry.requiredBy)
    })
  }
  return packages
}

/** 分页读取 pacman-repo 的 GitHub Release 资产（每页 100 个部署），直到找齐所需源码包名或翻完。 */
export async function fetchGithubReleaseAssets(releasesApi, wanted = new Set()) {
  const assets = new Map()
  for (let page = 1; page <= 10; page++) {
    const url = `${releasesApi}&page=${page}`
    const response = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'cogent-toolchain' }, signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error(`读取 pacman-repo releases 失败：${url} HTTP ${response.status}`)
    const releases = await response.json()
    if (!Array.isArray(releases) || releases.length === 0) break
    for (const release of releases) for (const asset of release.assets ?? []) if (!assets.has(asset.name)) assets.set(asset.name, asset)
    if ([...wanted].every(name => assets.has(name))) break
  }
  return assets
}

export function sourceArchiveName(entry) {
  return `${entry.base}-${entry.version}.src.tar.gz`
}

/** 为每个钉板包反查对应源码：复用既有钉板 → v2 索引 → MSYS2 sources/ → Git for Windows Release 资产；每项都经真实下载校验。 */
export async function resolveShellSources({ packages, repos, cacheDir, previousPackages = [], log = () => {} }) {
  const previous = new Map(previousPackages.map(item => [`${item.name} ${item.version}`, item.sources ?? []]))
  const wanted = new Set(packages.filter(item => repos[item.repo].releasesApi && !previous.get(`${item.name} ${item.version}`)?.length).map(item => sourceArchiveName(item)))
  const releaseAssets = wanted.size > 0 ? await fetchGithubReleaseAssets(repos[packages.find(item => repos[item.repo].releasesApi).repo].releasesApi, wanted) : new Map()
  const resolved = []
  for (const entry of packages) {
    const sources = await resolvePackageSources({ entry, repos, download: (url, sha, name) => downloadCached({ url, sha256: sha, fileName: name, cacheDir }), githubReleaseAssets: releaseAssets, reuse: Object.fromEntries(previous) })
    const key = `${entry.name} ${entry.version}`
    log(`${key}: ${sources.map(item => item.role).join('+')}`)
    resolved.push({ ...entry, sources })
  }
  return resolved
}

/** 生成锁表 v3 的 shell 段（含 DB 钉板、声明、豁免与钉板闭包）。 */
export async function updateShellLock({ lock, cacheDir, tarBin, direct = SHELL_DIRECT, base = SHELL_BASE, log = () => {} }) {
  const previous = lock?.version === 3 ? lock.shell : undefined
  const repos = { ...DEFAULT_REPOS, ...(previous?.repos ?? {}) }
  const repoOrder = previous?.repoOrder ?? DEFAULT_REPO_ORDER
  const ignoreDependencies = previous?.ignoreDependencies ?? DEFAULT_IGNORE_DEPENDENCIES
  const providesPreference = previous?.providesPreference ?? DEFAULT_PROVIDES_PREFERENCE
  const forbiddenPackages = previous?.forbiddenPackages ?? DEFAULT_FORBIDDEN_PACKAGES
  const postExtract = previous?.postExtract ?? SHELL_POST_EXTRACT
  const { databases, records } = await fetchRepoDatabases({ repos, repoOrder, cacheDir, tarBin, expectedSha256: Object.fromEntries(Object.entries(previous?.repos ?? {}).map(([key, value]) => [key, value.dbSha256])) })
  for (const [key, record] of Object.entries(records)) log(`${key}: ${record.packages} 个包，DB ${record.sha256.slice(0, 12)}${record.changed ? '（已变化）' : ''}`)
  const closure = resolveClosure({ databases, repoOrder, base, direct, ignoreDependencies, providesPreference, forbiddenPackages })
  if (closure.problems.length > 0) throw new Error(`闭包解析失败：\n  - ${closure.problems.join('\n  - ')}`)
  for (const item of closure.ignored) log(`豁免依赖边 ${item.package} → ${item.dependency}：${item.reason}`)
  const pinned = await pinShellClosure({ closure, repos, cacheDir, tarBin, scratchRoot: join(cacheDir, 'scratch') })
  const sourced = await resolveShellSources({ packages: pinned, repos, cacheDir, previousPackages: previous?.targets?.['win-x64']?.packages ?? [], log })
  const { packages, licenseTexts } = await pinMissingLicenseTexts({ packages: sourced, cacheDir: dirname(cacheDir), tarBin, log })
  const shell = {
    provider: 'msys2-pacman',
    repos: Object.fromEntries(repoOrder.map(key => [key, { dbUrl: repos[key].dbUrl, dbSha256: records[key].sha256, dbBytes: records[key].bytes, pkgBaseUrl: repos[key].pkgBaseUrl, ...(repos[key].srcBaseUrl ? { srcBaseUrl: repos[key].srcBaseUrl } : {}), ...(repos[key].releasesApi ? { releasesApi: repos[key].releasesApi } : {}) }])),
    repoOrder,
    base,
    direct,
    ignoreDependencies,
    providesPreference,
    forbiddenPackages,
    postExtract,
    caTrustDate: new Date().toISOString(),
    targets: {
      'win-x64': {
        packages,
        summary: shellSummary(packages)
      }
    }
  }
  return { shell, licenseTexts }
}

/** 从钉板源码收集许可字节；候选校验前不写仓库，随锁表提交时才发布这些轻量文本。 */
export async function pinMissingLicenseTexts({ packages, cacheDir, tarBin, log = () => {} }) {
  const collected = new Map()
  const licenseTexts = new Map()
  const result = []
  for (const pkg of packages) {
    if (pkg.licenseFiles.length) { result.push(pkg); continue }
    const source = pkg.sources.find(item => item.role === 'upstream')
    if (!source) throw new Error(`${pkg.name} 缺少用于补齐许可正文的源码`)
    if (!collected.has(source.sha256)) {
      const file = await downloadCached({ url: source.url, sha256: source.sha256, bytes: source.bytes, fileName: source.archive, cacheDir })
      const scratch = join(cacheDir, `license-extract-${process.pid}`)
      try {
        collected.set(source.sha256, collectSourceLicenseTexts({ tarBin, archive: file, scratch }))
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    }
    const texts = collected.get(source.sha256)
    if (!texts.length) throw new Error(`${pkg.name} 的对应源码中未找到许可正文：${source.archive}`)
    const licenseAssets = texts.map(({ path, bytes }) => {
      const sha256 = digestBytes(bytes)
      const file = `licenses/msys2/${sha256}.txt`
      licenseTexts.set(file, bytes)
      return { file, path: `usr/share/licenses/cogent/${pkg.name}/${path.split('/').at(-1)}-${sha256.slice(0, 12)}.txt`, sha256, sourceArchive: source.archive, sourcePath: path }
    }).filter((item, idx, items) => items.findIndex(other => other.path === item.path) === idx)
    log(`${pkg.name}: 从 ${source.archive} 补齐 ${licenseAssets.length} 份许可正文`)
    result.push({ ...pkg, licenseFiles: licenseAssets.map(item => item.path).sort(), licenseAssets })
  }
  return { packages: result, licenseTexts }
}

/** 只解出许可文件与嵌套源码归档，避免把数百 MB 开发树写入仓库；返回原文和来源路径。 */
export function collectSourceLicenseTexts({ tarBin, archive, scratch }, depth = 0, prefix = '') {
  if (depth > 3) throw new Error(`源码归档嵌套超过 3 层：${archive}`)
  mkdirSync(scratch, { recursive: true })
  const listing = spawnSync(tarBin, ['-tf', archive], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  if (listing.status !== 0 && archive.endsWith('.zst') && /zstd|unsupported|unrecognized/i.test(listing.stderr ?? '') && zlib.zstdDecompressSync) {
    const uncompressed = join(scratch, 'source.tar')
    try {
      writeFileSync(uncompressed, zlib.zstdDecompressSync(readFileSync(archive)))
      return collectSourceLicenseTexts({ tarBin, archive: uncompressed, scratch }, depth, prefix)
    } finally {
      rmSync(uncompressed, { force: true })
    }
  }
  if (listing.status !== 0) throw new Error(`源码归档清单读取失败：${archive}: ${listing.stderr}`)
  const names = listing.stdout.split(/\r?\n/).filter(Boolean)
  const licenses = names.filter(path => /(?:^|\/)(?:LICENSE[^/]*|LICENCE[^/]*|COPYING[^/]*|COPYRIGHT[^/]*|[^/]*EXCEPTION[^/]*)$/i.test(path) && !/\.(?:c|cc|cpp|h|png|xml|po|py|js)$/i.test(path))
  // filesystem 上游未提供独立 LICENSE；保留声明 BSD-3-Clause/维护者的配方及原有 CC0 头部。
  if (names.includes('filesystem/PKGBUILD')) licenses.push('filesystem/PKGBUILD', 'filesystem/profile')
  const nested = depth === 0 ? names.filter(path => /\.(?:tar\.(?:gz|xz|bz2|zst)|tgz)$/.test(path) && path.split('/').length <= 3) : []
  const selected = [...new Set([...licenses, ...nested])].sort()
  for (const name of selected) if (name.startsWith('/') || name.includes('\\') || name.includes(':') || name.split('/').includes('..')) throw new Error(`源码归档路径非法：${name}`)
  if (selected.length) {
    const extracted = spawnSync(tarBin, ['-xf', archive, '-C', scratch, '--', ...selected], { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    if (extracted.status !== 0) throw new Error(`许可提取失败：${archive}: ${extracted.stderr}`)
  }
  const texts = []
  for (const [index, name] of selected.entries()) {
    const file = join(scratch, name)
    if (!statSync(file).isFile()) continue
    if (licenses.includes(name)) {
      const bytes = readFileSync(file)
      if (bytes.length > 2 * 1024 * 1024) throw new Error(`许可文本超过 2 MiB：${name}`)
      texts.push({ path: prefix + name, bytes })
    }
    if (nested.includes(name)) texts.push(...collectSourceLicenseTexts({ tarBin, archive: file, scratch: join(scratch, `nested-${index}`) }, depth + 1, prefix + name + '/'))
  }
  return texts
}

/** 首次钉板与离线删除共用来源规范化，闭包遍历标记不泄漏进锁表。 */
function shellProvenance(requiredBy) {
  return {
    requiredBy: requiredBy.map(item => item.replace(/^<direct:/, 'direct:').replace(/^<base>$/, 'base').replace(/>$/, '')),
    layer: requiredBy.find(item => item.startsWith('<direct:'))?.slice(8, -1) ?? (requiredBy.includes('<base>') ? 'base' : 'transitive')
  }
}

/** remove 只对已钉板包重求闭包，自动回收孤立依赖，无需访问可变的上游 DB。 */
export function pruneShellLock(shell, direct) {
  const pinned = shell.targets['win-x64'].packages
  const databases = Object.fromEntries(shell.repoOrder.map(key => [key, new Map()]))
  for (const pkg of pinned) databases[pkg.repo].set(pkg.name, {
    ...pkg, depends: pkg.depends.map(dep => typeof dep === 'string' ? dep : dep.name + (dep.op ?? '') + (dep.version ?? ''))
  })
  const closure = resolveClosure({ ...shell, databases, direct })
  if (closure.problems.length > 0) throw new Error(closure.problems.join('\n'))
  const packages = closure.packages.map(pkg => ({ ...pinned.find(item => item.name === pkg.name), ...shellProvenance(pkg.requiredBy) }))
  return { ...shell, direct, targets: { 'win-x64': { packages, summary: shellSummary(packages) } } }
}

export function shellSummary(packages) {
  const sources = new Map(packages.flatMap(pkg => pkg.sources.map(src => [src.archive, src])))
  return { packages: packages.length, downloadBytes: packages.reduce((sum, item) => sum + item.bytes, 0), sourceBytes: [...sources.values()].reduce((sum, src) => sum + src.bytes, 0) }
}

/** 按锁表 v3 装配 bash/：逐包下载校验 → 许可优先解压 → 硬链接去重 → PE 闭包 → postExtract → 源码清单与 NOTICE 模板。 */
export async function assembleMsys2Shell({ repo, lock, staging, download, tarBin, licenseTexts = new Map() }) {
  const shell = lock.shell
  const packages = shell.targets['win-x64'].packages
  const root = join(staging, 'bash')
  const scratch = join(staging, `.msys2-scratch-${process.pid}`)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  const extracted = []
  try {
    for (const pkg of packages) {
      const file = await download(pkg.url, pkg.sha256, pkg.filename)
      const bytes = readFileSync(file)
      if (bytes.length !== pkg.bytes) throw new Error(`字节数不符：${pkg.filename}（锁表 ${pkg.bytes}，实际 ${bytes.length}）`)
      const result = extractPackageIntoRoot({ tarBin, archive: file, scratch, root, licenseFiles: pkg.licenseFiles })
      for (const asset of pkg.licenseAssets ?? []) {
        const bytes = licenseTexts.get(asset.file) ?? readFileSync(join(repo, asset.file))
        if (digestBytes(bytes) !== asset.sha256) throw new Error(`${pkg.name} 的补充许可正文摘要不符：${asset.file}`)
        mkdirSync(dirname(join(root, asset.path)), { recursive: true })
        writeFileSync(join(root, asset.path), bytes)
      }
      for (const declared of pkg.licenseFiles) if (!existsSync(join(root, declared))) throw new Error(`${pkg.name} 声明的许可文件 ${declared} 未随包落盘`)
      extracted.push({ name: pkg.name, version: pkg.version, repo: pkg.repo, kept: result.kept.length, keptBytes: result.keptBytes, skipped: result.skipped, licenses: result.licenses })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  const dedupe = dedupeHardlinks(root)
  const pe = verifyPeDllClosure(root)
  if (!pe.ok) throw new Error(`PE DLL 闭包校验失败：\n  - ${pe.problems.join('\n  - ')}`)
  const post = applyPostExtract(root, shell.postExtract, { caTrustDate: shell.caTrustDate })
  mkdirSync(join(root, 'etc'), { recursive: true })
  writeFileSync(join(root, 'etc/package-versions.txt'), packages.map(pkg => `${pkg.name} ${pkg.version}`).join('\n') + '\n')
  const requiredFiles = [...MSYS2_REQUIRED_FILES, ...(packages.some(pkg => pkg.name === 'mingw-w64-ucrt-x86_64-git') ? GIT_REQUIRED_FILES : [])]
  for (const name of requiredFiles) if (!existsSync(join(root, name))) throw new Error(`装配结果缺少 ${name}`)
  const manifest = normalizeShellSourceManifest(lock, 'win-x64')
  writeFileSync(join(root, 'sources-manifest.json'), JSON.stringify(buildBundledSourcesManifest(manifest), null, 2) + '\n')
  cpSync(join(repo, NOTICE_TEMPLATE), join(root, 'COGENT-NOTICE.txt'))
  const sizes = directoryBytesUnique(root)
  return {
    name: 'MSYS2 + Git for Windows',
    release: manifest.release,
    provider: shell.provider,
    packages: packages.length,
    uniqueBytes: sizes.unique,
    files: listFilesRecursive(root).length,
    peScanned: pe.scanned,
    hardlinks: dedupe.linked,
    caCertificates: post['ucrt64-ca-bundle'].certificates,
    sourceComplete: true,
    sourcePackages: manifest.packages.length,
    sourceCount: manifest.packages.reduce((sum, item) => sum + item.sources.length, 0),
    extracted
  }
}

export function packageVersions(text) {
  const packages = new Map()
  for (const line of text.trim().split(/\r?\n/)) {
    const [name, version] = line.trim().split(/\s+/)
    if (!name || !version) throw new Error(`package-versions.txt 行非法：${line}`)
    if (packages.has(name)) throw new Error(`package-versions.txt 包重复：${name}`)
    packages.set(name, version)
  }
  return [...packages].map(([name, version]) => ({ name, version })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

