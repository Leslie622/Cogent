/** 多目标插件构建调度与 Docker Linux 构建后端（保持零绝对路径硬编码）。 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const ALL_PLUGIN_TARGETS = ['win-x64', 'linux-x64', 'linux-arm64']
export const SUPPORTED_PLUGIN_TARGETS = new Set(ALL_PLUGIN_TARGETS)

export function parseTargetList(rawTarget, hostPlatform = process.platform, hostArch = process.arch) {
  const fallback = hostPlatform === 'win32' ? 'win-x64' : `linux-${hostArch}`
  const input = (rawTarget ?? fallback).trim()
  if (!input) throw new Error('插件目标不能为空')
  const rawList = input === 'all' ? ALL_PLUGIN_TARGETS : input.split(',').map(item => item.trim()).filter(Boolean)
  if (rawList.length === 0) throw new Error(`不支持插件目标：${rawTarget}`)
  const unique = []
  for (const target of rawList) {
    if (!SUPPORTED_PLUGIN_TARGETS.has(target)) throw new Error(`不支持插件目标：${target}`)
    if (!unique.includes(target)) unique.push(target)
  }
  return unique
}

export function planTargetBuilds(targets, { hostPlatform = process.platform, forceDocker = false } = {}) {
  const localTargets = []
  const dockerTargets = []
  for (const target of targets) {
    if (target === 'win-x64') {
      if (hostPlatform !== 'win32') throw new Error('win-x64 插件目标需要在 Windows 宿主机上构建')
      localTargets.push(target)
    } else if (target.startsWith('linux-')) {
      if (hostPlatform === 'linux' && !forceDocker) localTargets.push(target)
      else dockerTargets.push(target)
    } else {
      throw new Error(`不支持插件目标：${target}`)
    }
  }
  return { localTargets, dockerTargets }
}

export function buildArtifactsFragment(version, receipts) {
  const targets = {}
  for (const receipt of receipts) {
    targets[receipt.target] = {
      archiveSha256: receipt.archiveSha256 ?? null,
      indexSha256: receipt.indexSha256
    }
  }
  return {
    cogent: {
      version,
      targets
    }
  }
}

export function pluginBuilderImageTag(dockerfileBytes, baseImage = 'node:24-bookworm') {
  const digest = createHash('sha256')
    .update(baseImage)
    .update('\0')
    .update(dockerfileBytes)
    .digest('hex')
    .slice(0, 12)
  return `cogent-plugin-builder:${digest}`
}

function runDocker(args, { cwd, stdio = 'inherit' } = {}) {
  const result = spawnSync('docker', args, { cwd, stdio, encoding: stdio === 'pipe' ? 'utf8' : undefined, windowsHide: true })
  if (result.error) throw new Error(`Docker 执行失败: ${result.error.message}`)
  if (result.status !== 0) {
    const detail = stdio === 'pipe' ? `\n${result.stderr || result.stdout || ''}` : ''
    throw new Error(`Docker 命令失败 (exit ${result.status}): docker ${args.join(' ')}${detail}`)
  }
  return result
}

function assertDockerReady(cwd) {
  const probe = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { cwd, encoding: 'utf8', windowsHide: true })
  if (probe.error || probe.status !== 0) {
    throw new Error(
      '构建 Linux 插件需要 Docker Desktop / Docker Engine 运行。\n' +
      `诊断: ${(probe.stderr || probe.error?.message || `exit ${probe.status}`).trim()}`
    )
  }
}

export function ensurePluginBuilderImage(root) {
  const dockerfile = join(root, 'packaging/docker/plugin-builder.Dockerfile')
  if (!existsSync(dockerfile)) throw new Error(`缺少 Docker 构建定义：${dockerfile}`)
  const baseImage = process.env.COGENT_DOCKER_BASE_IMAGE?.trim() || 'node:24-bookworm'
  const tag = pluginBuilderImageTag(readFileSync(dockerfile), baseImage)
  const inspect = spawnSync('docker', ['image', 'inspect', tag], { cwd: root, stdio: 'ignore', windowsHide: true })
  if (inspect.status === 0) return tag

  console.log(`[plugin:docker] 首次构建 Linux 插件镜像 ${tag} (BASE_IMAGE=${baseImage})`)
  const buildArgs = ['build', '-t', tag, '-f', dockerfile, '--build-arg', `BASE_IMAGE=${baseImage}`]
  if (process.env.COGENT_DOCKER_APT_MIRROR?.trim()) {
    buildArgs.push('--build-arg', `APT_MIRROR=${process.env.COGENT_DOCKER_APT_MIRROR.trim()}`)
  }
  buildArgs.push(join(root, 'packaging/docker'))
  runDocker(buildArgs, { cwd: root })
  return tag
}

function resolveGitCommit(root) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true })
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim()
  return 'unknown'
}

export async function runDockerPluginBuilds({
  root,
  targets,
  version,
  output,
  directoryOnly = false,
  nodeDistMirror = ''
}) {
  if (targets.length === 0) return []
  assertDockerReady(root)
  mkdirSync(output, { recursive: true })
  const imageTag = ensurePluginBuilderImage(root)
  const workVol = process.env.COGENT_PLUGIN_DOCKER_WORK_VOLUME?.trim() || 'cogent-plugin-work'
  const runtimeVol = process.env.COGENT_PLUGIN_DOCKER_CACHE_VOLUME?.trim() || 'cogent-plugin-runtime-cache'
  runDocker(['volume', 'create', workVol], { cwd: root, stdio: 'pipe' })
  runDocker(['volume', 'create', runtimeVol], { cwd: root, stdio: 'pipe' })

  const gitCommit = resolveGitCommit(root)
  const extraFlags = directoryOnly ? '--directory-only' : ''
  const containerScript = [
    'set -eu',
    'mkdir -p /work/cogent /work/out /work/toolchain-downloads /work/npm-cache',
    'rm -rf /work/out/*',
    'rsync -a --delete ' +
      "--exclude '.git/' --exclude 'node_modules/' --exclude 'out/' --exclude 'out-plugin/' " +
      "--exclude 'out-plugin-*/' --exclude 'dist/' --exclude 'reference/' --exclude 'tmp/' " +
      "--exclude 'coverage/' --exclude 'resources/runtime/' --exclude 'resources/plugins/' " +
      '/src/ /work/cogent/',
    'mkdir -p /work/cogent/tmp',
    'ln -sfn /work/toolchain-downloads /work/cogent/tmp/toolchain-downloads',
    'cd /work/cogent',
    'LOCK_HASH=$(sha256sum package-lock.json | cut -d" " -f1)',
    'if [ ! -d node_modules ] || [ "$(cat /work/.cogent-lock-hash 2>/dev/null || true)" != "$LOCK_HASH" ]; then ' +
      'echo "[plugin:docker] 容器内安装 Linux 依赖 (npm ci)..."; ' +
      'ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --cache /work/npm-cache; ' +
      'printf "%s" "$LOCK_HASH" > /work/.cogent-lock-hash; ' +
    'fi',
    'node scripts/build/build-office-plugins.mjs',
    'COGENT_PLUGIN_BUILD=1 COGENT_PLUGIN_OUTPUT=/work/cogent/out-plugin node node_modules/electron-vite/bin/electron-vite.js build',
    'for target in ' + targets.join(' ') + '; do ' +
      `node scripts/plugin/build.mjs --target "$target" --version "$COGENT_PLUGIN_VERSION" --output /work/out --build-output /work/cogent/out-plugin --skip-build --auto-runtime ${extraFlags}; ` +
      'INDEX_SHA=$(node -e "process.stdout.write(JSON.parse(require(\'fs\').readFileSync(process.argv[1],\'utf8\')).indexSha256)" "/work/out/cogent-${COGENT_PLUGIN_VERSION}-${target}/receipt.json"); ' +
      'node scripts/plugin/verify.mjs "/work/out/cogent-${COGENT_PLUGIN_VERSION}-${target}/cogent" "$INDEX_SHA"; ' +
      'rm -rf "/out/cogent-${COGENT_PLUGIN_VERSION}-${target}"; ' +
      (directoryOnly
        ? 'cp -a "/work/out/cogent-${COGENT_PLUGIN_VERSION}-${target}" "/out/"; '
        : 'mkdir -p "/out/cogent-${COGENT_PLUGIN_VERSION}-${target}" && cp -f "/work/out/cogent-${COGENT_PLUGIN_VERSION}-${target}/receipt.json" "/out/cogent-${COGENT_PLUGIN_VERSION}-${target}/receipt.json"; ') +
      'if [ -f "/work/out/cogent-${COGENT_PLUGIN_VERSION}-${target}.zip" ]; then ' +
        'cp -f "/work/out/cogent-${COGENT_PLUGIN_VERSION}-${target}.zip" "/out/"; ' +
      'fi; ' +
    'done'
  ].join('\n')

  const dockerArgs = [
    'run', '--rm',
    '-v', `${resolve(root)}:/src:ro`,
    '-v', `${workVol}:/work`,
    '-v', `${runtimeVol}:/work/cogent/resources/runtime`,
    '-v', `${resolve(output)}:/out`,
    '-e', `COGENT_GIT_COMMIT=${gitCommit}`,
    '-e', `COGENT_PLUGIN_VERSION=${version}`
  ]
  if (nodeDistMirror) dockerArgs.push('-e', `NODE_DIST_MIRROR=${nodeDistMirror}`)
  if (process.env.COGENT_RUNTIME_MIRROR?.trim()) dockerArgs.push('-e', `COGENT_RUNTIME_MIRROR=${process.env.COGENT_RUNTIME_MIRROR.trim()}`)
  if (process.env.COGENT_NPM_REGISTRY?.trim()) dockerArgs.push('-e', `npm_config_registry=${process.env.COGENT_NPM_REGISTRY.trim()}`)
  let hasProxyEnv = false
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    const value = process.env[key]?.trim()
    if (!value) continue
    hasProxyEnv = true
    const containerValue = value.replace(/\b(?:127\.0\.0\.1|localhost)\b/gi, 'host.docker.internal')
    dockerArgs.push('-e', `${key}=${containerValue}`)
  }
  if (hasProxyEnv) {
    dockerArgs.push('-e', 'NODE_OPTIONS=--use-env-proxy')
  }
  dockerArgs.push(imageTag, 'sh', '-c', containerScript)

  console.log(`[plugin:docker] 在容器 (${imageTag}) 中构建目标: ${targets.join(', ')}`)
  runDocker(dockerArgs, { cwd: root })

  const { writeJsonAtomic } = await import('./artifact.mjs')
  const receipts = []
  for (const target of targets) {
    const dir = join(output, `cogent-${version}-${target}`)
    const receiptPath = join(dir, 'receipt.json')
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    receipt.root = directoryOnly ? join(dir, 'cogent') : null
    if (receipt.archive) receipt.archive = join(output, `cogent-${version}-${target}.zip`)
    await writeJsonAtomic(receiptPath, receipt)
    receipts.push(receipt)
  }
  return receipts
}
