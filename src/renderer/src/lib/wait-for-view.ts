/** 等待可量测的查看器状态，期限独立于隐藏窗口的动画帧。 */
export function waitForReferenceView<T>(read: () => T | undefined, signal: AbortSignal, timeout = 4500): Promise<T> {
  return new Promise((resolve, reject) => {
    let frame = 0
    const timer = setTimeout(() => fail(new Error('查看器未能及时显示引用位置')), timeout)
    function cleanup() {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    function fail(error: unknown) { cleanup(); reject(error instanceof Error ? error : new Error(String(error))) }
    function abort() { fail(signal.reason) }
    function check() {
      try {
        signal.throwIfAborted()
        const state = read()
        if (state === undefined) frame = requestAnimationFrame(check)
        else { cleanup(); resolve(state) }
      } catch (error) { fail(error) }
    }
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}
