/**
 * 子智能体脸谱（素材库 agent-faces，子会话座）：实底档是身份色机身 + 五枚状态叠加层之一（原创 SVG，
 * 随包离线加载）；三个指定类型在任何状态与设置页都用像素角色，运行时播放动图、其余用静帧加结果徽标。
 * 浅底档是浅色机身 + 同色眼睛，供设置页头像。
 */
import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { defaultAgentColor, SUBAGENT_FACE_TILE } from '@/lib/subagents'

const face = (state: string) => document.querySelector<HTMLElement>(`[data-agent-face="${state}"]`)

it('实底档：机身取身份色（声明色优先，否则按类型名求缺省），叠加层是素材库里对应状态的那一枚', () => {
  const view = render(<> 
    <SubagentFace state="completed" name="reviewer" color="purple" />
    <SubagentFace state="waiting" name="reviewer" />
    <SubagentFace state="failed" name="reviewer" />
  </>)
  const faces = document.querySelectorAll<HTMLElement>('[data-agent-face]')
  expect(faces[0].className).toContain(SUBAGENT_FACE_TILE.purple)
  const fallbackTile = SUBAGENT_FACE_TILE[defaultAgentColor('reviewer')]
  expect(faces[1].className).toContain(fallbackTile)
  expect(faces[2].className).toContain(fallbackTile)
  for (const state of ['completed', 'waiting', 'failed']) {
    const source = face(state)?.querySelector('img')?.getAttribute('src') ?? ''
    expect(source, state).toMatch(new RegExp(`agent-faces/${state}\\.svg`))
  }
  view.unmount()
})

it('五种状态各有叠加层；完成态是带绿勾的那一枚', () => {
  const view = render(<> 
    {(['waiting', 'running', 'completed', 'failed', 'stopped'] as const).map((state) => (
      <SubagentFace key={state} state={state} name="reviewer" />
    ))}
  </>)
  for (const state of ['waiting', 'running', 'completed', 'failed', 'stopped']) {
    expect(face(state)?.querySelector('img')?.getAttribute('src') ?? '', state).toMatch(new RegExp(`agent-faces/${state}\\.svg`))
  }
  view.unmount()
})

it.each([
  ['bundled:spreadsheets:sheet-agent', 'paper'],
  ['general', 'buckle'],
  ['explore', 'whale']
])('%s 所有状态都用对应像素角色：运行时播放动图，其余用静帧并叠加结果徽标', (name, mascot) => {
  const { rerender } = render(<SubagentFace state="running" name={name} className="size-4" />)
  const runningFace = face('running')
  expect(runningFace?.tagName).toBe('SPAN')
  expect(runningFace?.className).toContain('size-4')
  const picture = runningFace?.querySelector('picture')
  expect(picture).not.toBeNull()
  expect(picture?.querySelector('img')?.getAttribute('src')).toContain(`/mascots/${mascot}-loading.png`)
  const still = picture?.querySelector('source[media="(prefers-reduced-motion: reduce)"]')
  expect(still?.getAttribute('srcset')).toContain(`/mascots/${mascot}-still.png`)

  for (const state of ['waiting', 'completed', 'failed', 'stopped'] as const) {
    rerender(<SubagentFace state={state} name={name} />)
    const element = face(state)!
    const images = [...element.querySelectorAll('img')]
    expect(images[0]?.getAttribute('src'), state).toContain(`/mascots/${mascot}-still.png`)
    // 悬停时用动图替换静帧（静帧同时隐藏，避免两帧错位成残影）；带 group 的父行或头像自身悬停时显示
    expect(images[0]?.className, state).toContain('group-hover/face:hidden')
    const hoverPicture = element.querySelector('picture')!
    expect(hoverPicture.className, state).toContain('hidden')
    expect(hoverPicture.className, state).toContain('group-hover/face:block')
    expect(hoverPicture.querySelector('img')?.getAttribute('src'), state).toContain(`/mascots/${mascot}-loading.png`)
    expect(hoverPicture.querySelector('source[media="(prefers-reduced-motion: reduce)"]')?.getAttribute('srcset'), state).toContain(`/mascots/${mascot}-still.png`)
    if (state === 'waiting') {
      expect(images, state).toHaveLength(2)
    } else {
      expect(images, state).toHaveLength(3)
      expect(images[1]?.getAttribute('src'), state).toContain(`/mascots/${mascot}-loading.png`)
      expect(images[2]?.getAttribute('src'), state).toContain(`agent-faces/badge-${state}.svg`)
    }
    expect(face('running')).toBeNull()
  }
})

it('浅底档：通用类型是浅色机身 + mask 眼睛；像素角色类型直接显示角色静帧', () => {
  const view = render(<> 
    <SubagentFace state="waiting" name="reviewer" color="green" tinted className="size-10" />
    <SubagentFace state="waiting" name="general" color="green" tinted className="size-10" />
  </>)
  const [generic, mascot] = document.querySelectorAll<HTMLElement>('[data-agent-face="waiting"]')
  expect(generic.className).toContain('bg-accent-foreground/5')
  expect(generic.className).toContain('size-10')
  expect(generic.querySelector('img')).toBeNull()
  const eyes = generic.firstElementChild as HTMLElement
  expect(eyes.style.maskImage).toMatch(/agent-faces\/waiting\.svg/)
  expect(eyes.className).toContain('bg-emerald-600')

  expect(mascot.className).toContain('size-10')
  expect(mascot.querySelector('img')?.getAttribute('src')).toContain('/mascots/buckle-still.png')
  view.unmount()
})
