# Cogent 作为 IM3 插件的多平台 Docker 构建方案

> **状态**：已落地（2026-12-15）
> **归属**：仅覆盖 `Cogent` 仓内产出 `win-x64`、`linux-x64`、`linux-arm64` 三端 IM3 插件 ZIP 的构建、缓存与审计设计；IM3 宿主侧装配、多平台锁表与四层 Linux 恶劣环境验证见 `im3-plugin/doc/方案/IM3多平台Docker打包与验证方案.md`。

## 1. 目标与边界

### 1.1 目标

1. **一条命令产出三端插件包**：在 Windows 或 Linux 任意新设备上（已装 Node 24 + Docker），无需安装 WSL 发行版、无需修改代码，执行统一命令即可产出 `win-x64`、`linux-x64`、`linux-arm64` 的自包含 IM3 插件 ZIP 与校验收据。
2. **新机零改代码 & 不占 C 盘**：仓库内不出现绝对路径或盘符硬编码；Linux 插件构建使用入库的 `Dockerfile` 与 Docker 命名卷（复用容器内 `node_modules`、运行时下载缓存与构建缓存），Windows 侧缓存默认留在仓库内 gitignore 的 `tmp/` 与 `dist/`，不再堆积系统 `%TEMP%`。
3. **审计门禁零降级**：Linux 插件包在容器内同样完整执行 `verifyUnpackedBundle`、`auditOfficeBundle`（含办公引擎、Python RECORD、无符号链接与原生平台闭包检查）与 `writeArtifactIndex`，并自动输出供 IM3 锁表消费的摘要片段。

### 1.2 边界与不变量

