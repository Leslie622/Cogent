/** 呈现错误按区域收口；重试只重挂显示树，业务状态仍由 store/Host 持有。 */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'

interface Props {
  label: string
  children: ReactNode
  resetKey?: unknown
  fallback?: (retry: () => void) => ReactNode
  onCaught?: () => void
}
interface State { failed: boolean; resetKey: unknown }

export function RenderErrorFallback({ label, onRetry }: { label: string; onRetry: () => void }) {
  return <div role="alert" className="flex flex-col items-start gap-3 p-4 text-sm text-foreground">
    <p>{label}暂时无法显示</p>
    <Button type="button" variant="outline" size="sm" onClick={onRetry}>重试显示</Button>
  </div>
}

export class RenderErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, resetKey: this.props.resetKey }

  static getDerivedStateFromError(): Partial<State> { return { failed: true } }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return Object.is(props.resetKey, state.resetKey) ? null : { failed: false, resetKey: props.resetKey }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[render:${this.props.label}]`, error, info.componentStack)
    this.props.onCaught?.()
  }

  private retry = (): void => { this.setState({ failed: false }) }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return this.props.fallback !== undefined
      ? this.props.fallback(this.retry)
      : <RenderErrorFallback label={this.props.label} onRetry={this.retry} />
  }
}

/** 静态首帧遮罩在 React 树外；根渲染失败时必须一并撤掉，才能看到恢复出口。 */
export function RootErrorBoundary({ children, onCaught }: { children: ReactNode; onCaught?: () => void }) {
  return <RenderErrorBoundary label="应用界面" onCaught={() => { document.getElementById('startup-shell')?.remove(); onCaught?.() }}>{children}</RenderErrorBoundary>
}
