/** 开发与离线构建共用的 LikeC4 布局视图入口，见 vite.config.ts。 */
declare module 'virtual:architecture-views' {
  export function useLayoutedView(id: import('./视图').ViewId): import('likec4/model').LayoutedView
}