- 保持跨仓解耦：构建期与运行期不读取 `im3-plugin` 仓库路径。
- 遵守 [约定](../../约定.md#物理架构卫生)：不移动 `scripts/toolchain/identity.mjs` 锚定的 `scripts/toolchain.lock.json` 与 `scripts/prepare-toolchain.mjs` 路径，不改变 `lockId` 语义。
- 不破坏现有独立桌面版 `npm run pack`（[packaging/build.mjs](../../../packaging/build.mjs)）和单目标 `npm run build:plugin -- --target win-x64` 的既有行为。

## 2. 现状缺口

1. [scripts/plugin/build.mjs](../../../scripts/plugin/build.mjs) 当前每次只接受单个 `--target`，且要求调用方先手动执行该目标的 `fetch:runtime` 与 `prepare:toolchain`（当前开发机 `resources/runtime/` 下仅有 `win-x64`）。
2. 在 Windows 宿主机上直接打 `linux-x64` / `linux-arm64` 插件包会面临：POSIX 可执行权限位缺失、Linux 工具链准备脚本的 `tar`/符号链接处理差异、以及与宿主机 Windows `node_modules` 混用的风险。
3. 缺少面向 IM3 多平台锁表的聚合摘要输出（每次出三端包需要人工从 3 份 `receipt.json` 手抄 6 个 SHA-256）。

## 3. 设计方案

### 3.1 文件归属（物理架构卫生）

| 文件路径 | 职责 |
| --- | --- |
| `packaging/docker/plugin-builder.Dockerfile` | 固化 Linux 插件构建环境（`node:24-bookworm` + `tar`/`xz-utils`/`rsync`/`ca-certificates`），不带任何本机路径假设 |
| `scripts/plugin/docker-build.mjs` | Docker 镜像哈希自检/构建、命名卷挂载、容器内同步源码与拉取输出 ZIP + `receipt.json` |
| `scripts/plugin/build.mjs` | 扩展 `--target` 支持逗号多目标或 `all`；新增 `--auto-runtime`（缺运行时或 `lockId` 过期时自动跑 `fetch:runtime` + `prepare:toolchain`）与 `--docker` / 自动后端调度 |
| `package.json` | 新增便捷脚本 `"build:plugin:all": "node scripts/plugin/build.mjs --target all --auto-runtime"` |
| `tests/packaging/plugin-multi-target.test.ts` | 覆盖参数解析、目标路由（Win 宿主机本机打 `win-x64`、Linux 目标自动走 Docker）、聚合清单结构与非法输入拒绝 |

### 3.2 多目标调度与 Docker 执行流

执行 `npm run build:plugin:all -- --version <ver> --output dist/plugins-<tag>` 时：

1. **解析目标集**：`all` 展开为 `['win-x64', 'linux-x64', 'linux-arm64']`（也可传子集如 `--target linux-x64,linux-arm64`）。
2. **宿主机直打目标**：
   - 当目标 OS 与当前宿主机匹配（如 Windows 宿主打 `win-x64`，或 Linux 宿主打 `linux-x64`/`linux-arm64`）时，直接在本机执行：若启用 `--auto-runtime` 且对应 `resources/runtime/<target>` 或 `toolchain/<target>` 缺失/`lockId` 不一致，先自动执行 `fetch:runtime` 与 `prepare:toolchain`，再执行单目标构建与审计。
   - 原生包缓存与 staging 均落在 `--output/.native-cache` 和 `--output/.staging`（位于仓库所在盘，不落 C 盘 `%TEMP%`）。
3. **非 Linux 宿主机打 Linux 目标（自动走 Docker）**：
   - 自动检查 Docker 可用性并按 `packaging/docker/plugin-builder.Dockerfile` 内容哈希复用或构建镜像 `cogent-plugin-builder:<hash>`；
   - 使用独立 Docker 命名卷持久化容器侧重资产（全部落 Docker 虚拟盘，不碰 C 盘也不污染 Windows 宿主机目录）：
     - `cogent-plugin-work`：容器内源码同步目录与 Linux `node_modules`（在容器内执行 `npm ci`，与 Windows 宿主机 `node_modules` 完全隔离）；
     - `cogent-plugin-runtime-cache`：缓存 `tmp/toolchain-downloads`、`resources/runtime/linux-x64`、`resources/runtime/linux-arm64` 与对应工具链（按 `lockId` 增量复用，避免每次重复下载几百 MB 的 Node/Python/LibreOffice）；
   - 将仓库源码（排除 `node_modules`、`out*`、`dist`、`reference`、`tmp`、`.git`）以只读方式挂入 `/src:ro` 并 `rsync` 到命名卷 `/work/cogent`；
   - 在容器内依次对 `linux-x64`、`linux-arm64` 执行 `fetch:runtime`（按需）→ `prepare:toolchain`（按需）→ `node scripts/plugin/build.mjs --target <target> --version <ver> --output /out --auto-runtime`，确保 POSIX 可执行位、无符号链接、ELF 完整性及完整审计在原生 Linux 文件系统下完成；
   - 将产出的 `cogent-<ver>-linux-<arch>.zip` 与 `receipt.json` 输出到宿主机 `--output` 目录。
4. **聚合摘要收据**：
   - 全部目标完成后，在 `--output` 下原子写入 `plugin-artifacts-fragment.json`：
     ```json
     {
       "cogent": {
         "version": "<ver>",
         "targets": {
           "win-x64": { "archiveSha256": "...", "indexSha256": "..." },
           "linux-x64": { "archiveSha256": "...", "indexSha256": "..." },
           "linux-arm64": { "archiveSha256": "...", "indexSha256": "..." }
         }
       }
     }
     ```
   - 同步输出每目标文件数、展开体积、压缩包体积与 `hostMatchesTarget` 真实标记，不把交叉打包伪造为 `nativeExecutionVerified: true`。

### 3.3 网络与镜像源零改代码覆盖

通过可选环境变量注入容器构建与运行期，默认开箱可用：

- `COGENT_DOCKER_BASE_IMAGE`（默认 `node:24-bookworm`）
- `NODE_DIST_MIRROR`（默认读取 [packaging/pack.config.json](../../../packaging/pack.config.json) 的 `mirrors.nodeDist`）
- `COGENT_RUNTIME_MIRROR`（可选，复用 [scripts/prepare-toolchain.mjs](../../../scripts/prepare-toolchain.mjs) 既有变量）
- `COGENT_NPM_REGISTRY`（可选，容器内 `npm ci` 镜像源）
- `COGENT_PLUGIN_DOCKER_WORK_VOLUME` / `COGENT_PLUGIN_DOCKER_CACHE_VOLUME`（可选自定义卷名）

- `win-x64`、`linux-x64`、`linux-arm64` 的实际运行产物中，**核心工具链（Node 22.23.5 + Python 3.12.14 + 34 个 wheel + Typst 0.15.1 + `@napi-rs/canvas`）在三平台全部满足 `GLIBC <= 2.28`**。
- **LibreOffice 分架构处理记录（2026-12-14 实测）**：容器内 `auditElfAbi` 实测发现官方 `LibreOffice 26.8.3` 依赖 `GLIBC_2.34`，会阻断统信 UOS 20（`2.28`）与麒麟 V10 SP1（`2.31`）；现按[决定 54](../../决定.md) 将 `linux-x64` 回锁至通过全树 `GLIBC <= 2.28` 扫描的官方 `LibreOffice 25.8.7`；`linux-arm64` 因 TDF 官方自 25.8 起才发布 `aarch64` 归档且全为 `GLIBC_2.34`，故不在 `linux-arm64` 随包携带，运行时按需探测系统 LibreOffice 并允许非 PDF 办公候选在无渲染引擎时降级完成交付。

## 4. 验收标准

1. **单测通过**：`tests/packaging/plugin-multi-target.test.ts` 覆盖目标展开、去重、非法目标拒绝、聚合清单生成、以及宿主机/容器路由判定。
2. **真实三端构建通过**：在无 WSL Ubuntu 的 Windows 开发机上执行一条 `npm run build:plugin:all`，产出 `win-x64`、`linux-x64`、`linux-arm64` 三份 ZIP 与 `plugin-artifacts-fragment.json`；三份展开目录各自通过 `npm run plugin:verify`。
3. **合规与边界核对**：
   - 源码树 `git status` 干净，不产生跟踪文件修改；
   - Linux 产物中二进制可执行位正确，不含 Windows `.exe`/`.dll`，`artifact-index.json` 与 `receipt.json` 字段完整；
   - `win-x64` 既有单目标构建行为保持兼容。
4. **四关门禁**：本改动触及 `package.json` 脚本与打包流水线，按 [约定](../../约定.md#14-验证范围) 在实现完成节点运行完整四关（`npm run lint && npm run typecheck && npm run build && npm test`）。
