/** 退出时按依赖顺序尽力收尾；单项同步抛错或异步拒绝不跳过后续资源，最终保留全部失败。 */
export interface ShutdownStep { name: string; close: () => void | Promise<void> }
export async function runShutdownSteps(steps: readonly ShutdownStep[]): Promise<void> {
  const failures: Error[] = []
  for (const step of steps) {
    try { await step.close() }
    catch (error) { failures.push(new Error(`${step.name}：${error instanceof Error ? error.message : String(error)}`, { cause: error })) }
  }
  if (failures.length > 0) throw new AggregateError(failures, `退出清理失败：${failures.map(error => error.message).join('；')}`)
}

/** 每轮等待全部步骤，成功的步骤只做一次。失败后由上层显式重试，调用者仍能看到该轮所有错误。 */
export function createShutdownTask(steps: readonly ShutdownStep[]): () => Promise<void> {
  const pending = new Set(steps)
  let attempt: Promise<void> | undefined
  return () => {
    attempt ??= Promise.resolve().then(() => runShutdownSteps([...pending].map(step => ({
      name: step.name,
      close: async () => { await step.close(); pending.delete(step) }
    })))).catch(error => { attempt = undefined; throw error })
    return attempt
  }
}
