import type { PluginManifest } from '@im3/plugin-sdk'
export const PLUGIN_SCHEMES: string[]
export interface ArtifactIndex {
  formatVersion: 1
  id: string
  version: string
  target: string
  files: Record<string, { sha256: string; bytes: number }>
}
export function pluginManifest(version: string, target: string): PluginManifest
export function stagePluginResources(projectRoot: string, artifactRoot: string): void
export function hashFile(file: string): Promise<string>
export function listArtifactFiles(root: string, directory?: string): Promise<string[]>
export function writeArtifactIndex(root: string, metadata: Record<string, unknown>): Promise<ArtifactIndex>
export function verifyArtifactIndex(root: string, expectedIndexHash?: string): Promise<ArtifactIndex>
export function writeJsonAtomic(file: string, value: unknown): Promise<void>
