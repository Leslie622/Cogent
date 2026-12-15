/** 多目标插件构建调度与 Docker 摘要片段单测。 */
import { readFile } from 'node:fs/promises'
import { describe, expect, test } from 'vitest'
import {
  ALL_PLUGIN_TARGETS,
  buildArtifactsFragment,
  parseTargetList,
  planTargetBuilds,
  pluginBuilderImageTag
} from '../../scripts/plugin/docker-build.mjs'

describe('多目标插件构建调度', () => {
  test('all 与逗号列表正确展开、去重并拒绝非法目标', () => {
    expect(parseTargetList('all')).toEqual(ALL_PLUGIN_TARGETS)
    expect(parseTargetList('linux-x64, win-x64, linux-x64')).toEqual(['linux-x64', 'win-x64'])
    expect(parseTargetList(undefined, 'win32', 'x64')).toEqual(['win-x64'])
    expect(parseTargetList(undefined, 'linux', 'arm64')).toEqual(['linux-arm64'])
    expect(() => parseTargetList('darwin-arm64')).toThrow('不支持插件目标')
    expect(() => parseTargetList('   ')).toThrow('不能为空')
  })

  test('按宿主机路由本机与 Docker 目标', () => {
    expect(planTargetBuilds(['win-x64', 'linux-x64', 'linux-arm64'], { hostPlatform: 'win32' })).toEqual({
      localTargets: ['win-x64'],
      dockerTargets: ['linux-x64', 'linux-arm64']
    })
    expect(planTargetBuilds(['linux-x64', 'linux-arm64'], { hostPlatform: 'linux' })).toEqual({
      localTargets: ['linux-x64', 'linux-arm64'],
      dockerTargets: []
    })
    expect(planTargetBuilds(['linux-x64'], { hostPlatform: 'linux', forceDocker: true })).toEqual({
      localTargets: [],
      dockerTargets: ['linux-x64']
    })
    expect(() => planTargetBuilds(['win-x64'], { hostPlatform: 'linux' })).toThrow('Windows 宿主机')
  })

  test('生成与 IM3 锁表对齐的聚合摘要片段', () => {
    const fragment = buildArtifactsFragment('0.1.3', [
      { target: 'win-x64', archiveSha256: 'a'.repeat(64), indexSha256: '1'.repeat(64) },
      { target: 'linux-x64', archiveSha256: 'b'.repeat(64), indexSha256: '2'.repeat(64) },
      { target: 'linux-arm64', archiveSha256: null, indexSha256: '3'.repeat(64) }
    ])
    expect(fragment).toEqual({
      cogent: {
        version: '0.1.3',
        targets: {
          'win-x64': { archiveSha256: 'a'.repeat(64), indexSha256: '1'.repeat(64) },
          'linux-x64': { archiveSha256: 'b'.repeat(64), indexSha256: '2'.repeat(64) },
          'linux-arm64': { archiveSha256: null, indexSha256: '3'.repeat(64) }
        }
      }
    })
  })

  test('Dockerfile 与基础镜像决定唯一构建镜像标签', async () => {
    const bytes = await readFile(new URL('../../packaging/docker/plugin-builder.Dockerfile', import.meta.url))
    const tag1 = pluginBuilderImageTag(bytes, 'node:24-bookworm')
    const tag2 = pluginBuilderImageTag(bytes, 'node:24-bullseye')
    expect(tag1).toMatch(/^cogent-plugin-builder:[a-f0-9]{12}$/)
    expect(tag2).not.toBe(tag1)
  })
})
