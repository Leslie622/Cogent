/** WSL 宿主 Node 执行的静态闭包审计；不执行目标架构的 Node，也不引入 TypeScript。 */
import { verifyUnpackedBundle } from './bundle-audit.mjs'
const [resourcesDir, targetPlatformKey, runtimePlatformDir, packages] = process.argv.slice(2)
if (!resourcesDir || !targetPlatformKey || !runtimePlatformDir || !packages) throw new Error('缺少产物审计参数')
verifyUnpackedBundle({ resourcesDir, targetPlatformKey, runtimePlatformDir, requiredExternalPackages: JSON.parse(packages) })
