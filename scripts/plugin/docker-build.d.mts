export const ALL_PLUGIN_TARGETS: readonly ['win-x64', 'linux-x64', 'linux-arm64']
export const SUPPORTED_PLUGIN_TARGETS: Set<string>

export interface PluginReceipt {
  target: string
  archiveSha256?: string | null
  indexSha256: string
  [key: string]: unknown
}

export function parseTargetList(rawTarget?: string, hostPlatform?: string, hostArch?: string): string[]
export function planTargetBuilds(
  targets: string[],
  options?: { hostPlatform?: string; forceDocker?: boolean }
): { localTargets: string[]; dockerTargets: string[] }
export function buildArtifactsFragment(
  version: string,
  receipts: PluginReceipt[]
): { cogent: { version: string; targets: Record<string, { archiveSha256: string | null; indexSha256: string }> } }
export function pluginBuilderImageTag(dockerfileBytes: Buffer | Uint8Array | string, baseImage?: string): string
export function ensurePluginBuilderImage(root: string): string
export function runDockerPluginBuilds(options: {
  root: string
  targets: string[]
  version: string
  output: string
  directoryOnly?: boolean
  nodeDistMirror?: string
}): Promise<PluginReceipt[]>
