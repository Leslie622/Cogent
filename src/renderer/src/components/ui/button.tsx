import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all duration-(--hover-transition-duration) outline-none select-none active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        // 设置行内操作统一为透明底；浅底列表和深色下均保留清晰的悬停层。
        "settings-ghost":
          "hover:bg-accent-foreground/10 hover:text-foreground focus-visible:bg-accent-foreground/10 aria-expanded:bg-accent-foreground/10 dark:hover:bg-accent-foreground/15 dark:focus-visible:bg-accent-foreground/15 dark:aria-expanded:bg-accent-foreground/15",
        // 侧栏入口与会话行使用同深度的软叠背景，明暗主题均沿用同一配方。
        "ghost-soft":
          "hover:bg-accent-foreground/5 hover:text-foreground aria-expanded:bg-accent-foreground/5 aria-expanded:text-foreground",
        // 项目信息条已有 muted 底色，悬停需软叠才能看见；空值仅降低文字层级。
        project:
          "text-foreground data-[empty=true]:text-muted-foreground hover:bg-accent-foreground/5 aria-expanded:bg-muted",
        // 文档分区只在悬停时提示可点击，展开态不另铺一层卡片底色。
        disclosure: "hover:bg-muted hover:text-foreground dark:hover:bg-muted/50",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        header: "h-auto min-h-7 gap-1 px-2 py-0.5",
        // 控制台的标题触发器和工具操作统一字号、字重与内距，避免多档按钮混排。
        console: "h-auto min-h-7 py-0.5 gap-1.5 px-2 text-sm font-normal [&_svg:not([class*='size-'])]:size-3.5",
        default:
          "h-auto min-h-8 py-0.5 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-auto min-h-6 py-0.5 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-auto min-h-7 py-0.5 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-auto min-h-9 py-0.5 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-8",
        "icon-2xs": "size-4.5 rounded-sm [&_svg:not([class*='size-'])]:size-3",
        "icon-xs":
          "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
        "icon-lg": "size-9",
        // 胶囊档（TodoStrip 折叠态等浮层小控件）：不定高、圆角满、内距紧
        pill: "h-auto gap-1.5 rounded-full px-3 py-1.5 text-sm",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
