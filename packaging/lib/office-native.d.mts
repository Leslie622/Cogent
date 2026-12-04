import type { ClosureEntry } from './runtime-closure.mjs'
export function ensureOfficeNativeClosure(options: { projectRoot: string; closure: ClosureEntry[]; targetPlatformKey: string; cacheRoot: string }): ClosureEntry[]
