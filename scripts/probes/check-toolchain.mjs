/**
 * 托管工具链全量真机探针：
 * 覆盖 CJS/ESM 项目优先、只读直跑（不创建 overlay）、30 个锁定 Python 包 + pip check + 随包 TTF 字体 ReportLab 嵌入、
 * 恶意 pip.ini/PIP_TARGET/PIP_ISOLATED 隔离、同 lockId 换路径重定位、cogent-office CLI 及进程树回收。
 */
import { cp, mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'

const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const root = process.env.COGENT_TEST_TOOLCHAIN ?? resolve('resources/runtime/toolchain', target)
const ext = process.platform === 'win32' ? '.exe' : ''
const bin = (baseRoot, name) => join(baseRoot, 'bin', name + ext)
const taskRoot = await mkdtemp(join(tmpdir(), 'Cogent runtime 中文 '))
const overlayDir = join(taskRoot, 'user-storage', 'runtime-overlay', 'probe')
const nodeBin = resolve('resources/runtime', target, 'bin', `node${ext}`)
const officeWorker = resolve('out/main/office-worker.js')
const env = {
  ...process.env,
  COGENT_PYTHON_OVERLAY: overlayDir,
  COGENT_NODE: nodeBin,
  COGENT_OFFICE_FONTS_DIR: join(root, 'fonts'),
  ...(existsSync(officeWorker) ? { COGENT_OFFICE_WORKER: officeWorker } : {})
}
const rows = []
const coreFilesBefore = new Set(await readdir(join(root, 'python'), { recursive: true }))

function run(name, args, { input, customEnv = env, customRoot = root } = {}) {
  const result = spawnSync(bin(customRoot, name), args, {
    cwd: taskRoot,
    env: customEnv,
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90_000
  })
  if (result.status !== 0) throw new Error(`${name} ${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
  rows.push({ name, args, stdout: result.stdout.trim() })
  return result.stdout.trim()
}

try {
  // 1. Node 工具箱 CJS / ESM / 项目优先
  await writeFile(join(taskRoot, 'sample.cjs'), "console.log(Object.keys(require('docx')).length > 10)")
  await writeFile(join(taskRoot, 'sample.mjs'), "import PptxGenJS from 'pptxgenjs'; console.log(typeof PptxGenJS)")
  await writeFile(join(taskRoot, 'sample.js'), "import ExcelJS from 'exceljs'; console.log(typeof ExcelJS.Workbook)")
  await writeFile(join(taskRoot, 'package.json'), '{"type":"module"}')
  run('cogent-node', ['sample.cjs'])
  run('cogent-node', ['sample.mjs'])
  run('cogent-node', ['sample.js'])
  run('cogent-node', ['--input-type=module'], { input: "import {PDFDocument} from 'pdf-lib'; console.log(typeof PDFDocument)" })
  run('cogent-node', ['--input-type=module', '--eval', "import ExcelJS from 'exceljs'; console.log(typeof ExcelJS.Workbook)"])
  await mkdir(join(taskRoot, 'node_modules/docx'), { recursive: true })
  await writeFile(join(taskRoot, 'node_modules/docx/package.json'), '{"name":"docx","exports":"./index.cjs"}')
  await writeFile(join(taskRoot, 'node_modules/docx/index.cjs'), "module.exports={marker:'project'}")
  const winner = run('cogent-node', ['--input-type=module', '--eval', "import pkg from 'docx';console.log(pkg.marker)"])
  if (winner !== 'project') throw new Error('受管解析覆盖了项目依赖')

  // 2. 常态只读直跑核心：未执行 pip install 前绝不创建 overlay 目录
  const readonlyPrefix = run('cogent-python', [
    '-c',
    [
      'import sys, os, pathlib, numpy, pandas, docx, pptx, openpyxl, PIL, lxml, xlsxwriter, pypdf, defusedxml, pdfplumber, pikepdf, pypdfium2, reportlab, matplotlib',
      'assert sys.prefix == sys.base_prefix, f"expected readonly core, got {sys.prefix}"',
      'from reportlab.pdfbase import pdfmetrics; from reportlab.pdfbase.ttfonts import TTFont',
      'ttfs = sorted(pathlib.Path(os.environ["COGENT_OFFICE_FONTS_DIR"]).glob("*.ttf"))',
      'assert len(ttfs) >= 4, f"expected bundled fonts, got {len(ttfs)}"',
      'for i, f in enumerate(ttfs): pdfmetrics.registerFont(TTFont(f"probe_{i}", str(f)))',
      'print(f"readonly core OK ({len(ttfs)} TTFs)")'
    ].join('\n')
  ])
  if (existsSync(overlayDir)) throw new Error(`只读直跑意外创建了 overlay 目录：${overlayDir}`)
  rows.push({ check: 'readonly-no-overlay', output: readonlyPrefix })

  // 3. pip check 核验裁剪 RECORD 后依赖完整性
  run('cogent-python', ['-m', 'pip', 'check'])

  // 4. 显式 PYTHONPATH 与约束 URL
  const injected = join(taskRoot, '显式 PYTHONPATH')
  await mkdir(injected)
  await writeFile(join(injected, 'cogent_explicit_path.py'), 'value=123\n')
  run('cogent-python', [
    '-c',
    'import cogent_explicit_path; assert cogent_explicit_path.value==123; import os; from urllib.parse import urlparse,unquote; from pathlib import Path; u=urlparse(os.environ["PIP_CONSTRAINT"]); assert u.scheme=="file"; assert Path(unquote(u.path).lstrip("/") if os.name=="nt" else unquote(u.path)).is_file(); print("PYTHONPATH and constraint URL OK")'
  ], { customEnv: { ...env, PYTHONPATH: injected } })

  // 5. 三壳参数传递（含中文/空格）
  if (process.platform === 'win32') {
    await writeFile(join(taskRoot, 'shell.cjs'), "if(process.argv[2]!=='中文 参数')process.exit(1);console.log('shell-node-ok')")
    await writeFile(join(taskRoot, 'shell.py'), "import sys\nassert sys.argv[1]=='中文 参数'\nprint('shell-python-ok')\n")
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    const shellEnv = { ...env, [pathKey]: `${join(root, 'bin')}${delimiter}${env[pathKey] ?? ''}` }
    const bash = join(root, 'bash/usr/bin/bash.exe')
    shellEnv[pathKey] = [join(root, 'bin'), join(root, 'fallback-bin'), join(root, 'bash/usr/bin'), join(root, 'bash/ucrt64/bin'), join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')].join(delimiter)
    delete shellEnv.BASH_ENV
    delete shellEnv.ENV
    const cmd = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/cmd.exe')
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    for (const [shell, args] of [
      [cmd, ['/d', '/s', '/c', 'cogent-node shell.cjs "中文 参数" && cogent-python shell.py "中文 参数"']],
      [powershell, ['-NoProfile', '-NonInteractive', '-Command', '& cogent-node shell.cjs "中文 参数"; if ($LASTEXITCODE) { exit $LASTEXITCODE }; & cogent-python shell.py "中文 参数"; exit $LASTEXITCODE']],
      [bash, ['--noprofile', '--norc', '-c', 'cogent-node shell.cjs "中文 参数" && cogent-python shell.py "中文 参数"']]
    ]) {
      const result = spawnSync(shell, args, { cwd: taskRoot, env: shellEnv, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: shell === cmd, timeout: 30_000 })
      if (result.status !== 0 || !result.stdout.includes('shell-node-ok') || !result.stdout.includes('shell-python-ok')) {
        throw new Error(`三壳门禁失败：${shell} (${result.status}): ${result.error ?? result.stderr}\n${result.stdout}`)
      }
      rows.push({ shell, stdout: result.stdout.trim() })
    }
    const standard = spawnSync(bash, ['--noprofile', '--norc', '-c', 'set -eu; python3 shell.py "中文 参数"; python shell.py "中文 参数"; node shell.cjs "中文 参数"; pip --version; pip3 --version; test "$(printf "b\\na\\n" | sort | head -n 1)" = a; find . -maxdepth 0 -type d'], {
      cwd: taskRoot, env: shellEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000
    })
    if (standard.status !== 0) throw new Error(`标准入口/随包 GNU 命令门禁失败：${standard.error ?? standard.stderr}\n${standard.stdout}`)
    rows.push({ check: 'bundled-bash-clean-path-and-standard-aliases', stdout: standard.stdout.trim() })

    // 5.1 真实只读 Shell 安装目录：NTFS ACL 拒写临时副本，/tmp 与 heredoc 必须写到用户临时目录。
    const readonlyShell = join(taskRoot, '只读 Shell')
    const shellTemp = join(taskRoot, 'user-temp')
    const shellHome = join(taskRoot, 'shell-home')
    await cp(join(root, 'bash'), readonlyShell, { recursive: true })
    await mkdir(shellTemp); await mkdir(shellHome)
    const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
    const user = spawnSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    const sid = user.stdout.match(/S-1-[\d-]+/)?.[0]
    if (!sid) throw new Error('无法读取 ACL 只读探针所需的当前用户 SID')
    const acl = args => spawnSync(join(system32, 'icacls.exe'), [readonlyShell, ...args], { encoding: 'utf8', windowsHide: true })
    const deny = acl(['/deny', `*${sid}:(OI)(CI)(WD,AD,WEA,WA)`])
    if (deny.status !== 0) throw new Error(`只读 ACL 设置失败：${deny.stderr || deny.stdout}`)
    const clean = { ...shellEnv, HOME: shellHome, USERPROFILE: shellHome, TMP: shellTemp, TEMP: shellTemp, TMPDIR: shellTemp }
    clean[pathKey] = [join(readonlyShell, 'usr/bin'), join(readonlyShell, 'ucrt64/bin'), system32].join(delimiter)
    for (const key of Object.keys(clean)) if (key.startsWith('GIT_CONFIG_') || ['GIT_SSL_CAINFO', 'SSL_CERT_FILE', 'CURL_CA_BUNDLE'].includes(key)) delete clean[key]
    const readonlyBash = join(readonlyShell, 'usr/bin/bash.exe')
    const probe = (command, extraEnv = {}) => {
      const result = spawnSync(readonlyBash, ['--noprofile', '--norc', '-c', command], { cwd: taskRoot, env: { ...clean, ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 90_000 })
      if (result.status !== 0) throw new Error(`只读 Bash/Git 探针失败：${result.error ?? result.stderr}\n${result.stdout}`)
      return result.stdout.trim()
    }
    try {
      const stdout = probe([
        'set -eu',
        'if touch "$(dirname "$BASH")/cogent-forbidden-write" 2>/dev/null; then echo "readonly ACL ineffective"; exit 90; fi',
        'f=$(mktemp /tmp/cogent.XXXXXX); trap \'rm -f "$f" "$f.gz"\' EXIT',
        'cat > "$f" <<\'COGENT_TMP\'\nb\na\nCOGENT_TMP',
        'test "$(sort -T /tmp "$f" | head -n 1)" = a',
        'test "$(sed -n 1p "$f" | awk \'{print $1}\' | grep b)" = b',
        'find /tmp -maxdepth 0 -type d >/dev/null; gzip -c "$f" > "$f.gz"; gzip -t "$f.gz"',
        'tar -cf /tmp/cogent-probe.tar --files-from /dev/null; tar -tf /tmp/cogent-probe.tar; rm /tmp/cogent-probe.tar',
        'git --version',
        'git init -q git-probe; cd git-probe; git -c user.name=Cogent -c user.email=probe@invalid commit -q --allow-empty -m probe',
        'git config --global http.sslCAInfo corporate-global.pem; test "$(git config --get http.sslCAInfo)" = corporate-global.pem',
        'git config http.sslCAInfo corporate-local.pem; test "$(git config --get http.sslCAInfo)" = corporate-local.pem',
        'git config --global --unset http.sslCAInfo',
        'echo readonly-shell-and-ca-precedence-ok'
      ].join('\n'))
      rows.push({ check: 'readonly-shell-temp-git-and-ca-precedence', stdout })
      if (process.env.COGENT_TOOLCHAIN_TLS_PROBE === '1') {
        const tls = probe('git ls-remote https://github.com/git-for-windows/git.git HEAD')
        if (!/^[a-f0-9]{40}\s+HEAD$/m.test(tls)) throw new Error('Git TLS 探针未取得远端 HEAD')
        rows.push({ check: 'git-real-https-tls', passed: true })
        const caProbe = spawnSync(nodeBin, ['-e', 'const fs=require("node:fs"),https=require("node:https");const req=https.get("https://repo.msys2.org/",{ca:fs.readFileSync(process.argv[1])},r=>{if(!r.socket.authorized||r.statusCode<200||r.statusCode>=400)process.exit(1);r.resume();r.on("end",()=>console.log("bundled-ca-tls-ok"))});req.on("error",e=>{console.error(e.message);process.exitCode=1});req.setTimeout(60000,()=>req.destroy(new Error("TLS timeout")))', join(readonlyShell, 'ucrt64/etc/ssl/certs/ca-bundle.crt')], { encoding: 'utf8', windowsHide: true, timeout: 70_000 })
        if (caProbe.status !== 0 || !caProbe.stdout.includes('bundled-ca-tls-ok')) throw new Error(`随包 Node/CA 束 HTTPS 验证失败：${caProbe.error ?? caProbe.stderr}`)
        rows.push({ check: 'bundled-node-ca-real-https', passed: true })
      }
    } finally {
      const restored = acl(['/remove:d', `*${sid}`])
      if (restored.status !== 0) throw new Error(`只读 ACL 清理失败：${restored.stderr || restored.stdout}`)
    }
  }

  // 6. pip 隔离验收：存在恶意 pip.ini（含 target/prefix/user）及冲突 PIP_TARGET/PIP_ISOLATED 时仍安装到 overlay 且外部零写入
  const outsideDir = join(taskRoot, 'hostile-outside-pip-target')
  const hostileAppData = join(taskRoot, 'hostile-appdata')
  const hostilePipDir = join(hostileAppData, 'pip')
  await mkdir(outsideDir, { recursive: true })
  await mkdir(hostilePipDir, { recursive: true })
  const hostileIni = join(hostilePipDir, 'pip.ini')
  await writeFile(hostileIni, `[global]\ntarget = ${outsideDir}\nprefix = ${outsideDir}\nuser = true\n`)
  const hostileEnv = {
    ...env,
    APPDATA: hostileAppData,
    HOME: hostileAppData,
    XDG_CONFIG_HOME: hostileAppData,
    PIP_CONFIG_FILE: hostileIni,
    PIP_TARGET: outsideDir,
    PIP_PREFIX: outsideDir,
    PIP_USER: '1',
    PIP_ISOLATED: '1'
  }
  const manifest = JSON.parse(await readFile(join(root, 'runtime.json'), 'utf8'))
  const corePypdf = join(root, 'python', process.platform === 'win32' ? 'Lib/site-packages/pypdf/__init__.py' : 'lib/python3.12/site-packages/pypdf/__init__.py')
  const coreBefore = await readFile(corePypdf)
  const wheelCache = resolve('tmp/toolchain-downloads')
  run('cogent-python', ['-m', 'pip', 'install', '--ignore-installed', '--no-index', '--no-deps', '--find-links', wheelCache, `pypdf==${manifest.pythonPackages.pypdf}`], { customEnv: hostileEnv })
  const pipAlias = spawnSync(join(root, 'fallback-bin', `pip${ext}`), ['install', '--ignore-installed', '--no-index', '--no-deps', '--find-links', wheelCache, `pypdf==${manifest.pythonPackages.pypdf}`], { cwd: taskRoot, env: hostileEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  if (pipAlias.status !== 0) throw new Error(`标准 pip 未落入同一隔离 overlay：${pipAlias.stderr || pipAlias.error}`)
  run('cogent-python', ['-c', 'import os, pypdf; assert pypdf.__file__.startswith(os.environ["COGENT_PYTHON_OVERLAY"]), pypdf.__file__; print("pip hostile-config isolation OK")'], { customEnv: hostileEnv })
  if ((await readdir(outsideDir)).length > 0) throw new Error(`pip 泄漏写入到外部 target 目录：${outsideDir}`)
  if (!(await readFile(corePypdf)).equals(coreBefore)) throw new Error('pip 改写了核心运行时')

  // 约束冲突拒绝（含 hostileEnv 下 PIP_ISOLATED=1 已被清除、PIP_CONSTRAINT 仍生效）
  const conflict = spawnSync(bin(root, 'cogent-python'), ['-m', 'pip', 'install', '--no-index', '--find-links', wheelCache, 'pypdf==1.0.0'], {
    cwd: taskRoot,
    env: hostileEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000
  })
  if (conflict.status === 0 || !/conflict|ResolutionImpossible/i.test(conflict.stderr + conflict.stdout)) {
    throw new Error(`核心锁表冲突未明确失败：\n${conflict.stderr}\n${conflict.stdout}`)
  }
  rows.push({ check: 'pip-hostile-isolation-and-constraint', passed: true })

  // 7. 同 lockId 换安装目录重定位验收：复制轻量工具链到新路径，验证已有 overlay 扩展包继续可用
  const siteDir = run('cogent-python', ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'])
  await writeFile(join(siteDir, 'cogent_reloc_marker.py'), 'VALUE = "survived-relocation"\n')
  const movedRoot = join(taskRoot, 'relocated-install-dir', target)
  await mkdir(join(movedRoot, 'bin'), { recursive: true })
  await cp(join(root, 'bin', `cogent-python${ext}`), join(movedRoot, 'bin', `cogent-python${ext}`))
  await cp(join(root, 'lock-id'), join(movedRoot, 'lock-id'))
  await cp(join(root, 'constraints.txt'), join(movedRoot, 'constraints.txt'))
  await cp(join(root, 'python-entry.py'), join(movedRoot, 'python-entry.py'))
  await cp(join(root, 'python'), join(movedRoot, 'python'), { recursive: true })
  const relocOut = run('cogent-python', ['-c', 'import cogent_reloc_marker; assert cogent_reloc_marker.VALUE == "survived-relocation"; print("relocation OK")'], { customRoot: movedRoot })
  rows.push({ check: 'same-lockid-relocation', output: relocOut })

  // 8. cogent-office CLI（若 out/main/office-worker.js 已构建）
  if (existsSync(officeWorker)) {
    run('cogent-office', ['capabilities'])
    // 构造一份含中文的 docx 实测 convert + 禁止原地覆写守卫
    const sampleDocx = join(taskRoot, '中文报告.docx')
    const samplePdf = join(taskRoot, '中文报告.pdf')
    run('cogent-python', [
      '-c',
      `from docx import Document; d = Document(); d.add_heading('离线中文排版测试', 0); d.add_paragraph('随包字体与 LibreOffice Kit 转换验证。'); d.save(${JSON.stringify(sampleDocx)})`
    ])
    run('cogent-office', ['convert', sampleDocx, '--to', 'pdf', '--output', samplePdf])
    const pdfHead = (await readFile(samplePdf)).subarray(0, 5).toString('utf8')
    if (pdfHead !== '%PDF-') throw new Error(`cogent-office convert 产物非有效 PDF：${pdfHead}`)
    const overwriteAttempt = spawnSync(bin(root, 'cogent-office'), ['convert', sampleDocx, '--to', 'docx', '--output', sampleDocx], {
      cwd: taskRoot,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000
    })
    if (overwriteAttempt.status === 0) throw new Error('cogent-office 未拦截原地覆写原件')
    rows.push({ check: 'cogent-office-convert-and-guard', passed: true })
  }

  // 9. Windows Job Object 回收后代进程树
  if (process.platform === 'win32') {
    await writeFile(join(taskRoot, 'tree.cjs'), "const {spawn}=require('node:child_process'),fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});fs.writeFileSync(process.argv[2],JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000)")
    await writeFile(join(taskRoot, 'tree.py'), 'import subprocess,sys,os,json,time\nfrom pathlib import Path\np=subprocess.Popen([sys.executable,"-c","import time;time.sleep(60)"])\nPath(sys.argv[1]).write_text(json.dumps([os.getpid(),p.pid]))\ntime.sleep(60)\n')
    for (const name of ['cogent-node', 'cogent-python']) {
      const marker = join(taskRoot, `${name}-tree.json`)
      const child = spawn(bin(root, name), [name === 'cogent-node' ? 'tree.cjs' : 'tree.py', marker], { cwd: taskRoot, env, windowsHide: true, stdio: 'ignore' })
      let ids = []
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          try { ids = JSON.parse(await readFile(marker, 'utf8')); break } catch (error) { if (error.code !== 'ENOENT') throw error; await new Promise(resolve => setTimeout(resolve, 100)) }
        }
        if (ids.length !== 2 || ids.some(id => !Number.isSafeInteger(id) || id <= 0 || id === process.pid)) throw new Error('进程树探针未启动')
        child.kill()
        const alive = id => { try { process.kill(id, 0); return true } catch { return false } }
        for (let attempt = 0; attempt < 50 && ids.some(alive); attempt++) await new Promise(resolve => setTimeout(resolve, 100))
        if (ids.some(alive)) throw new Error(`${name} Job Object 未回收后代：${ids.filter(alive)}`)
        rows.push({ name, processTreeReclaimed: true })
      } finally {
        if (child.exitCode === null) child.kill()
        for (const id of ids) { try { process.kill(id) } catch { /* 已由 Job 终止 */ } }
      }
    }
  }

  const coreAdditions = (await readdir(join(root, 'python'), { recursive: true })).filter(name => !coreFilesBefore.has(name))
  if (coreAdditions.length > 0) throw new Error(`核心运行时产生了运行缓存：${coreAdditions.slice(0, 5).join(', ')}`)

  const report = {
    platform: process.platform,
    arch: process.arch,
    lockId: manifest.lockId,
    rows,
    pending: ['Linux x64/arm64 目标机、glibc <= 2.28 实测', 'Windows Defender 首扫与干净断网目标机']
  }
  await mkdir('tmp/toolchain-smoke', { recursive: true })
  await writeFile('tmp/toolchain-smoke/report.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
} finally {
  const checked = resolve(taskRoot)
  if (!checked.startsWith(resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/')) || !checked.includes('Cogent runtime 中文 ')) {
    throw new Error('临时目录清理越界')
  }
  await rm(checked, { recursive: true, force: true })
}
