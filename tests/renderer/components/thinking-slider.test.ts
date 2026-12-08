/** 思考力度停靠点与取色是纯函数：多档按相对位置铺满坡道、当前值不在停靠点里时不展示不支持的档、不可用停靠点取警示色。 */
import { expect, it } from 'vitest'
import { thinkingStops, thinkingVisuals } from '@/components/thinking-slider'

it('多档按相对位置铺满坡道；单档里只有 Off 是灰蓝；缺省给全档', () => {
  expect(thinkingStops(['off', 'low', 'high', 'max']).map(stop => [stop.id, stop.tone])).toEqual([['off', 0], ['low', 1 / 3], ['high', 2 / 3], ['max', 1]])
  expect(thinkingStops(['high'])[0].tone).toBeCloseTo(4 / 6)
  expect(thinkingStops(['off'])[0].tone).toBe(0)
  expect(thinkingStops().map(stop => stop.id)).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
})

it('当前值不在停靠点里时按首个停靠点呈现，滑杆与标签都不展示模型不支持的档', () => {
  const stops = thinkingStops(['low', 'high'])
  expect(thinkingVisuals(stops, 'off')).toMatchObject({ index: 0, label: 'Low' })
  expect(thinkingVisuals(stops, 'high')).toMatchObject({ index: 1, label: 'High' })
})

it('不可用停靠点保留原档名并取警示色，光晕与动效关闭', () => {
  const stops = [...thinkingStops(['off', 'high']), { id: 'max', label: 'Max', tone: 0, invalid: true }]
  const visuals = thinkingVisuals(stops, 'max')
  expect(visuals).toMatchObject({ index: 2, t: 0, label: 'Max', text: 'var(--warning)' })
  expect(visuals.vars).toMatchObject({ '--think-to': 'var(--warning)', '--think-glow-alpha': '0', '--think-pulse-anim': 'none' })
})
