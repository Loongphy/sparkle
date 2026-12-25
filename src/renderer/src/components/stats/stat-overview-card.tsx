import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Button, Card, Separator, Tooltip } from '@heroui/react'
import { calcTraffic } from '@renderer/utils/calc'
import React, { memo, useState } from 'react'
import { IoChevronForward } from 'react-icons/io5'
import { MdDragIndicator, MdOutlinePublic, MdWidthFull, MdWidthNormal } from 'react-icons/md'

export interface OverviewChildItem {
  key: string
  name: string
  sub?: React.ReactNode
  down: number
  up: number
  liveCount?: number
  onOpen?: () => void
}

export interface OverviewRowItem {
  key: string
  name: string
  tag?: string
  sub?: React.ReactNode
  down: number
  up: number
  share: number
  barScale: number
  iconUrl?: string
  icon?: React.ReactNode
  letter?: string
  liveCount: number
  expandable: boolean
  onRowPress?: () => void
  children: OverviewChildItem[]
  totalChildCount: number
}

interface StatOverviewCardProps {
  id: TrafficStatsDimension
  title: string
  icon: React.ReactNode
  totalCount: number
  badge?: React.ReactNode
  emptyText?: string
  className?: string
  span?: TrafficStatsCardSpan
  onToggleSpan?: () => void
  items: OverviewRowItem[]
  onViewAll: () => void
  onViewItemDetail: (itemKey: string) => void
}

const MAX_INLINE_CHILDREN = 5

const OverviewItemIcon: React.FC<{
  iconUrl?: string
  icon?: React.ReactNode
  letter?: string
}> = ({ iconUrl, icon, letter }) => {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  if (iconUrl && failedUrl !== iconUrl) {
    return (
      <img
        src={iconUrl}
        alt=""
        className="w-7 h-7 rounded-md object-contain flex-none"
        onError={() => setFailedUrl(iconUrl)}
      />
    )
  }
  return (
    <div className="w-7 h-7 rounded-md flex-none bg-content2 flex items-center justify-center text-foreground-500 text-xs font-bold">
      {icon ?? (letter ? letter[0]?.toUpperCase() : <MdOutlinePublic className="text-base" />)}
    </div>
  )
}

