/** Electron invoke错误统一剥壳；业务翻译仍由负责领域决定。 */
export function unwrapIpcError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}
