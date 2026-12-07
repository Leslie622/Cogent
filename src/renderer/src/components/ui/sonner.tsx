/**
 * Sonner Toaster 封装（shadcn base-nova registry 版 + 本地最小修正）：
 * - 主题源改 appearance store 的 useIsDarkMode（registry 版绑 next-themes ——
 *   Next.js 生态依赖，本项目 Electron 不引；明暗与 .dark 类同源，见
 *   appearance-dom.ts，跟随应用内设置而非 OS 直读）；
 * - 配色走主题 CSS 变量（--popover/--border/--radius），明暗切换随 token 翻转；
 * - registry 的 toast classNames（cn-toast）是 CLI 安装期 style marker
 *   （约定.md：非真实类），已剥 —— toast 皮肤用 sonner 缺省；
 * - 宽度随内容（2026-11-30 用户定调，推翻 11-20「按条定宽」）：toast 不定宽，只限最小 / 最大 ——
 *   最小 160px、最大 = --width（缺省 356px，长错误详情放宽到 560px）。sonner 的
 *   styles.css 是 width:var(--width)，这里用 toast 类名压成 fit-content + max-width；
 *   超长详情在 max-width 处折行（content 须可收缩，否则撑出圆角外横向溢出）；
 * - 字体对齐应用：sonner 硬编码系统栈（Windows 上 Segoe UI/雅黑）+ 13/12px
 *   固定，不跟项目的 Inter + HarmonyOS Sans SC 双字体栈与统一字号档 ——
 *   fontFamily inherit 吃 body 栈，toast/description 挂 text-sm!/text-xs!
 *   （! 压 sonner 样式表）随设置页字号变；
 * - richColors：按 success/info/warning/error 类型着色（sonner 内置调色板，
 *   亮色淡彩底/暗色深彩底随主题翻转，shadcn 文档同款用法）；
 * - action 槽（toast 右侧按钮）同色淡底（2026-11-20 用户定调：ghost 静息太
 *   隐身、黑底填充跳出色系）：静息 bg-current/10、hover 加深 /20，图标
 *   text-inherit —— 按钮始终是 toast 同色系的淡色块（红 toast 淡红、普通
 *   toast 中性，暗色主题自适应）；ml-3 固定外左边距、px-3 内边距（sonner
 *   缺省外距 auto 贴右、内距 8px 偏挤）；! 后缀工具类压 sonner 样式表。
 * showErrorToast：错误 toast 配方（useErrorToast 的呈现端，2026-11-20 用户
 * 定调）：标题「出错了」+ 详情 description、5s 自动消失（详情引擎控制台
 * 留痕）、右侧 action 槽 ghost 图标关闭钮（点击后 sonner 自动 dismiss）。
 * 标题可传（第二参，如「连接失败」）。
 */
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { toast } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon, XIcon } from "lucide-react"
import { useIsDarkMode } from "@/stores/appearance"

const Toaster = ({ ...props }: ToasterProps) => {
  const dark = useIsDarkMode()

  return (
    <Sonner
      theme={dark ? "dark" : "light"}
      className="toaster group"
      richColors
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          fontFamily: "inherit",
          // 条宽上限（非定宽）：缺省 356，长错误详情按条放宽（showErrorToast）
          "--width": "min(356px, calc(100vw - 32px))",
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          actionButton:
            "ml-3! bg-current/10! px-3! rounded-md! text-inherit! transition-colors! hover:bg-current/20!",
          // 随内容宽：fit-content，最小 160、最大 --width（width 由 sonner 样式表的 var 提供，这里压掉）
          toast: "text-sm! w-fit! min-w-40! max-w-(--width)",
          // sonner 给正文 flex:1（basis 0）+ min-width:0。toast 是 fit-content，正文得「按内容量宽、
          // 但可收缩」：flex-none 量宽正确却撑出 toast 边界（超长 IPC 报错横向溢出圆角）；
          // flex:0 1 auto 兼得 —— basis auto 参与 fit-content 量宽，shrink 1 让超长详情在 max-w 处折行。
          content: "flex-initial! min-w-0!",
          description: "text-xs!",
        },
      }}
      {...props}
    />
  )
}

/** 错误 toast 配方（见文件头注）；返回 toast id（当前无消费方，留作扩展） */
export function showErrorToast(description: string, title = "出错了"): string | number {
  return toast.error(title, {
    description,
    duration: 5000,
    // 长错误详情放宽上限（仍随内容宽，见文件头注）
    style: { "--width": "min(560px, calc(100vw - 32px))" } as React.CSSProperties,
    action: {
      // onClick 类型必填；sonner 点击 action 后自行 deleteToast，无需手动 dismiss
      onClick: () => {},
      label: (
        <span role="img" aria-label="关闭">
          <XIcon className="size-4" aria-hidden="true" />
        </span>
      ),
    },
  })
}

export { Toaster }