const StatOverviewCard: React.FC<StatOverviewCardProps> = ({
  id,
  title,
  icon,
  totalCount,
  badge,
  emptyText = '暂无统计数据',
  className = '',
  span = 1,
  onToggleSpan,
  items,
  onViewAll,
  onViewItemDetail
}) => {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set())
  const { attributes, listeners, setNodeRef, transform: tf, transition, isDragging } = useSortable({
    id
  })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null

  const toggleKey = (key: string): void => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div
      ref={setNodeRef}
      style={{
        position: 'relative',
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 50 : undefined
      }}
      className={`${span === 2 ? 'lg:col-span-2' : 'lg:col-span-1'} ${className}`}
    >
      <Card
        className={`w-full h-full gap-0 p-0 overflow-hidden transition-shadow ${
          isDragging ? 'shadow-lg opacity-95 ring-1 ring-primary/40' : ''
        }`}
      >
        <div
          {...attributes}
          {...listeners}
          className="flex items-center justify-between gap-2 px-3.5 py-2.5 cursor-grab active:cursor-grabbing select-none"
        >
          <div className="flex items-center gap-2 min-w-0">
            <MdDragIndicator className="text-base text-foreground-400 flex-none -ml-1" />
            <span className="text-foreground-500 flex-none">{icon}</span>
            <span className="text-sm font-semibold truncate">{title}</span>
            {badge}
          </div>
          <div className="flex items-center gap-1 flex-none">
            {onToggleSpan && (
              <Tooltip delay={200}>
                <Button
                  size="sm"
                  isIconOnly
                  variant="ghost"
                  data-color="default"
                  className="hidden lg:inline-flex h-7 w-7 min-w-7 text-foreground-500"
                  aria-label={span === 2 ? '切换为半行显示' : '切换为整行显示'}
                  onPress={onToggleSpan}
                >
                  {span === 2 ? (
                    <MdWidthNormal className="text-base" />
                  ) : (
                    <MdWidthFull className="text-base" />
                  )}
                </Button>
                <Tooltip.Content placement="top">
                  {span === 2 ? '切换为半行显示' : '切换为整行显示'}
                </Tooltip.Content>
              </Tooltip>
            )}
            <Button
              size="sm"
              variant="ghost"
              data-color="default"
              className="h-7 px-2 text-xs text-foreground-500 flex-none gap-0.5 tabular-nums"
              onPress={onViewAll}
            >
              <span>{totalCount > 0 ? `查看全部 (${totalCount})` : '查看全部'}</span>
              <IoChevronForward className="text-sm" />
            </Button>
          </div>
        </div>
        <Separator />
      <div className="p-1.5">
        {items.length === 0 ? (
          <div className="py-6 text-center text-xs text-foreground-500">{emptyText}</div>
        ) : (
          items.map((item, idx) => {
            const total = item.down + item.up
            const downPct = total > 0 ? (item.down / total) * 100 : 0
            const expanded = expandedKeys.has(item.key)
            const interactive = item.expandable || Boolean(item.onRowPress)
            const handlePress = item.expandable ? () => toggleKey(item.key) : item.onRowPress
            const visibleChildren = item.children.slice(0, MAX_INLINE_CHILDREN)
            const hasMoreChildren =
              item.totalChildCount > MAX_INLINE_CHILDREN ||
              item.children.length > MAX_INLINE_CHILDREN

            return (
              <div key={item.key} className="rounded-lg">
                <div
                  className={`flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-content2/60 transition-colors ${
                    interactive ? 'cursor-pointer select-none' : ''
                  }`}
                  role={interactive ? 'button' : undefined}
                  tabIndex={interactive ? 0 : undefined}
                  onClick={interactive ? handlePress : undefined}
                  onKeyDown={
                    interactive
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            handlePress?.()
                          }
                        }
                      : undefined
                  }
                >
                  <div
                    className={`w-4 text-center text-xs font-bold tabular-nums flex-none ${
                      idx === 0
                        ? 'text-yellow-500'
                        : idx === 1
                          ? 'text-gray-300'
                          : idx === 2
                            ? 'text-amber-700'
                            : 'text-foreground-500'
                    }`}
                  >
                    {idx + 1}
                  </div>
                  <OverviewItemIcon
                    iconUrl={item.iconUrl}
                    icon={item.icon}
                    letter={item.letter}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {item.liveCount > 0 && (
                        <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse flex-none" />
                      )}
                      <span
                        className={`truncate text-[13px] font-medium flag-emoji ${
                          item.tag ? 'shrink-0 max-w-[60%]' : ''
                        }`}
                      >
                        {item.name}
                      </span>
                      {item.tag && (
                        <span
                          className="text-[11px] text-foreground-500 bg-content2 px-1.5 py-0.5 rounded-md truncate flag-emoji min-w-0"
                          title={item.tag}
                        >
                          {item.tag}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 mt-0.5 min-w-0">
                      <div className="w-16 h-1.5 rounded-full bg-content2 overflow-hidden flex-none hidden sm:block">
                        <div className="flex h-full" style={{ width: `${item.barScale}%` }}>
                          <div className="bg-primary h-full" style={{ width: `${downPct}%` }} />
                          <div
                            className="bg-success h-full"
                            style={{ width: `${100 - downPct}%` }}
                          />
                        </div>
                      </div>
                      {item.sub && (
                        <div className="truncate text-[11px] text-foreground-500 flag-emoji">
                          {item.sub}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="text-right flex-none tabular-nums">
                    <div className="text-[13px] font-semibold leading-tight">
                      {calcTraffic(total)}
                    </div>
                    <div className="text-[11px] text-foreground-500 leading-tight">
                      {item.share.toFixed(1)}%
                    </div>
                  </div>
                  <div className="w-4 flex items-center justify-center flex-none">
                    {item.expandable && (
                      <IoChevronForward
                        className={`text-sm text-foreground-400 transition-transform duration-150 ${
                          expanded ? 'rotate-90' : ''
                        }`}
                      />
                    )}
                  </div>
                </div>
                {expanded && (
                  <div className="ml-8 mr-2 mb-1 pl-2.5 border-l border-divider space-y-0.5">
                    {visibleChildren.map((child) => {
                      const cTotal = child.down + child.up
                      const isLive = (child.liveCount ?? 0) > 0
                      return (
                        <div
                          key={child.key}
                          className={`flex items-center justify-between gap-2 px-2 py-1 rounded-md hover:bg-content2/60 ${
                            child.onOpen ? 'cursor-pointer' : ''
                          }`}
                          role={child.onOpen ? 'button' : undefined}
                          onClick={child.onOpen}
                        >
                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                            {isLive && (
                              <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse flex-none" />
                            )}
                            <span className="truncate text-xs flag-emoji">{child.name}</span>
                            {child.sub && (
                              <span className="truncate text-[11px] text-foreground-500 flex-none">
                                {child.sub}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 flex-none tabular-nums">
                            <span className="text-xs font-medium">{calcTraffic(cTotal)}</span>
                            <span className="text-[10px] text-primary hidden sm:inline">
                              ↓{calcTraffic(child.down)}
                            </span>
                            <span className="text-[10px] text-success hidden sm:inline">
                              ↑{calcTraffic(child.up)}
                            </span>
                          </div>
                        </div>
                      )
                    })}
                    {hasMoreChildren && (
                      <div className="pt-0.5">
                        <Button
                          size="sm"
                          variant="ghost"
                          data-color="default"
                          className="h-6 px-2 text-[11px] text-foreground-500"
                          onPress={() => onViewItemDetail(item.key)}
                        >
                          {`在详情中查看全部 ${Math.max(item.totalChildCount, item.children.length)} 项 →`}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
      </Card>
    </div>
  )
}

export default memo(StatOverviewCard)
