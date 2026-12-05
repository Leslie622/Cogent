/** 呈现错误按区域收口；恢复动作不触发业务，运行态仍由 store/Host 持有。
 *  重挂可恢复的失败给「重试显示」；chunk 加载失败被依赖内的 React.lazy 永久缓存，
 *  重挂必然复现，只给「重新加载页面」。 */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { isModuleLoadFailure } from '@/lib/module-load-failure'

/** 呈现失败后的唯一恢复动作：retry 只重挂显示树；reload 重载所在页面。 */
export interface RenderRecovery { kind: 'retry' | 'reload'; run: () => void }

interface Props {
  label: string
  children: ReactNode
  resetKey?: unknown
  fallback?: (recovery: RenderRecovery) => ReactNode
  onCaught?: () => void
}
interface State { failed: boolean; reload: boolean; resetKey: unknown }

export function RenderErrorFallback({ label, recovery }: { label: string; recovery: RenderRecovery }) {
  return <div role="alert" className="flex flex-col items-start gap-3 p-4 text-sm text-foreground">
    <p>{label}暂时无法显示</p>
    {recovery.kind === 'reload' && <p className="text-muted-foreground">页面资源加载失败，重试无法恢复。</p>}
    <Button type="button" variant="outline" size="sm" onClick={recovery.run}>{recovery.kind === 'reload' ? '重新加载页面' : '重试显示'}</Button>
  </div>
}

export class RenderErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, reload: false, resetKey: this.props.resetKey }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failed: true, reload: isModuleLoadFailure(error) }
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return Object.is(props.resetKey, state.resetKey) ? null : { failed: false, reload: false, resetKey: props.resetKey }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[render:${this.props.label}]`, error, info.componentStack)
    this.props.onCaught?.()
  }

  private retry = (): void => { this.setState({ failed: false, reload: false }) }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    const recovery: RenderRecovery = this.state.reload
      ? { kind: 'reload', run: () => window.location.reload() }
      : { kind: 'retry', run: this.retry }
    return this.props.fallback !== undefined
      ? this.props.fallback(recovery)
      : <RenderErrorFallback label={this.props.label} recovery={recovery} />
  }
}

/** 静态首帧遮罩在 React 树外；根渲染失败时必须一并撤掉，才能看到恢复出口。 */
export function RootErrorBoundary({ children, onCaught }: { children: ReactNode; onCaught?: () => void }) {
  return <RenderErrorBoundary label="应用界面" onCaught={() => { document.getElementById('startup-shell')?.remove(); onCaught?.() }}>{children}</RenderErrorBoundary>
}
