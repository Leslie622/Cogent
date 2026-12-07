/**
 * 日历原语（shadcn Calendar / Base UI 变体）。
 * 组合 React DayPicker（v10）：范围选择 + 中文月历 + 周一起；不写全局 CSS。
 * 标题用左右箭头翻月，不再叠月份/年份下拉（设置页日期面板只保留一个日历）。
 */
import { DayPicker, type DayPickerProps } from 'react-day-picker'
import { zhCN } from 'date-fns/locale'
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from 'cn'
import { buttonVariants } from '@/components/ui/button'

export function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  captionLayout = 'label',
  ...props
}: DayPickerProps) {
  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      weekStartsOn={1}
      locale={zhCN}
      captionLayout={captionLayout}
      formatters={{
        formatCaption: (date) => `${date.getFullYear()}年${date.getMonth() + 1}月`,
        formatWeekdayName: (date) => ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()] ?? ''
      }}
      className={cn('p-3', className)}
      classNames={{
        months: 'relative flex flex-col gap-4 sm:flex-row',
        month: 'w-full',
        month_caption: 'flex h-9 w-full items-center justify-center px-8',
        caption_label: 'text-sm font-medium',
        nav: 'absolute inset-x-0 top-0 flex w-full items-center justify-between',
        button_previous: cn(buttonVariants({ variant: 'ghost', size: 'icon-xs' }), 'size-7 p-0'),
        button_next: cn(buttonVariants({ variant: 'ghost', size: 'icon-xs' }), 'size-7 p-0'),
        month_grid: 'mt-2 w-full border-collapse',
        weekdays: 'flex',
        weekday: 'w-9 text-center text-xs font-normal text-muted-foreground',
        week: 'mt-0.5 flex w-full',
        day: 'size-9 p-0 text-center',
        day_button: 'size-9 rounded-md p-0 text-sm font-normal hover:bg-muted',
        selected: 'rounded-md bg-primary text-primary-foreground [&_button:hover]:bg-primary',
        range_start: 'rounded-l-md',
        range_end: 'rounded-r-md',
        // 范围中段必须是浅底，不能被 selected 的 bg-primary 盖成整段黑块。
        range_middle: 'rounded-none! bg-muted! text-foreground! [&_button:hover]:bg-muted!',
        today: 'font-semibold',
        outside: 'text-muted-foreground/60',
        disabled: 'opacity-40',
        hidden: 'invisible',
        ...classNames
      }}
      components={{
        Chevron: ({ orientation }) => (orientation === 'left' ? <ChevronLeft /> : orientation === 'right' ? <ChevronRight /> : <ChevronDown />)
      }}
      {...props}
    />
  )
}
