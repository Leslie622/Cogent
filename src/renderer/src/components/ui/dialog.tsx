import * as React from "react"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"
import { cn } from "cn"

import { Button } from "@/components/ui/button"
import { XIcon } from "lucide-react"
import { RenderErrorBoundary } from "@/components/RenderErrorBoundary"

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 isolate z-50 bg-black/5 supports-backdrop-filter:backdrop-blur-lg transition-opacity duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-[140ms] data-ending-style:ease-in motion-reduce:transition-none",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  scrollFade = true,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean
  scrollFade?: boolean
}) {
  return (
    <DialogPortal>
      {/* 嵌套弹窗（设置页内的二级弹窗）Base UI 默认不渲染 Backdrop（DialogBackdrop.js
          `enabled: forceRender || !nested`），而父弹窗是一块大白面板，子弹窗打开时面板上
          就没有任何遮罩（2026-11-30 字体弹窗实测）。强制渲染：子 Portal 排在父 Popup 之后、
          同为 z-50，后者居上，盖住面板而不盖住子弹窗。 */}
      <DialogOverlay forceRender />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        // 限高 + 纵向 flex（本地定制）：内容超视口时上下截断、按钮够不着
        //（2026-11-15 MCP 新建表单超长实测）。长内容弹窗在调用处给中段包
        // `min-h-0 flex-1 overflow-y-auto` 滚动区，配 -mx-4 px-4 全出血让
        // 滚动条贴右缘 —— 头/尾在滚动区外，轨道不穿圆角、不截 footer 的
        // -mx-4 通栏（首版整弹窗滚动即栽此坑）。本体 overflow-y-auto 仅作
        // 未包滚动区时的兜底。
        // 让出窗口拖拽区：主窗口顶上 48px 是应用头（app-region: drag），弹到最高的
        // 长弹窗（max-h 贴视口）若严格居中，右上角关闭钮会压进头里 —— 拖拽区吞掉指针
        // 事件，关闭钮只剩头下沿外的几像素能 hover / 点（2026-11-30 用户反馈）。
        // 上下对称留白 48px：中心严格取 50%，限高 100% − 48×2。最高的长弹窗顶边正好
        // 落在头下沿，关闭钮（top-2）在其下 8px；短弹窗严格居中。首版改成中心下移
        // 16px + 限高 100% − 64，结果所有弹窗（含短弹窗）都整体偏下，上边距比下边距
        // 大 32px（2026-12-02 用户反馈），故改为对称。
        // 进出场走 Base UI 原生 data-starting-style / data-ending-style + 纯合成器属性
        // （opacity + translate3d），不用 tw-animate-css 的 scale3d + filter:blur(0)：
        // Windows 禁用 GPU 栅格化时缩放/滤镜关键帧会每帧在 CPU 重光栅整张大弹窗并反压主线程，
        // 且关键帧在挂载卡顿期就已开始计时；改用 starting-style 在首帧布局提交后再起跳。
        className={cn(
          scrollFade && "scroll-fade-y scroll-fade-edges",
          "fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100%-6rem)] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 outline-none sm:max-w-sm transition-[opacity,transform] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] data-starting-style:opacity-0 data-starting-style:[transform:translate3d(0,8px,0)] data-ending-style:opacity-0 data-ending-style:[transform:translate3d(0,4px,0)] data-ending-style:duration-[140ms] data-ending-style:ease-in motion-reduce:transition-none",
          className
        )}
        {...props}
      >
        <RenderErrorBoundary label="弹窗内容">{children}</RenderErrorBoundary>
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-2 right-2"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          Close
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "text-base leading-none font-medium",
        className
      )}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
