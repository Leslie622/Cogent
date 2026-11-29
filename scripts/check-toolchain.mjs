/** M0：跨应用目录实测 CJS / ESM / type:module / stdin / eval、项目优先及 Python overlay。 */
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { join, resolve, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const root = process.env.COGENT_TEST_TOOLCHAIN ?? resolve('resources/runtime/toolchain', target)
const bin = name => join(root, 'bin', name + (process.platform === 'win32' ? '.exe' : ''))
const taskRoot = await mkdtemp(join(tmpdir(), 'Cogent runtime 中文 '))
const env = { ...process.env, COGENT_PYTHON_OVERLAY: join(taskRoot, 'overlay'), COGENT_NODE: resolve('resources/runtime', target, 'bin', process.platform === 'win32' ? 'node.exe' : 'node') }
const rows = []
const coreFilesBefore = new Set(await readdir(join(root, 'python'), { recursive: true }))
function run(name, args, input) {
  const result = spawnSync(bin(name), args, { cwd: taskRoot, env, input, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  if (result.status !== 0) throw new Error(`${name} ${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
  rows.push({ name, args, stdout: result.stdout.trim() }); return result.stdout.trim()
}
try {
  await writeFile(join(taskRoot, 'sample.cjs'), "console.log(Object.keys(require('docx')).length > 10)")
  await writeFile(join(taskRoot, 'sample.mjs'), "import PptxGenJS from 'pptxgenjs'; console.log(typeof PptxGenJS)")
  await writeFile(join(taskRoot, 'sample.js'), "import ExcelJS from 'exceljs'; console.log(typeof ExcelJS.Workbook)")
  await writeFile(join(taskRoot, 'package.json'), '{"type":"module"}')
  run('cogent-node', ['sample.cjs']); run('cogent-node', ['sample.mjs']); run('cogent-node', ['sample.js'])
  run('cogent-node', ['--input-type=module'], "import {PDFDocument} from 'pdf-lib'; console.log(typeof PDFDocument)")
  run('cogent-node', ['--input-type=module', '--eval', "import ExcelJS from 'exceljs'; console.log(typeof ExcelJS.Workbook)"])
  await mkdir(join(taskRoot, 'node_modules/docx'), { recursive: true })
  await writeFile(join(taskRoot, 'node_modules/docx/package.json'), '{"name":"docx","exports":"./index.cjs"}')
  await writeFile(join(taskRoot, 'node_modules/docx/index.cjs'), "module.exports={marker:'project'}")
  const winner = run('cogent-node', ['--input-type=module', '--eval', "import pkg from 'docx';console.log(pkg.marker)"])
  if (winner !== 'project') throw new Error('受管解析覆盖了项目依赖')
  run('cogent-python', ['-c', "import sys, numpy, pandas, docx, pptx, openpyxl, PIL, lxml, xlsxwriter, pypdf; print(sys.version); print('14 locked packages import OK')"])
  const site = run('cogent-python', ['-c', 'import sys,sysconfig; assert sys.prefix != sys.base_prefix; print(sysconfig.get_path("purelib"))'])
  await writeFile(join(site, 'cogent_overlay_test.py'), 'value=42\n')
  run('cogent-python', ['-c', 'import cogent_overlay_test; print(cogent_overlay_test.value)'])
  const injected = join(taskRoot, '显式 PYTHONPATH'); await mkdir(injected)
  await writeFile(join(injected, 'cogent_explicit_path.py'), 'value=123\n')
  env.PYTHONPATH = injected
  run('cogent-python', ['-c', 'import cogent_explicit_path; assert cogent_explicit_path.value==123; import os; from urllib.parse import urlparse,unquote; from pathlib import Path; u=urlparse(os.environ["PIP_CONSTRAINT"]); assert u.scheme=="file"; assert Path(unquote(u.path).lstrip("/") if os.name=="nt" else unquote(u.path)).is_file(); print("PYTHONPATH and constraint URL OK")'])
  // 真正经目标壳解析专用入口；包含中文/空格路径与参数。
  if (process.platform === 'win32') {
    await writeFile(join(taskRoot, 'shell.cjs'), "if(process.argv[2]!=='中文 参数')process.exit(1);console.log('shell-node-ok')")
    await writeFile(join(taskRoot, 'shell.py'), "import sys\nassert sys.argv[1]=='中文 参数'\nprint('shell-python-ok')\n")
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    const shellEnv = { ...env, [pathKey]: `${join(root, 'bin')}${delimiter}${env[pathKey] ?? ''}` }
    const gitExec = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true })
    const bash = process.env.COGENT_GIT_BASH ?? resolve(gitExec.stdout.trim(), '../../../bin/bash.exe')
    for (const [shell, args] of [
      ['cmd.exe', ['/d', '/s', '/c', 'cogent-node shell.cjs "中文 参数" && cogent-python shell.py "中文 参数"']],
      ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '& cogent-node shell.cjs "中文 参数"; if ($LASTEXITCODE) { exit $LASTEXITCODE }; & cogent-python shell.py "中文 参数"; exit $LASTEXITCODE']],
      [bash, ['--noprofile', '--norc', '-c', 'cogent-node shell.cjs "中文 参数" && cogent-python shell.py "中文 参数"']]
    ]) {
      const result = spawnSync(shell, args, { cwd: taskRoot, env: shellEnv, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: shell === 'cmd.exe', timeout: 30_000 })
      if (result.status !== 0 || !result.stdout.includes('shell-node-ok') || !result.stdout.includes('shell-python-ok')) throw new Error(`三壳门禁失败：${shell} (${result.status}): ${result.error ?? result.stderr}\n${result.stdout}`)
      rows.push({ shell, stdout: result.stdout.trim() })
    }
  }
  const manifest = JSON.parse(await readFile(join(root, 'runtime.json')))
  const core = join(root, 'python', process.platform === 'win32' ? 'Lib/site-packages/pypdf/__init__.py' : 'lib/python3.12/site-packages/pypdf/__init__.py')
  const coreBefore = await readFile(core)
  const wheelCache = resolve('tmp/toolchain-downloads')
  run('cogent-python', ['-m', 'pip', 'install', '--ignore-installed', '--no-index', '--no-deps', '--find-links', wheelCache, `pypdf==${manifest.pythonPackages.pypdf}`])
  run('cogent-python', ['-c', 'import os,pypdf; assert pypdf.__file__.startswith(os.environ["COGENT_PYTHON_OVERLAY"]); print("pip overlay OK")'])
  if (!(await readFile(core)).equals(coreBefore)) throw new Error('pip 改写了核心运行时')
  const conflict = spawnSync(bin('cogent-python'), ['-m', 'pip', 'install', '--no-index', '--find-links', wheelCache, 'pypdf==1.0.0'], { cwd: taskRoot, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  if (conflict.status === 0 || !/conflict|ResolutionImpossible/i.test(conflict.stderr + conflict.stdout)) throw new Error('核心锁表冲突未明确失败')
  rows.push({ name: 'pip-conflict', rejected: true })
  if (process.platform === 'win32') {
    await writeFile(join(taskRoot, 'tree.cjs'), "const {spawn}=require('node:child_process'),fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});fs.writeFileSync(process.argv[2],JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000)")
    await writeFile(join(taskRoot, 'tree.py'), 'import subprocess,sys,os,json,time\nfrom pathlib import Path\np=subprocess.Popen([sys.executable,"-c","import time;time.sleep(60)"])\nPath(sys.argv[1]).write_text(json.dumps([os.getpid(),p.pid]))\ntime.sleep(60)\n')
    for (const name of ['cogent-node', 'cogent-python']) {
      const marker = join(taskRoot, `${name}-tree.json`), child = spawn(bin(name), [name === 'cogent-node' ? 'tree.cjs' : 'tree.py', marker], { cwd: taskRoot, env, windowsHide: true, stdio: 'ignore' })
      let ids = []
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          try { ids = JSON.parse(await readFile(marker, 'utf8')); break } catch (error) { if (error.code !== 'ENOENT') throw error; await new Promise(resolve => setTimeout(resolve, 100)) }
        }
        if (ids.length !== 2 || ids.some(id => !Number.isSafeInteger(id) || id <= 0 || id === process.pid)) throw new Error('进程树探针未启动')
        child.kill() // 只终止 shim；没有 taskkill /T 帮它兜底。
        const alive = id => { try { process.kill(id, 0); return true } catch { return false } }
        for (let attempt = 0; attempt < 50 && ids.some(alive); attempt++) await new Promise(resolve => setTimeout(resolve, 100))
        if (ids.some(alive)) throw new Error(`${name} Job Object 未回收后代：${ids.filter(alive)}`)
        rows.push({ name, processTreeReclaimed: true })
      } finally { if (child.exitCode === null) child.kill(); for (const id of ids) { try { process.kill(id) } catch { /* 已由 Job 终止 */ } } }
    }
  }
  const coreAdditions = (await readdir(join(root, 'python'), { recursive: true })).filter(name => !coreFilesBefore.has(name))
  if (coreAdditions.length > 0) throw new Error(`核心运行时产生了运行缓存：${coreAdditions.slice(0, 5).join(', ')}`)
  const report = { platform: process.platform, arch: process.arch, lockId: manifest.lockId, rows, pending: ['Linux x64/arm64 目标机、glibc 实测', 'Windows Defender 首扫与干净离线目标机'] }
  await mkdir('tmp/toolchain-smoke', { recursive: true }); await writeFile('tmp/toolchain-smoke/report.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
} finally {
  const checked = resolve(taskRoot)
  if (!checked.startsWith(resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/')) || !checked.includes('Cogent runtime 中文 ')) throw new Error('临时目录清理越界')
  await rm(checked, { recursive: true, force: true })
}
