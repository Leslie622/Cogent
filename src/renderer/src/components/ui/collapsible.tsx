/** 折叠原语：导航保留常驻列表；设置内容以裁剪层过渡高度，关闭后交由 Base UI 卸载。 */
import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible"
import { cn } from "cn"

function Collapsible({ ...props }: CollapsiblePrimitive.Root.Props) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  return (
    <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />
  )
}

/** 导航列表常驻以保留嵌套项目状态；起步态只用于恢复显示，反向开合从当前高度续接。 */
function CollapsibleContent({
  variant = "default",
  className,
  children,
  ...props
}: CollapsiblePrimitive.Panel.Props & { variant?: "default" | "navigation" | "settings" }) {
  const navigation = variant === "navigation"
  if (variant === "settings") return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-content"
      className="grid min-w-0 grid-rows-[minmax(0,0fr)] transition-[grid-template-rows] duration-(--hover-transition-duration) ease-out data-open:grid-rows-[minmax(0,1fr)] data-open:duration-[calc(var(--hover-transition-duration)*2)] data-open:ease-in-out data-starting-style:grid-rows-[minmax(0,0fr)] data-ending-style:grid-rows-[minmax(0,0fr)] motion-reduce:transition-none"
      {...props}
      render={(panelProps, state) => <div {...panelProps}>
        <div className="min-h-0 min-w-0 overflow-hidden"><div className={typeof className === 'function' ? className(state) : className}>{children}</div></div>
      </div>}
    />
  )
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-content"
      keepMounted={navigation}
      className={navigation ? cn(
        "grid min-w-0 grid-rows-[minmax(0,0fr)] transition-[grid-template-rows] duration-200 ease-out data-open:grid-rows-[minmax(0,1fr)] data-starting-style:starting:grid-rows-[minmax(0,0fr)] data-ending-style:grid-rows-[minmax(0,0fr)] motion-reduce:transition-none",
        className
      ) : className}
      {...props}
    >
      {navigation ? (
        <div className="min-h-0 min-w-0 overflow-hidden">
          {/* 裁剪层不做 flex 容器，避免收拢轨道压缩行高；间距随完整列表一起被裁。 */}
          <div className="flex min-w-0 flex-col gap-0.5 pt-0.5">
            {children}
          </div>
        </div>
      ) : children}
    </CollapsiblePrimitive.Panel>
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
