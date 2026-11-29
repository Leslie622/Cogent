/** Main 管理的工具链窄契约；renderer 不接触归档磁盘路径或解释器加载。 */
export interface RuntimeToolchainStatus {
  source: 'bundled' | 'managed' | 'unavailable'
  lockId?: string
  pythonVersion?: string
  nodePackages: Record<string, string>
  pythonPackages: Record<string, string>
  pendingRestart: boolean
  diagnostic?: string
}
