import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ProviderLogo } from '@/components/ProviderLogo'
import { useEngineStore } from '@/stores/engine'

const initialEngine = { ...useEngineStore.getState() }

afterEach(() => {
  cleanup()
  useEngineStore.setState(initialEngine, true)
})

describe('ProviderLogo 自定义 provider 品牌标', () => {
  it('中转只跑 GLM 时展示品牌标，不再展示名称首字「公」', () => {
    useEngineStore.setState({
      customProviders: [
        {
          id: 'custom/relay',
          name: '公司GLM',
          baseUrl: 'http://192.168.1.53:3000/v1',
          models: ['glm-5.3-flash-chat', 'glm-5.3-flash']
        }
      ]
    })
    const { container } = render(
      <ProviderLogo providerId="custom/relay" name="公司GLM" size={28} />
    )
    expect(container.querySelector('svg')).not.toBeNull()
    expect(container.textContent).not.toContain('公')
  })

  it('多品牌混合网关仍回落名称首字方标', () => {
    useEngineStore.setState({
      customProviders: [
        {
          id: 'custom/relay',
          name: '公司中转',
          baseUrl: 'http://192.168.1.53:3000/v1',
          models: ['glm-5.3-flash', 'deepseek-v4-pro']
        }
      ]
    })
    const { container } = render(
      <ProviderLogo providerId="custom/relay" name="公司中转" size={28} />
    )
    expect(container.querySelector('svg')).toBeNull()
    expect(container.textContent).toBe('公')
  })
})
