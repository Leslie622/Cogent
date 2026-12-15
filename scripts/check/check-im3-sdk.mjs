/** G2 consumer check: install a released SDK archive, never another repo's source. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const [archiveArg, expectedHash] = process.argv.slice(2)
if (!archiveArg || !path.isAbsolute(archiveArg) || !/^[a-f0-9]{64}$/i.test(expectedHash || '')) {
  throw new Error('Usage: node scripts/check/check-im3-sdk.mjs <absolute-sdk.tgz> <SHA-256>')
}
const archive = await fs.realpath(archiveArg)
const bytes = await fs.readFile(archive)
const sha256 = createHash('sha256').update(bytes).digest('hex')
if (sha256 !== expectedHash.toLowerCase()) throw new Error('SDK archive SHA-256 mismatch')
const work = await fs.mkdtemp(path.join(await fs.mkdir(path.join(root, 'tmp/im3-sdk-consumer'), { recursive: true }).then(() => path.join(root, 'tmp/im3-sdk-consumer')), 'run-'))
await fs.writeFile(path.join(work, 'sdk.tgz'), bytes)
await fs.writeFile(path.join(work, 'package.json'), JSON.stringify({ name: 'cogent-im3-sdk-contract-check', version: '1.0.0', private: true, type: 'module', dependencies: { '@im3/plugin-sdk': 'file:./sdk.tgz' } }, null, 2))
const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
function run(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: work, encoding: 'utf8', stdio: 'pipe', windowsHide: true })
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`SDK consumer command failed: ${path.basename(script)} (${result.status})`)
}
run(npmCli, ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'])
run(npmCli, ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
await fs.writeFile(path.join(work, 'contract.ts'), `import { normalizeManifest, validateRequest, type NativeContext, type NativeDelayedWorkspaceContext, type NativeWorkspaceContext, type PluginManifest, type PluginRequest, type AccountSnapshot, type HostCapabilityStatus } from '@im3/plugin-sdk'
const manifest: PluginManifest = { schemaVersion: 1, id: 'cogent', name: 'Cogent', version: '1.0.0', engines: { im3HostApi: '^1.0.0' }, targets: ['win-x64'], contributes: { views: [{ id: 'workspace', title: 'Cogent', placement: 'sidebar', page: 'out/renderer/index.html' }] } }
export const normalized = normalizeManifest(manifest)
export function activate(ctx: NativeContext): () => void { const snapshot: AccountSnapshot = ctx.lifecycle.getSnapshot(); const request: PluginRequest = { requestId: '1', method: 'summary', params: { scope: snapshot.scope } }; validateRequest(request); const contents=ctx.views?.primaryContents; if(contents) { ctx.webContents?.getOwner(contents); ctx.ipc?.handle(contents, 'cogent:example', (_event, ...args) => args); } ctx.views?.subscribePresentation(state => { if(state) console.log(state.mode) }); ctx.imHost?.has('files.pick@1'); const status: HostCapabilityStatus | undefined = ctx.imHost?.status('files.pick@1'); if(status) console.log(status.declared, status.supported, status.granted, status.available); return ctx.lifecycle.subscribe(() => {}); }
// An unrelated workspace compiles against the same native ports; no Cogent types.
export async function activateInventory(ctx: NativeWorkspaceContext<object, object, object>): Promise<void> { const contents = ctx.views.primaryContents; const parent = ctx.getContainer(contents); const size: [number, number] = ctx.views.getSize(); const mode = ctx.views.getPresentation().mode; const root: string = ctx.desktopUserData; ctx.views.setWindowChrome('client'); ctx.views.subscribeContents((page, role, url) => console.log(page, role, url)); if (parent) ctx.trackChild(parent, contents); await ctx.withModal(contents, async () => ({ root, size, mode })); await ctx.views.focus(); await ctx.views.detach(); await ctx.views.attach(); console.log(ctx.sessions.ui(), ctx.imHost.status('files.pick@1')); }
export function activateAfterLogin(ctx: NativeDelayedWorkspaceContext<object, object, object>): () => void {
  const session: object = ctx.sessions.ui()
  // @ts-expect-error A delayed workspace can activate without a page.
  const primary: object = ctx.views.primaryContents
  console.log(session, primary, ctx.views.getPresentation()?.mode)
  return ctx.views.subscribeContents((page, role, url) => console.log(page, role, url))
}
`)
await fs.writeFile(path.join(work, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2022', 'DOM'], types: [] }, files: ['contract.ts'] }))
run(path.join(root, 'node_modules/typescript/bin/tsc'), ['-p', 'tsconfig.json'])
const vitest = pathToFileURL(path.join(root, 'node_modules/vitest/dist/index.js')).href
await fs.writeFile(path.join(work, 'contract.test.mjs'), `import { test, expect } from ${JSON.stringify(vitest)};
import { createRequire } from 'node:module';
import { normalizeManifest, validateManifest, validateRequest, HOST_API_VERSION } from '@im3/plugin-sdk';
const require = createRequire(import.meta.url); const cjs = require('@im3/plugin-sdk'); const fixtures = require('@im3/plugin-sdk/fixtures');
test('released CJS and ESM share runtime fixtures', () => { expect(HOST_API_VERSION).toBe('1.4.0'); for(const fixture of Object.values(fixtures)) { expect(validateManifest(fixture)).toBe(null); expect(normalizeManifest(fixture)).toEqual(cjs.normalizeManifest(fixture)); }});
test('authenticated activation requires compatible host support', () => {
  const manifest = normalizeManifest(fixtures.authenticated);
  expect(manifest.activation).toContain('onAuthenticated');
  expect(validateManifest({ ...fixtures.authenticated, engines: { ...manifest.engines, im3HostApi: '^1.3.0' } })).toMatch(/Host API/);
});
test('invalid manifests and requests fail in the installed package', () => { const bad=structuredClone(fixtures.manual); bad.contributes.views[0].page='../outside'; expect(validateManifest(bad)).toBeTypeOf('string'); expect(validateRequest({requestId:'1',method:'summary',target:{pluginId:'../outside'}})).toBeTypeOf('string'); });
`)
await fs.writeFile(path.join(work, 'vitest.config.mjs'), `export default { test: { include: ['contract.test.mjs'], environment: 'node', maxWorkers: 1 } }`)
run(path.join(root, 'node_modules/vitest/vitest.mjs'), ['run', '--config', path.join(work, 'vitest.config.mjs'), '--root', work])
const sdkPackage = JSON.parse(await fs.readFile(path.join(work, 'node_modules/@im3/plugin-sdk/package.json'), 'utf8'))
const receipt = { sha256, name: sdkPackage.name, version: sdkPackage.version, result: 'passed', checks: ['npm ci from archive lockfile', 'TypeScript Main and page contracts', 'Vitest installed CJS/ESM fixtures'], evidence: work }
await fs.writeFile(path.join(work, 'result.json'), JSON.stringify(receipt, null, 2))
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`)
