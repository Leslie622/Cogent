import * as React from "react"
import { Menu as MenuPrimitive } from "@base-ui/react/menu"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"
import { ChevronRightIcon, CheckIcon } from "lucide-react"
import { MENU_SLIDE_ROOT_PROPS, MenuSlideRows, useMenuSlideEnabled } from '@/components/ui/menu-slide'

/**
 * 菜单尺寸档（2026-11-16 加 lg）：Content 下发 SizeContext，行/标签/分割线按
 * context 拼字面类 —— 不用 data-* 祖先变体（[[data-size=lg]_&]: 语法经隔离
 * 编译探针有效，但 vite 管线的 oxide 提取器对 TSX 源串里 [ 开头的候选实际
 * 不生成，产物缺失且 touch/清缓存均不恢复；字面条件类是百分百可靠的形态）。
 * size 不传 = 继承外层（React Context 沿 React 树传播、portal 不断 ——
 * SubContent 渲染走本组件且默认不传，子菜单面板自动跟随主面板放大）。
 *
 * 滑动胶囊（2026-11-28）：行高亮是否由单层滑动胶囊接管，由外观偏好「开启滑动动画」全局
 * 决定（menu-slide.tsx），不逐菜单设。开 = Content 内包行容器 + 胶囊，行只加 data-hover-slide、
 * 原有 focus:bg-* / warning / destructive 类一字不动（胶囊读行自己的底色与圆角）；关 = 不渲染
 *  任何额外节点，与未接入时一致。
 */
const MenuSizeContext = React.createContext<"default" | "lg">("default")
/** 「开启滑动动画」是否生效；Content 与各行按它决定包不包胶囊、打不打行标记 */
const MenuSlideContext = React.createContext(false)

function DropdownMenu({ ...props }: MenuPrimitive.Root.Props) {
  const slide = useMenuSlideEnabled()
  return (
    <MenuSlideContext.Provider value={slide}>
      <MenuPrimitive.Root data-slot="dropdown-menu" {...props} {...(slide ? MENU_SLIDE_ROOT_PROPS : {})} />
    </MenuSlideContext.Provider>
  )
}

function DropdownMenuPortal({ ...props }: MenuPrimitive.Portal.Props) {
  return <MenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
}

function DropdownMenuTrigger({ ...props }: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />
}

function DropdownMenuContent({
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  size,
  className,
  children,
  ...props
}: MenuPrimitive.Popup.Props &
  Pick<
    MenuPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset"
  > &
  VariantProps<typeof dropdownMenuContentVariants>) {
  const inherited = React.useContext(MenuSizeContext)
  const resolved = size ?? inherited
  const slide = React.useContext(MenuSlideContext)
  return (
    <MenuSizeContext.Provider value={resolved}>
      <MenuPrimitive.Portal>
        <MenuPrimitive.Positioner
          className="isolate z-50 outline-none"
          align={align}
          alignOffset={alignOffset}
          side={side}
          sideOffset={sideOffset}
        >
          <MenuPrimitive.Popup
                        data-slot="dropdown-menu-content"
            className={cn("scroll-fade-y scroll-fade-edges", dropdownMenuContentVariants({ size: resolved }), className)}
            {...props}
          >
            {slide ? <MenuSlideRows>{children}</MenuSlideRows> : children}
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </MenuSizeContext.Provider>
  )
}

const dropdownMenuContentVariants = cva(
  "popover-glass z-50 max-h-(--available-height) w-(--anchor-width) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95",
  {
    variants: {
      size: {
        // lg = 放大档：面板放宽（rounded-xl + p-1.5），行/标签/分割线的 lg
        // 形态在各自原语按 MenuSizeContext 拼字面类
        default: "",
        lg: "rounded-xl p-1.5",
      },
    },
    defaultVariants: {
      size: "default",
    },
  }
)

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  const size = React.useContext(MenuSizeContext)
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:pl-7",
        size === "lg" && "px-2 py-1.5",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: "default" | "destructive" | "warning" | "accent"
}) {
  const size = React.useContext(MenuSizeContext)
  const slide = React.useContext(MenuSlideContext)
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      data-hover-slide={slide ? "" : undefined}
      className={cn(
        // warning 变体（2026-11-11 加，照 destructive 同款模式）：focus 高亮态的
        // `**:text-accent-foreground` 会把所有后代强制染黑，子元素自定义色打不过
        // 它 —— 强调色必须在 item 层以变体声明并从通配染色中排除（权限菜单
        // 「完全访问」warning 琥珀 hover 变黑的修复）
        // accent 变体同款（2026-11-16）：自主模式 chrome-accent 蓝，hover 保持蓝底/蓝字
        "group/dropdown-menu-item relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:not-data-[variant=warning]:not-data-[variant=accent]:focus:**:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-[variant=warning]:text-warning data-[variant=warning]:focus:bg-warning/10 data-[variant=warning]:focus:text-warning data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive data-[variant=warning]:*:[svg]:text-warning data-[variant=accent]:text-chrome-accent data-[variant=accent]:focus:bg-chrome-accent/10 data-[variant=accent]:focus:text-chrome-accent data-[variant=accent]:*:[svg]:text-chrome-accent",
        size === "lg" && "gap-2 rounded-lg px-2 py-1.5",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  const size = React.useContext(MenuSizeContext)
  const slide = React.useContext(MenuSlideContext)
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      data-hover-slide={slide ? "" : undefined}
      className={cn(
        "flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-popup-open:bg-accent data-popup-open:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        size === "lg" && "gap-2 rounded-lg px-2 py-1.5",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  )
}

function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 0,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn("popover-glass-sub w-auto min-w-[96px] rounded-lg bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10 duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95", className )}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  const slide = React.useContext(MenuSlideContext)
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      data-hover-slide={slide ? "" : undefined}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      checked={checked}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuPrimitive.CheckboxItemIndicator>
          <CheckIcon />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  const slide = React.useContext(MenuSlideContext)
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      data-hover-slide={slide ? "" : undefined}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuPrimitive.RadioItemIndicator>
          <CheckIcon />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: MenuPrimitive.Separator.Props) {
  const size = React.useContext(MenuSizeContext)
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      // 背景色细条的上下边缘会分别取整；原生边框统一计算线宽，避免 125% 下忽粗忽细。
      className={cn("-mx-1 my-1 h-px border-t border-border", size === "lg" && "my-1.5", className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
