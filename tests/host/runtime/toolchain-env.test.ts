/** 专用入口环境与用户系统解释器正交；不得把工具箱注入用户 node/venv 的解析。 */
import { describe, expect, it } from 'vitest'
import { delimiter } from 'node:path'
import { applyToolchainEnvironment } from '../../../src/host/runtime/toolchain-env'
describe('toolchain environment', () => {
  it('只前置专用 bin，保留用户 PATH、NODE_OPTIONS、NODE_PATH 和 Python 环境', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/user/bin', NODE_OPTIONS: '--trace-warnings', NODE_PATH: '/project/node_modules', PYTHONPATH: '/venv/lib', PYTHONHOME: '/venv', VIRTUAL_ENV: '/venv' }
    applyToolchainEnvironment({ ready: true, binDir: '/runtime/shims', nodeBin: '/runtime/node', nodePackages: [] }, env)
    expect(env.PATH).toBe(`/runtime/shims${delimiter}/user/bin`)
    expect(env).toMatchObject({ NODE_OPTIONS: '--trace-warnings', NODE_PATH: '/project/node_modules', PYTHONPATH: '/venv/lib', PYTHONHOME: '/venv', VIRTUAL_ENV: '/venv' })
    expect(env.PATH).not.toContain('/runtime/node')
  })
})
