/** 对话本体与工作区生命周期独立，工作区常驻于 AppShell。 */
import { HomeChat } from './HomeChat'
import { RenderErrorBoundary } from '@/components/RenderErrorBoundary'
import { useHomeStore } from '@/stores/home'
export function HomeMain() {
  const session = useHomeStore(state => state.session)
  const scopeId = session.kind === 'chat' ? session.chatId : 'draft:' + (session.draftId ?? 'default')
  return <div className="h-full min-w-0" data-home-split>
    <RenderErrorBoundary label="对话" resetKey={scopeId}><HomeChat /></RenderErrorBoundary>
  </div>
}
