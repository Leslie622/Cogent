import { cn } from "cn"

function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-auto min-h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm border border-foreground/10 bg-foreground/5 px-1 font-sans text-xs font-medium text-muted-foreground select-none in-data-[slot=command-footer]:bg-background in-data-[slot=command-footer]:shadow-2xs dark:in-data-[slot=command-footer]:bg-muted/90 in-data-[slot=tooltip-content]:border-background/30 in-data-[slot=tooltip-content]:bg-background/20 in-data-[slot=tooltip-content]:text-background dark:in-data-[slot=tooltip-content]:bg-background/10 [&_svg:not([class*='size-'])]:size-3",
        className
      )}
      {...props}
    />
  )
}

function KbdGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <kbd
      data-slot="kbd-group"
      className={cn("inline-flex items-center gap-1", className)}
      {...props}
    />
  )
}

export { Kbd, KbdGroup }
