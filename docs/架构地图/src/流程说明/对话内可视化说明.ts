/** 对话内 HTML 可视化在图上的实际边界：Host owner、存储域与 Main 的展示/预览执行器。 */
import { Code2Icon, DatabaseIcon, SparklesIcon } from '../components/图标'
import type { EdgeDetail, ModuleDetail } from '../说明类型'

export const htmlRenderModules: Record<string, ModuleDetail> = {
  'host.services.htmlRenders': {
    name: '对话内可视化', kind: '冻结快照 · 持久引用 · 查看租约', icon: SparklesIcon, status: 'implemented', verifiedAt: '2026-12-11',
    summary: '`html_preview` / `html_render` 的 owner：冻结页面、原子发布快照、转录提交后才放出引用，并按会话树归属签发查看租约。',
    responsibilities: ['启动对账回收孤儿目录与无转录引用的快照。', '展示前核对当前转录。回收时还检查回溯备份等引用源，读取不完整时保留全部。'],
    boundary: '引用不是读取能力；Host 不依赖 Electron，预览与测量经私有 stdio 交 Main 的执行器。',
    sources: [{ path: 'src/host/runtime/html-render/service.ts', symbol: 'HtmlRenderService' }, { path: 'src/host/runtime/html-render/tools.ts', symbol: 'createHtmlRenderTools' }, { path: 'docs/模块/对话内HTML可视化.md', symbol: '所有权与入口' }],
  },
  'storageRoot.htmlRenders': {
    name: '可视化快照库', kind: 'html-renders/v1/ · HtmlRenderStorage', icon: DatabaseIcon, status: 'implemented', verifiedAt: '2026-12-11',
    summary: '按根会话树与生产会话保存冻结页面 `document.html` 与不可变 `metadata.json`，不随源文件或应用升级变化。',
    responsibilities: ['先写字节再原子落元数据，有元数据才算已发布；读取先核大小与摘要。'],
    boundary: '每根会话树 1 GiB；与转录、附件和交付产物分域，只有 Host 的可视化 owner 写入。',
    sources: [{ path: 'src/host/runtime/html-render/storage.ts', symbol: 'HtmlRenderStorage' }, { path: 'src/host/runtime/html-render/retention.ts', symbol: 'referencedRenderIds' }],
  },
  'desktop.main.htmlRender': {
    name: '可视化展示与预览执行器', kind: '实例展示协议 · 离屏窗口 · 响应头 CSP', icon: Code2Icon, status: 'implemented', verifiedAt: '2026-12-17',
    summary: '把 Host 租约换成随机 grant 的展示协议，并用隐藏离屏窗口执行预览截图与多宽测量。',
    responsibilities: ['共用桌面运行时把展示协议装到实例的 UI Session，隐藏预览执行器使用自己的非持久 Session。', '页面在仅 allow-scripts 的不透明来源里执行，预览与显示共用响应规则。', '主文档经 `html-render:*` 专属 IPC 申请展示授权。'],
    boundary: '按当前实例及所属主文档核对导航，grant 绑定 WebContents、文档代次与 Host 代次。只有专属通道消费页面字节。',
    sources: [{ path: 'src/electron/main/html-render/display-protocol.ts', symbol: 'HtmlRenderDisplay' }, { path: 'src/electron/main/html-render/executor.ts', symbol: 'HtmlRenderExecutor' }, { path: 'src/electron/main/ipc/html-render.ts', symbol: 'registerHtmlRenderIpc' }, { path: 'src/electron/main/host/manager.ts', symbol: 'setHtmlRenderSink' }],
  },
}

export const htmlRenderEdges: Record<string, EdgeDetail> = {
  'host.services.sessions>host.services.htmlRenders': {
    title: '工具发布与提交确认', kind: '宿主工具',
    contract: '`html_render` 在完整扩展链通过后才测量并原子发布，pi 把工具结果写入转录后引用才对界面放出；子会话用自己的工具实例，快照归父会话的树。',
    rules: ['取消、扩展判错或转录未提交都不回成功引用。'],
    sources: [{ path: 'src/host/kernel/pi-session-factory.ts', symbol: 'settleHtmlRender' }, { path: 'src/host/runtime/session/child-bridge.ts', symbol: 'heldHtmlRenders' }],
  },
  'host.services>storageRoot.htmlRenders': {
    title: 'Host 服务层 → 可视化快照库', kind: 'HtmlRenderStorage 字节与不可变元数据',
    contract: '先写冻结页面字节，再原子落 metadata.json；目录与 ID 只由 Host 推导，随机 ID 不覆盖任何已被引用的字节。',
    rules: ['读取先核大小与摘要，损坏就报错，不回退到当前源文件。'],
    sources: [{ path: 'src/host/runtime/html-render/storage.ts', symbol: 'HtmlRenderStorage' }],
  },
  'desktop.main.hostManager>desktop.main.htmlRender': {
    title: '预览与测量控制帧', kind: '私有 stdio 事件',
    contract: 'Host 发出 `html.preview.*` / `html.measure.*` 控制事件，Host 代理核过形状后交给隐藏执行器，回执带请求 id 原路返回。',
    rules: ['迟到的回执没有归属，不收；Host 断开时在途任务全部取消。'],
    sources: [{ path: 'src/electron/main/host/manager.ts', symbol: 'setHtmlRenderSink' }],
  },
}
