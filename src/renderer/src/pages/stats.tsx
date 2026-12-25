import {
  closestCenter,
  DndContext,
  pointerWithin,
  type CollisionDetection,
  type DragEndEvent
} from '@dnd-kit/core'
import {
  arrayMove,
  rectSortingStrategy,
  SortableContext,
  useSortable
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import BasePage from '@renderer/components/base/base-page'
import StatItem, {
  StatChildRow,
  formatLastActive,
  leadingEmoji
} from '@renderer/components/stats/stat-item'
import StatOverviewCard, {
  type OverviewRowItem
} from '@renderer/components/stats/stat-overview-card'
import { siderSortingStrategy } from '@renderer/components/sider/sider-sorting'
import LiveConnsModal from '@renderer/components/stats/live-conns-modal'
import ConnectionDetailModal from '@renderer/components/connections/connection-detail-modal'
import { Button, Card, Chip, InputGroup, ListBox, Select, Separator } from '@heroui/react'
import { calcTraffic } from '@renderer/utils/calc'
import { includesIgnoreCase } from '@renderer/utils/includes'
import { STATS_REFRESH_INTERVAL } from '@renderer/utils/stats'
import { connDomainKey, etldOf, UNKNOWN_DOMAIN } from '../../../shared/domain'
import { compileRegionFlagRules, resolveNodeFlag } from '../../../shared/regionFlag'
import { connPolicyGroup, connProxyNode, isDialerProxyConnection } from '../../../shared/traffic'
import {
  getAppName,
  getDomainIcon,
  getIconDataURL,
  getTrafficStats,
  resetTrafficStats
} from '@renderer/utils/ipc'
import { cropAndPadTransparent } from '@renderer/utils/image'
import { platform } from '@renderer/utils/init'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useCardDndSensors } from '@renderer/hooks/use-card-dnd-sensors'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { useGroups } from '@renderer/hooks/use-groups'
import { notify } from '@renderer/utils/notification'
import { useTheme } from 'next-themes'
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Virtuoso } from 'react-virtuoso'
import { CgTrash } from 'react-icons/cg'
import { IoArrowBack, IoPause, IoPlay } from 'react-icons/io5'
import {
  MdAltRoute,
  MdApps,
  MdCloudQueue,
  MdFileDownload,
  MdLan,
  MdOutlinePublic,
  MdRouter
} from 'react-icons/md'

const DEFAULT_VISIBLE_CHILDREN = 50
const OVERVIEW_TOP_N = 5

const DEFAULT_SUMMARY_ORDER: TrafficStatsSummaryKey[] = ['total', 'down', 'up', 'conns']
const DEFAULT_CARD_ORDER: TrafficStatsDimension[] = ['provider', 'node', 'group', 'domain', 'app']
const DEFAULT_CARD_SPANS: Record<TrafficStatsDimension, TrafficStatsCardSpan> = {
  provider: 1,
  node: 1,
  group: 1,
  domain: 1,
  app: 2
}

const detectCardCollision: CollisionDetection = (args) => {
  const visibleArgs = {
    ...args,
    droppableContainers: args.droppableContainers.filter(({ id }) => {
      const rect = args.droppableRects.get(id)
      return rect && rect.width > 0 && rect.height > 0
    })
  }
  const pointerCollisions = pointerWithin(visibleArgs)
  return pointerCollisions.length > 0 ? pointerCollisions : closestCenter(visibleArgs)
}

function normalizeOrder<T extends string>(saved: T[] | undefined, defaults: T[]): T[] {
  if (!saved?.length) return defaults
  const allowed = new Set<string>(defaults)
  const seen = new Set<string>()
  const out: T[] = []
  for (const k of saved) {
    if (allowed.has(k) && !seen.has(k)) {
      seen.add(k)
      out.push(k)
    }
  }
  for (const k of defaults) {
    if (!seen.has(k)) out.push(k)
  }
  return out
}

const SortableSummaryCard = memo(function SortableSummaryCard({
  id,
  children
}: {
  id: TrafficStatsSummaryKey
  children: React.ReactNode
}) {
  const { attributes, listeners, setNodeRef, transform: tf, transition, isDragging } = useSortable({
    id
  })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null
  return (
    <div
      ref={setNodeRef}
      style={{
        position: 'relative',
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 50 : undefined
      }}
      {...attributes}
      {...listeners}
      className="cursor-grab active:cursor-grabbing select-none"
    >
      <Card
        className={`px-3 py-2 gap-1 h-full transition-shadow ${
          isDragging ? 'shadow-lg opacity-95 ring-1 ring-primary/40' : ''
        }`}
      >
        {children}
      </Card>
    </div>
  )
})

const DIMENSION_LABELS: Record<TrafficStatsDimension, string> = {
  provider: 'Provider 流量',
  node: '节点流量',
  group: '策略组流量',
  domain: '域名流量',
  app: '应用流量'
}

const DIMENSION_UNIT_LABELS: Record<TrafficStatsDimension, string> = {
  provider: 'Provider',
  node: '节点',
  group: '策略组',
  domain: '域名',
  app: '应用'
}

function formatVehicleType(type?: string, direct?: boolean): string {
  if (direct) return '直连'
  switch (type) {
    case 'Profile':
      return '当前订阅'
    case 'HTTP':
      return 'HTTP 订阅'
    case 'File':
      return '本地文件'
    case 'Inline':
      return '内联节点'
    default:
      return type || ''
  }
}

function stripDirect<T extends TrafficStatChild>(r: T): T {
  if (!r.routes?.some((rt) => rt.direct)) return r
  const d = r.routes
    .filter((rt) => rt.direct)
    .reduce(
      (a, rt) => ({
        down: a.down + rt.down,
        up: a.up + rt.up,
        conns: a.conns + rt.conns
      }),
      { down: 0, up: 0, conns: 0 }
    )
  return {
    ...r,
    down: Math.max(0, r.down - d.down),
    up: Math.max(0, r.up - d.up),
    conns: Math.max(0, r.conns - d.conns),
    routes: r.routes.filter((rt) => !rt.direct)
  }
}

function keepActiveChild(c: TrafficStatChild): boolean {
  return c.down + c.up > 0 || c.conns > 0
}

function byTotalDesc(a: { down: number; up: number }, b: { down: number; up: number }): number {
  return b.down + b.up - (a.down + a.up)
}

function resolveGroupIconUrl(icon?: string): string {
  if (!icon) return ''
  return icon.startsWith('<svg')
    ? `data:image/svg+xml;utf8,${icon}`
    : localStorage.getItem(icon) || icon
}

const OTHER_ROUTE = '(其他)'

function resolveGroupActualNode(
  groupName: string,
  allGroupMap: Map<string, ControllerGroupDetail>,
  routes?: TrafficRouteStat[],
  liveConns?: ControllerConnectionDetail[]
): string {
  const visited = new Set<string>([groupName])
  let cur = allGroupMap.get(groupName)?.now || ''
  while (cur && allGroupMap.has(cur) && !visited.has(cur)) {
    visited.add(cur)
    const next = allGroupMap.get(cur)?.now || ''
    if (!next) break
    cur = next
  }
  if (!cur) {
    cur =
      liveConns?.[0]?.chains?.[0] ||
      routes?.find((r) => r.node && r.node !== OTHER_ROUTE)?.node ||
      ''
  }
  return cur && cur !== groupName ? cur : ''
}

type DetailRow =
  | TrafficProviderStat
  | TrafficNodeStat
  | TrafficGroupStat
  | TrafficDomainStat
  | TrafficAppStat

interface LiveSelection {
  title: string
  host?: string
  appKey?: string
  groupKey?: string
  nodeKey?: string
  iconUrl?: string
}

const Stats: React.FC = () => {
  const { appConfig, patchAppConfig } = useAppConfig()
  const { controledMihomoConfig } = useControledMihomoConfig()
  const { groups: proxyGroups = [] } = useGroups()
  const {
    statsRange = 'run',
    statsHideDirect = false,
    statsCardOrder,
    statsCardSpans,
    statsSummaryOrder,
    connectionInterval = 500,
    displayIcon = true,
    displayAppName = true
  } = appConfig || {}
  const statsDomainMode: TrafficStatsDomainMode = 'etld'
  const { 'find-process-mode': findProcessMode = 'always' } = controledMihomoConfig || {}
  const { resolvedTheme } = useTheme()
  const preferDark = resolvedTheme === 'dark'
  const iconKey = useCallback((name: string) => `${name}|${preferDark ? 1 : 0}`, [preferDark])
  const sensors = useCardDndSensors({ mouseDistance: 6, touchDelay: 200, touchTolerance: 8 })

  const [pendingSummaryOrder, setPendingSummaryOrder] = useState<TrafficStatsSummaryKey[] | null>(
    null
  )
  const [pendingCardOrder, setPendingCardOrder] = useState<TrafficStatsDimension[] | null>(null)
  const summaryOrder = useMemo(
    () => pendingSummaryOrder ?? normalizeOrder(statsSummaryOrder, DEFAULT_SUMMARY_ORDER),
    [pendingSummaryOrder, statsSummaryOrder]
  )
  const cardOrder = useMemo(
    () => pendingCardOrder ?? normalizeOrder(statsCardOrder, DEFAULT_CARD_ORDER),
    [pendingCardOrder, statsCardOrder]
  )
  const cardSpans = useMemo<Record<TrafficStatsDimension, TrafficStatsCardSpan>>(() => {
    const out = { ...DEFAULT_CARD_SPANS }
    if (statsCardSpans) {
      for (const dim of DEFAULT_CARD_ORDER) {
        const v = statsCardSpans[dim]
        if (v === 1 || v === 2) out[dim] = v
      }
    }
    return out
  }, [statsCardSpans])

  const handleSummaryDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event
      if (!over || active.id === over.id) return
      const oldIndex = summaryOrder.indexOf(active.id as TrafficStatsSummaryKey)
      const newIndex = summaryOrder.indexOf(over.id as TrafficStatsSummaryKey)
      if (oldIndex < 0 || newIndex < 0) return
      const next = arrayMove(summaryOrder, oldIndex, newIndex)
      setPendingSummaryOrder(next)
      void patchAppConfig({ statsSummaryOrder: next }).finally(() => setPendingSummaryOrder(null))
    },
    [summaryOrder, patchAppConfig]
  )

  const handleCardDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event
      if (!over || active.id === over.id) return
      const oldIndex = cardOrder.indexOf(active.id as TrafficStatsDimension)
      const newIndex = cardOrder.indexOf(over.id as TrafficStatsDimension)
      if (oldIndex < 0 || newIndex < 0) return
      const next = arrayMove(cardOrder, oldIndex, newIndex)
      setPendingCardOrder(next)
      void patchAppConfig({ statsCardOrder: next }).finally(() => setPendingCardOrder(null))
    },
    [cardOrder, patchAppConfig]
  )

  const handleToggleCardSpan = useCallback(
    (dim: TrafficStatsDimension) => {
      const nextSpan: TrafficStatsCardSpan = cardSpans[dim] === 2 ? 1 : 2
      void patchAppConfig({ statsCardSpans: { ...cardSpans, [dim]: nextSpan } })
    },
    [cardSpans, patchAppConfig]
  )

  const [detailDim, setDetailDim] = useState<TrafficStatsDimension | null>(null)
  const [detailInitialIndex, setDetailInitialIndex] = useState(0)
  const [filter, setFilter] = useState('')
  const [paused, setPaused] = useState(false)
  const [data, setData] = useState<TrafficStatsResult>()
  const [liveConns, setLiveConns] = useState<ControllerConnectionDetail[]>([])
  const [liveSel, setLiveSel] = useState<LiveSelection>()
  const [detailConn, setDetailConn] = useState<ControllerConnectionDetail>()
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [showAllChildren, setShowAllChildren] = useState<Set<string>>(new Set())
  const [resetArmed, setResetArmed] = useState(false)
  const pausedRef = useRef(paused)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [iconMap, setIconMap] = useState<Record<string, string>>({})
  const [appNameCache, setAppNameCache] = useState<Record<string, string>>({})
  const [domainIconMap, setDomainIconMap] = useState<Record<string, string>>({})
  const iconQueue = useRef(new Set<string>())
  const processingIcons = useRef(new Set<string>())
  const iconTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const appNameQueue = useRef(new Set<string>())
  const processingAppNames = useRef(new Set<string>())
  const appNameTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const domainIconQueue = useRef(new Set<string>())
  const processingDomainIcons = useRef(new Set<string>())
  const requestedDomainIcons = useRef(new Set<string>())
  const domainIconTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  pausedRef.current = paused
  const livePrevRef = useRef(new Map<string, { down: number; up: number }>())

  const isDirectConn = useCallback(
    (c: ControllerConnectionDetail) => !c.chains?.length || c.chains.includes('DIRECT'),
    []
  )
  const effectiveLiveConns = useMemo(
    () => (statsHideDirect ? liveConns.filter((c) => !isDirectConn(c)) : liveConns),
    [liveConns, statsHideDirect, isDirectConn]
  )
  const effectiveUserLiveConns = useMemo(
    () => effectiveLiveConns.filter((c) => !isDialerProxyConnection(c)),
    [effectiveLiveConns]
  )

  useEffect(() => {
    const handler = (_e: unknown, info: ControllerConnections): void => {
      if (pausedRef.current) return
      const prev = livePrevRef.current
      const next = new Map<string, { down: number; up: number }>()
      const ratio = 1000 / connectionInterval
      const conns = (info.connections ?? []).map((conn) => {
        const p = prev.get(conn.id)
        next.set(conn.id, { down: conn.download, up: conn.upload })
        const metadata =
          conn.metadata.type === 'Inner'
            ? { ...conn.metadata, process: 'mihomo', processPath: 'mihomo' }
            : conn.metadata
        return {
          ...conn,
          metadata,
          isActive: true,
          downloadSpeed: p ? Math.max(0, Math.round((conn.download - p.down) * ratio)) : 0,
          uploadSpeed: p ? Math.max(0, Math.round((conn.upload - p.up) * ratio)) : 0
        }
      })
      livePrevRef.current = next
      setLiveConns(conns)
    }
    window.electron.ipcRenderer.on('mihomoConnections', handler)
    return (): void => {
      window.electron.ipcRenderer.removeAllListeners('mihomoConnections')
    }
  }, [connectionInterval])

  const liveDomainMap = useMemo(() => {
    const map = new Map<string, ControllerConnectionDetail[]>()
    for (const conn of effectiveUserLiveConns) {
      const { key, isIp } = connDomainKey(conn.metadata)
      const ip = isIp || key === UNKNOWN_DOMAIN
      const gk = statsDomainMode === 'etld' ? (ip ? key : etldOf(key)) : key
      const arr = map.get(gk) ?? []
      arr.push(conn)
      map.set(gk, arr)
    }
    return map
  }, [effectiveUserLiveConns, statsDomainMode])

  const liveHostMap = useMemo(() => {
    const map = new Map<string, ControllerConnectionDetail[]>()
    for (const conn of effectiveUserLiveConns) {
      const { key } = connDomainKey(conn.metadata)
      const arr = map.get(key) ?? []
      arr.push(conn)
      map.set(key, arr)
    }
    return map
  }, [effectiveUserLiveConns])

  const proxyGroupMap = useMemo(() => {
    const map = new Map<string, ControllerMixedGroup>()
    for (const g of proxyGroups) {
      map.set(g.name, g)
    }
    return map
  }, [proxyGroups])

  const allGroupMap = useMemo(() => {
    const map = new Map<string, ControllerGroupDetail>()
    for (const g of proxyGroups) {
      map.set(g.name, g)
      for (const item of g.all ?? []) {
        if (item && 'now' in item && 'all' in item && typeof item.now === 'string') {
          map.set(item.name, item as ControllerGroupDetail)
        }
      }
    }
    return map
  }, [proxyGroups])

  const liveAppMap = useMemo(() => {
    const map = new Map<string, ControllerConnectionDetail[]>()
    for (const conn of effectiveUserLiveConns) {
      const md = conn.metadata
      const key = md.processPath || md.process || '(unknown)'
      const arr = map.get(key) ?? []
      arr.push(conn)
      map.set(key, arr)
    }
    return map
  }, [effectiveUserLiveConns])

  const liveGroupMap = useMemo(() => {
    const map = new Map<string, ControllerConnectionDetail[]>()
    for (const conn of effectiveLiveConns) {
      const key = connPolicyGroup(conn.chains)
      const arr = map.get(key) ?? []
      arr.push(conn)
      map.set(key, arr)
    }
    return map
  }, [effectiveLiveConns])

  const liveNodeMap = useMemo(() => {
    const map = new Map<string, ControllerConnectionDetail[]>()
    for (const conn of effectiveLiveConns) {
      const key = connProxyNode(conn.chains)
      const arr = map.get(key) ?? []
      arr.push(conn)
      map.set(key, arr)
    }
    return map
  }, [effectiveLiveConns])

  const nodeToProviderMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const n of data?.nodes ?? []) {
      map.set(n.name, n.provider)
    }
    return map
  }, [data?.nodes])

  const liveProviderMap = useMemo(() => {
    const map = new Map<string, ControllerConnectionDetail[]>()
    for (const conn of effectiveLiveConns) {
      const nodeKey = connProxyNode(conn.chains)
      const key =
        nodeToProviderMap.get(nodeKey) ?? (nodeKey === 'DIRECT' ? 'DIRECT' : '(未归属)')
      const arr = map.get(key) ?? []
      arr.push(conn)
      map.set(key, arr)
    }
    return map
  }, [effectiveLiveConns, nodeToProviderMap])

  const openLiveConns = useCallback((conns: ControllerConnectionDetail[], sel: LiveSelection) => {
    if (conns.length === 1) setDetailConn(conns[0])
    else setLiveSel(sel)
  }, [])

  const liveModalConns = useMemo(() => {
    if (!liveSel) return []
    if (liveSel.appKey !== undefined) {
      const pool = liveAppMap.get(liveSel.appKey) ?? []
      return liveSel.host !== undefined
        ? pool.filter((c) => connDomainKey(c.metadata).key === liveSel.host)
        : pool
    }
    if (liveSel.groupKey !== undefined) {
      const pool = liveGroupMap.get(liveSel.groupKey) ?? []
      return liveSel.host !== undefined
        ? pool.filter((c) => connDomainKey(c.metadata).key === liveSel.host)
        : pool
    }
    if (liveSel.nodeKey !== undefined) {
      const pool = liveNodeMap.get(liveSel.nodeKey) ?? []
      return liveSel.host !== undefined
        ? pool.filter((c) => connDomainKey(c.metadata).key === liveSel.host)
        : pool
    }
    if (liveSel.host !== undefined) {
      return effectiveUserLiveConns.filter((c) => connDomainKey(c.metadata).key === liveSel.host)
    }
    return []
  }, [liveSel, effectiveUserLiveConns, liveAppMap, liveGroupMap, liveNodeMap])

  useEffect(() => {
    let mounted = true
    const load = async (): Promise<void> => {
      if (pausedRef.current) return
      try {
        const res = await getTrafficStats(statsRange, statsDomainMode)
        if (mounted) setData(res)
      } catch {
        // ignore
      }
    }
    void load()
    const timer = setInterval(load, STATS_REFRESH_INTERVAL)
    return (): void => {
      mounted = false
      clearInterval(timer)
    }
  }, [statsRange, statsDomainMode])

  const processIconQueue = useCallback(async () => {
    iconTimer.current = null
    if (iconQueue.current.size === 0) return
    const slots = Math.max(0, 5 - processingIcons.current.size)
    if (slots === 0) {
      iconTimer.current = setTimeout(processIconQueue, 50)
      return
    }
    const batch = Array.from(iconQueue.current).slice(0, slots)
    batch.forEach((p) => iconQueue.current.delete(p))
    await Promise.all(
      batch.map(async (p) => {
        if (processingIcons.current.has(p)) return
        processingIcons.current.add(p)
        try {
          const raw = await getIconDataURL(p)
          if (!raw) return
          let url = raw.startsWith('data:') ? raw : `data:image/png;base64,${raw}`
          if (platform !== 'darwin') url = await cropAndPadTransparent(url)
          try {
            localStorage.setItem(p, url)
          } catch {
            // ignore
          }
          setIconMap((prev) => ({ ...prev, [p]: url }))
        } catch {
          // ignore
        } finally {
          processingIcons.current.delete(p)
        }
      })
    )
    if (iconQueue.current.size > 0 && !iconTimer.current) {
      iconTimer.current = setTimeout(processIconQueue, 50)
    }
  }, [])

  const processAppNameQueue = useCallback(async () => {
    appNameTimer.current = null
    if (appNameQueue.current.size === 0) return
    const slots = Math.max(0, 3 - processingAppNames.current.size)
    if (slots === 0) {
      appNameTimer.current = setTimeout(processAppNameQueue, 100)
      return
    }
    const batch = Array.from(appNameQueue.current).slice(0, slots)
    batch.forEach((p) => appNameQueue.current.delete(p))
    await Promise.all(
      batch.map(async (p) => {
        if (processingAppNames.current.has(p)) return
        processingAppNames.current.add(p)
        try {
          const name = await getAppName(p)
          if (name) setAppNameCache((prev) => ({ ...prev, [p]: name }))
        } catch {
          // ignore
        } finally {
          processingAppNames.current.delete(p)
        }
      })
    )
    if (appNameQueue.current.size > 0 && !appNameTimer.current) {
      appNameTimer.current = setTimeout(processAppNameQueue, 100)
    }
  }, [])

  const processDomainIconQueue = useCallback(async () => {
    domainIconTimer.current = null
    if (domainIconQueue.current.size === 0) return
    const slots = Math.max(0, 4 - processingDomainIcons.current.size)
    if (slots === 0) {
      domainIconTimer.current = setTimeout(processDomainIconQueue, 50)
      return
    }
    const batch = Array.from(domainIconQueue.current).slice(0, slots)
    batch.forEach((d) => domainIconQueue.current.delete(d))
    await Promise.all(
      batch.map(async (d) => {
        if (processingDomainIcons.current.has(d)) return
        processingDomainIcons.current.add(d)
        try {
          const sep = d.lastIndexOf('|')
          const name = d.slice(0, sep)
          const url = await getDomainIcon(name, d.slice(sep + 1) === '1')
          if (url) setDomainIconMap((prev) => ({ ...prev, [d]: url }))
        } catch {
          // ignore
        } finally {
          processingDomainIcons.current.delete(d)
        }
      })
    )
    if (domainIconQueue.current.size > 0 && !domainIconTimer.current) {
      domainIconTimer.current = setTimeout(processDomainIconQueue, 50)
    }
  }, [])

  const requestDomainIcon = useCallback(
    (name: string) => {
      if (!name) return
      const key = iconKey(name)
      if (domainIconMap[key] || requestedDomainIcons.current.has(key)) return
      requestedDomainIcons.current.add(key)
      domainIconQueue.current.add(key)
      if (!domainIconTimer.current) {
        domainIconTimer.current = setTimeout(processDomainIconQueue, 10)
      }
    },
    [domainIconMap, processDomainIconQueue, iconKey]
  )

  const requestAppAssets = useCallback(
    (path: string) => {
      if (!path || path === 'mihomo') return
      if (displayIcon && findProcessMode !== 'off' && !iconMap[path]) {
        const cached = localStorage.getItem(path)
        if (cached) {
          setIconMap((prev) => (prev[path] ? prev : { ...prev, [path]: cached }))
        } else if (!processingIcons.current.has(path)) {
          iconQueue.current.add(path)
          if (!iconTimer.current) iconTimer.current = setTimeout(processIconQueue, 10)
        }
      }
      if (displayAppName && !appNameCache[path] && !processingAppNames.current.has(path)) {
        appNameQueue.current.add(path)
        if (!appNameTimer.current) appNameTimer.current = setTimeout(processAppNameQueue, 10)
      }
    },
    [
      displayIcon,
      displayAppName,
      findProcessMode,
      iconMap,
      appNameCache,
      processIconQueue,
      processAppNameQueue
    ]
  )

  useEffect(() => {
    return (): void => {
      if (iconTimer.current) clearTimeout(iconTimer.current)
      if (appNameTimer.current) clearTimeout(appNameTimer.current)
      if (domainIconTimer.current) clearTimeout(domainIconTimer.current)
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
    }
  }, [])

  // Effective (hide-direct filtered, total-desc sorted) lists for all 5 dimensions
  const providers = useMemo<TrafficProviderStat[]>(() => {
    const raw = data?.providers ?? []
    const list = statsHideDirect
      ? raw
          .filter((p) => !p.direct)
          .map((p) => ({
            ...stripDirect(p),
            nodes: p.nodes.map(stripDirect).filter(keepActiveChild)
          }))
          .filter((p) => p.down + p.up > 0 || p.conns > 0 || liveProviderMap.has(p.name))
      : raw
    return [...list].sort(byTotalDesc)
  }, [data?.providers, statsHideDirect, liveProviderMap])

  const nodes = useMemo<TrafficNodeStat[]>(() => {
    const raw = data?.nodes ?? []
    const list = statsHideDirect
      ? raw
          .filter((n) => !n.direct)
          .map((n) => ({
            ...stripDirect(n),
            domains: n.domains.map(stripDirect).filter(keepActiveChild)
          }))
          .filter((n) => n.down + n.up > 0 || n.conns > 0 || liveNodeMap.has(n.name))
      : raw
    return [...list].sort(byTotalDesc)
  }, [data?.nodes, statsHideDirect, liveNodeMap])

  const groups = useMemo<TrafficGroupStat[]>(() => {
    const raw = data?.groups ?? []
    const list = statsHideDirect
      ? raw
          .map((g) => ({
            ...stripDirect(g),
            domains: g.domains.map(stripDirect).filter(keepActiveChild)
          }))
          .filter((g) => g.down + g.up > 0 || g.conns > 0 || liveGroupMap.has(g.name))
      : raw
    return [...list].sort(byTotalDesc)
  }, [data?.groups, statsHideDirect, liveGroupMap])

  const domains = useMemo<TrafficDomainStat[]>(() => {
    const raw = data?.domains ?? []
    const list = statsHideDirect
      ? raw
          .map((d) => ({
            ...stripDirect(d),
            children: d.children ? d.children.map(stripDirect).filter(keepActiveChild) : undefined
          }))
          .filter((d) => d.down + d.up > 0 || d.conns > 0 || liveDomainMap.has(d.name))
      : raw
    return [...list].sort(byTotalDesc)
  }, [data?.domains, statsHideDirect, liveDomainMap])

  const apps = useMemo<TrafficAppStat[]>(() => {
    const raw = data?.apps ?? []
    const list = statsHideDirect
      ? raw
          .map((a) => ({
            ...stripDirect(a),
            domains: a.domains.map(stripDirect).filter(keepActiveChild)
          }))
          .filter((a) => a.down + a.up > 0 || a.conns > 0 || liveAppMap.has(a.key))
      : raw
    return [...list].sort(byTotalDesc)
  }, [data?.apps, statsHideDirect, liveAppMap])

  // Detail view list with search filtering
  const detailRows = useMemo<DetailRow[]>(() => {
    if (!detailDim) return []
    const base: DetailRow[] =
      detailDim === 'provider'
        ? providers
        : detailDim === 'node'
          ? nodes
          : detailDim === 'group'
            ? groups
            : detailDim === 'domain'
              ? domains
              : apps
    if (filter === '') return base
    return base.filter((r) => {
      if (includesIgnoreCase(r.name, filter)) return true
      if (detailDim === 'provider') {
        const p = r as TrafficProviderStat
        return p.nodes.some((n) => includesIgnoreCase(n.name, filter))
      }
      if (detailDim === 'node') {
        const n = r as TrafficNodeStat
        return (
          includesIgnoreCase(n.provider, filter) ||
          n.domains.some((d) => includesIgnoreCase(d.name, filter))
        )
      }
      if (detailDim === 'group') {
        const g = r as TrafficGroupStat
        const actualNode = resolveGroupActualNode(
          g.name,
          allGroupMap,
          g.routes,
          liveGroupMap.get(g.name)
        )
        return (
          includesIgnoreCase(proxyGroupMap.get(g.name)?.now ?? '', filter) ||
          includesIgnoreCase(actualNode, filter) ||
          g.domains.some((d) => includesIgnoreCase(d.name, filter))
        )
      }
      if (detailDim === 'domain') {
        const d = r as TrafficDomainStat
        return Boolean(d.children?.some((c) => includesIgnoreCase(c.name, filter)))
      }
      const a = r as TrafficAppStat
      return (
        includesIgnoreCase(a.path, filter) ||
        includesIgnoreCase(appNameCache[a.path] ?? '', filter) ||
        a.domains.some((d) => includesIgnoreCase(d.name, filter))
      )
    })
  }, [
    detailDim,
    providers,
    nodes,
    groups,
    domains,
    apps,
    filter,
    proxyGroupMap,
    allGroupMap,
    liveGroupMap,
    appNameCache
  ])

  const detailMaxTotal = useMemo(
    () => detailRows.reduce((m, r) => Math.max(m, r.down + r.up), 0),
    [detailRows]
  )
  const detailViewTotal = useMemo(
    () => detailRows.reduce((s, r) => s + r.down + r.up, 0),
    [detailRows]
  )
  const detailTotals = useMemo(
    () =>
      detailRows.reduce(
        (acc, r) => ({ down: acc.down + r.down, up: acc.up + r.up }),
        { down: 0, up: 0 }
      ),
    [detailRows]
  )

  // Request icons for visible domains/apps in both overview and detail views
  useEffect(() => {
    if (detailDim === null) {
      domains.slice(0, OVERVIEW_TOP_N).forEach((d) => {
        if (!d.isIp) requestDomainIcon(d.name)
      })
    } else if (detailDim === 'domain') {
      detailRows.slice(0, 50).forEach((r) => {
        const d = r as TrafficDomainStat
        if (!d.isIp) requestDomainIcon(d.name)
      })
    }
  }, [detailDim, domains, detailRows, requestDomainIcon])

  useEffect(() => {
    if (findProcessMode === 'off') return
    if (detailDim === null) {
      apps.slice(0, OVERVIEW_TOP_N).forEach((a) => requestAppAssets(a.path))
    } else if (detailDim === 'app') {
      detailRows.slice(0, 50).forEach((r) => requestAppAssets((r as TrafficAppStat).path))
    }
  }, [detailDim, apps, detailRows, findProcessMode, requestAppAssets])

  const directTotals = useMemo(() => {
    let down = 0
    let up = 0
    let conns = 0
    for (const d of data?.domains ?? []) {
      for (const rt of d.routes ?? []) {
        if (rt.direct) {
          down += rt.down
          up += rt.up
          conns += rt.conns
        }
      }
    }
    return { down, up, conns }
  }, [data])

  const showTotals = statsHideDirect
    ? {
        down: Math.max(0, (data?.totalDown ?? 0) - directTotals.down),
        up: Math.max(0, (data?.totalUp ?? 0) - directTotals.up),
        conns: Math.max(0, (data?.totalConns ?? 0) - directTotals.conns)
      }
    : {
        down: data?.totalDown ?? 0,
        up: data?.totalUp ?? 0,
        conns: data?.totalConns ?? 0
      }

  const toggleRow = useCallback((key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const openDetail = useCallback(
    (dim: TrafficStatsDimension, targetKey?: string) => {
      setFilter('')
      setShowAllChildren(new Set())
      if (targetKey !== undefined) {
        const list =
          dim === 'provider'
            ? providers
            : dim === 'node'
              ? nodes
              : dim === 'group'
                ? groups
                : dim === 'domain'
                  ? domains
                  : apps
        const idx = list.findIndex((r) =>
          dim === 'app' ? (r as TrafficAppStat).key === targetKey : r.name === targetKey
        )
        setDetailInitialIndex(idx >= 0 ? idx : 0)
        setExpanded(new Set([targetKey]))
      } else {
        setDetailInitialIndex(0)
        setExpanded(new Set())
      }
      setDetailDim(dim)
    },
    [providers, nodes, groups, domains, apps]
  )

  const handleBackToOverview = useCallback(() => {
    setDetailDim(null)
    setFilter('')
    setExpanded(new Set())
    setShowAllChildren(new Set())
    setDetailInitialIndex(0)
  }, [])

  const handleReset = useCallback(async () => {
    if (!resetArmed) {
      setResetArmed(true)
      resetTimerRef.current = setTimeout(() => setResetArmed(false), 3000)
      return
    }
    setResetArmed(false)
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
    try {
      await resetTrafficStats()
      setData(undefined)
      setExpanded(new Set())
      setShowAllChildren(new Set())
      notify('统计数据已清空', { variant: 'success' })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }, [resetArmed])

  const handleExport = useCallback(() => {
    if (!detailDim) return
    const header = 'name,download_bytes,upload_bytes,total_bytes,connections\n'
    const body = detailRows
      .map((r) => {
        const name = (detailDim === 'app' ? (r as TrafficAppStat).name : r.name).replace(/"/g, '""')
        return `"${name}",${r.down},${r.up},${r.down + r.up},${r.conns}`
      })
      .join('\n')
    const blob = new Blob(['\ufeff' + header + body], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `traffic-stats-${detailDim}-${statsRange}.csv`
    a.click()
    URL.revokeObjectURL(a.href)
    notify('已导出 CSV', { variant: 'success' })
  }, [detailDim, detailRows, statsRange])

  const compiledFlagRules = useMemo(
    () => compileRegionFlagRules(data?.flagRules),
    [data?.flagRules]
  )

  // Overview Top 5 items for each dimension
  const providerOverviewItems = useMemo<OverviewRowItem[]>(() => {
    const totalSum = providers.reduce((s, r) => s + r.down + r.up, 0)
    const maxVal = providers.reduce((m, r) => Math.max(m, r.down + r.up), 0)
    return providers.slice(0, OVERVIEW_TOP_N).map((p) => {
      const total = p.down + p.up
      const live = liveProviderMap.get(p.name) ?? []
      const vt = formatVehicleType(p.vehicleType, p.direct)
      const displayNodeCount = statsHideDirect ? p.nodes.length : Math.max(p.nodeCount, p.nodes.length)
      return {
        key: p.name,
        name: p.name,
        icon: <MdCloudQueue className="text-base" />,
        sub: [vt, `${displayNodeCount} 节点`, `${p.conns} 连接`, live.length ? `${live.length} 活跃` : '']
          .filter(Boolean)
          .join(' · '),
        down: p.down,
        up: p.up,
        share: totalSum > 0 ? (total / totalSum) * 100 : 0,
        barScale: maxVal > 0 ? (total / maxVal) * 100 : 0,
        liveCount: live.length,
        expandable: p.nodes.length > 0,
        totalChildCount: displayNodeCount,
        children: p.nodes.slice(0, OVERVIEW_TOP_N).map((n) => {
          const nLive = liveNodeMap.get(n.name) ?? []
          const nShare = total > 0 ? ((n.down + n.up) / total) * 100 : 0
          return {
            key: n.name,
            name: n.name,
            sub: `${nShare.toFixed(1)}%`,
            down: n.down,
            up: n.up,
            liveCount: nLive.length,
            onOpen: nLive.length
              ? () => openLiveConns(nLive, { title: n.name, nodeKey: n.name })
              : undefined
          }
        })
      }
    })
  }, [providers, liveProviderMap, liveNodeMap, statsHideDirect, openLiveConns])

  const nodeOverviewItems = useMemo<OverviewRowItem[]>(() => {
    const totalSum = nodes.reduce((s, r) => s + r.down + r.up, 0)
    const maxVal = nodes.reduce((m, r) => Math.max(m, r.down + r.up), 0)
    return nodes.slice(0, OVERVIEW_TOP_N).map((n) => {
      const total = n.down + n.up
      const live = liveNodeMap.get(n.name) ?? []
      const liveByHost = new Map<string, ControllerConnectionDetail[]>()
      for (const conn of live) {
        const k = connDomainKey(conn.metadata).key
        const arr = liveByHost.get(k) ?? []
        arr.push(conn)
        liveByHost.set(k, arr)
      }
      const emoji = resolveNodeFlag(n.name, compiledFlagRules) ?? leadingEmoji(n.name)
      const displayDomainCount = statsHideDirect
        ? n.domains.length
        : Math.max(n.domainCount, n.domains.length)
      return {
        key: n.name,
        name: n.name,
        tag: n.provider && n.provider !== n.name ? n.provider : undefined,
        icon: emoji ? (
          <span className="flag-emoji text-base leading-none">{emoji}</span>
        ) : (
          <MdRouter className="text-base" />
        ),
        sub: [`${displayDomainCount} 域名`, live.length ? `${live.length} 活跃` : '']
          .filter(Boolean)
          .join(' · '),
        down: n.down,
        up: n.up,
        share: totalSum > 0 ? (total / totalSum) * 100 : 0,
        barScale: maxVal > 0 ? (total / maxVal) * 100 : 0,
        liveCount: live.length,
        expandable: n.domains.length > 0,
        totalChildCount: displayDomainCount,
        children: n.domains.slice(0, OVERVIEW_TOP_N).map((d) => {
          const dLive = liveByHost.get(d.name) ?? []
          const dShare = total > 0 ? ((d.down + d.up) / total) * 100 : 0
          return {
            key: d.name,
            name: d.name,
            sub: `${dShare.toFixed(1)}%`,
            down: d.down,
            up: d.up,
            liveCount: dLive.length,
            onOpen: dLive.length
              ? () => openLiveConns(dLive, { title: d.name, nodeKey: n.name, host: d.name })
              : undefined
          }
        })
      }
    })
  }, [nodes, liveNodeMap, statsHideDirect, compiledFlagRules, openLiveConns])

  const groupOverviewItems = useMemo<OverviewRowItem[]>(() => {
    const totalSum = groups.reduce((s, r) => s + r.down + r.up, 0)
    const maxVal = groups.reduce((m, r) => Math.max(m, r.down + r.up), 0)
    return groups.slice(0, OVERVIEW_TOP_N).map((g) => {
      const total = g.down + g.up
      const groupMeta = proxyGroupMap.get(g.name)
      const groupIconUrl = resolveGroupIconUrl(groupMeta?.icon)
      const emoji = groupIconUrl
        ? null
        : (leadingEmoji(g.name) ?? resolveNodeFlag(g.name, compiledFlagRules))
      const live = liveGroupMap.get(g.name) ?? []
      const liveByHost = new Map<string, ControllerConnectionDetail[]>()
      for (const conn of live) {
        const k = connDomainKey(conn.metadata).key
        const arr = liveByHost.get(k) ?? []
        arr.push(conn)
        liveByHost.set(k, arr)
      }
      const displayDomainCount = statsHideDirect
        ? g.domains.length
        : Math.max(g.domainCount, g.domains.length)
      const actualNode = resolveGroupActualNode(g.name, allGroupMap, g.routes, live)
      return {
        key: g.name,
        name: g.name,
        tag: actualNode || undefined,
        iconUrl: groupIconUrl || undefined,
        icon: groupIconUrl ? undefined : emoji ? (
          <span className="flag-emoji text-base leading-none">{emoji}</span>
        ) : (
          <MdAltRoute className="text-base" />
        ),
        sub: [`${displayDomainCount} 域名`, live.length ? `${live.length} 活跃` : '']
          .filter(Boolean)
          .join(' · '),
        down: g.down,
        up: g.up,
        share: totalSum > 0 ? (total / totalSum) * 100 : 0,
        barScale: maxVal > 0 ? (total / maxVal) * 100 : 0,
        liveCount: live.length,
        expandable: g.domains.length > 0,
        totalChildCount: displayDomainCount,
        children: g.domains.slice(0, OVERVIEW_TOP_N).map((d) => {
          const dLive = liveByHost.get(d.name) ?? []
          const dShare = total > 0 ? ((d.down + d.up) / total) * 100 : 0
          return {
            key: d.name,
            name: d.name,
            sub: `${dShare.toFixed(1)}%`,
            down: d.down,
            up: d.up,
            liveCount: dLive.length,
            onOpen: dLive.length
              ? () =>
                  openLiveConns(dLive, {
                    title: d.name,
                    groupKey: g.name,
                    host: d.name,
                    iconUrl: groupIconUrl || undefined
                  })
              : undefined
          }
        })
      }
    })
  }, [
    groups,
    proxyGroupMap,
    allGroupMap,
    liveGroupMap,
    statsHideDirect,
    compiledFlagRules,
    openLiveConns
  ])

  const domainOverviewItems = useMemo<OverviewRowItem[]>(() => {
    const totalSum = domains.reduce((s, r) => s + r.down + r.up, 0)
    const maxVal = domains.reduce((m, r) => Math.max(m, r.down + r.up), 0)
    return domains.slice(0, OVERVIEW_TOP_N).map((d) => {
      const total = d.down + d.up
      const live = liveDomainMap.get(d.name) ?? []
      const domIconUrl = d.isIp ? '' : domainIconMap[iconKey(d.name)] || ''
      const children = d.isIp ? [] : (d.children ?? [])
      return {
        key: d.name,
        name: d.name,
        iconUrl: domIconUrl || undefined,
        icon: d.isIp ? <MdLan className="text-base" /> : undefined,
        sub: [
          d.isIp ? `${d.conns} 连接` : `${children.length} 主机 · ${d.conns} 连接`,
          live.length ? `${live.length} 活跃` : ''
        ]
          .filter(Boolean)
          .join(' · '),
        down: d.down,
        up: d.up,
        share: totalSum > 0 ? (total / totalSum) * 100 : 0,
        barScale: maxVal > 0 ? (total / maxVal) * 100 : 0,
        liveCount: live.length,
        expandable: children.length > 0,
        onRowPress:
          d.isIp && live.length > 0
            ? () => openLiveConns(live, { title: d.name, host: d.name })
            : undefined,
        totalChildCount: children.length,
        children: children.slice(0, OVERVIEW_TOP_N).map((c) => {
          const cLive = liveHostMap.get(c.name) ?? []
          const cShare = total > 0 ? ((c.down + c.up) / total) * 100 : 0
          return {
            key: c.name,
            name: c.name,
            sub: `${cShare.toFixed(1)}%`,
            down: c.down,
            up: c.up,
            liveCount: cLive.length,
            onOpen: cLive.length
              ? () =>
                  openLiveConns(cLive, {
                    title: c.name,
                    host: c.name,
                    iconUrl: domIconUrl || undefined
                  })
              : undefined
          }
        })
      }
    })
  }, [domains, liveDomainMap, liveHostMap, domainIconMap, iconKey, openLiveConns])

  const appOverviewItems = useMemo<OverviewRowItem[]>(() => {
    const totalSum = apps.reduce((s, r) => s + r.down + r.up, 0)
    const maxVal = apps.reduce((m, r) => Math.max(m, r.down + r.up), 0)
    return apps.slice(0, OVERVIEW_TOP_N).map((a) => {
      const total = a.down + a.up
      const appIconUrl = iconMap[a.path] || ''
      const displayName = displayAppName ? appNameCache[a.path] || a.name : a.name
      const live = liveAppMap.get(a.key) ?? []
      const liveByHost = new Map<string, ControllerConnectionDetail[]>()
      for (const conn of live) {
        const k = connDomainKey(conn.metadata).key
        const arr = liveByHost.get(k) ?? []
        arr.push(conn)
        liveByHost.set(k, arr)
      }
      return {
        key: a.key,
        name: displayName,
        iconUrl: appIconUrl || undefined,
        letter: a.name,
        sub: [`${a.domains.length} 域名`, `${a.conns} 连接`, live.length ? `${live.length} 活跃` : '']
          .filter(Boolean)
          .join(' · '),
        down: a.down,
        up: a.up,
        share: totalSum > 0 ? (total / totalSum) * 100 : 0,
        barScale: maxVal > 0 ? (total / maxVal) * 100 : 0,
        liveCount: live.length,
        expandable: a.domains.length > 0,
        totalChildCount: a.domains.length,
        children: a.domains.slice(0, OVERVIEW_TOP_N).map((d) => {
          const dLive = liveByHost.get(d.name) ?? []
          const dShare = total > 0 ? ((d.down + d.up) / total) * 100 : 0
          return {
            key: d.name,
            name: d.name,
            sub: `${dShare.toFixed(1)}%`,
            down: d.down,
            up: d.up,
            liveCount: dLive.length,
            onOpen: dLive.length
              ? () =>
                  openLiveConns(dLive, {
                    title: d.name,
                    appKey: a.key,
                    host: d.name,
                    iconUrl: appIconUrl || undefined
                  })
              : undefined
          }
        })
      }
    })
  }, [apps, iconMap, appNameCache, displayAppName, liveAppMap, openLiveConns])

  const renderDetailRow = useCallback(
    (index: number, row: DetailRow) => {
      const total = row.down + row.up
      const share = detailViewTotal > 0 ? (total / detailViewTotal) * 100 : 0
      const barScale = detailMaxTotal > 0 ? (total / detailMaxTotal) * 100 : 0
      const rowKey = detailDim === 'app' ? (row as TrafficAppStat).key : row.name

      if (detailDim === 'provider') {
        const prov = row as TrafficProviderStat
        const live = liveProviderMap.get(prov.name) ?? []
        const vt = formatVehicleType(prov.vehicleType, prov.direct)
        const displayNodeCount = statsHideDirect
          ? prov.nodes.length
          : Math.max(prov.nodeCount, prov.nodes.length)
        const matchItself = filter !== '' && includesIgnoreCase(prov.name, filter)
        const visibleNodes =
          filter !== '' && !matchItself
            ? prov.nodes.filter((n) => includesIgnoreCase(n.name, filter))
            : prov.nodes
        const isShowingAll = filter !== '' || showAllChildren.has(rowKey)
        const displayedNodes = isShowingAll
          ? visibleNodes
          : visibleNodes.slice(0, DEFAULT_VISIBLE_CHILDREN)

        return (
          <StatItem
            key={rowKey}
            rank={index + 1}
            name={prov.name}
            icon={<MdCloudQueue className="text-lg" />}
            sub={
              <>
                {vt && `${vt} · `}
                {`${displayNodeCount} 个节点 · ${prov.conns} 连接`}
                {!live.length && prov.last ? ` · 最后活跃 ${formatLastActive(prov.last)}` : ''}
                {!!live.length && (
                  <span className="text-success">{` · ${live.length} 活跃`}</span>
                )}
              </>
            }
            down={prov.down}
            up={prov.up}
            share={share}
            barScale={barScale}
            expanded={expanded.has(rowKey)}
            expandable={prov.nodes.length > 0}
            onToggle={() => toggleRow(rowKey)}
          >
            <div className="border-t border-divider mx-3 mb-2 px-2 pt-1">
              {displayedNodes.map((n) => {
                const nLive = liveNodeMap.get(n.name) ?? []
                const nShare = total > 0 ? ((n.down + n.up) / total) * 100 : 0
                return (
                  <StatChildRow
                    key={n.name}
                    name={n.name}
                    sub={`${nShare.toFixed(1)}% · ${n.conns} 连接${nLive.length ? ` · ${nLive.length} 活跃` : ''}`}
                    down={n.down}
                    up={n.up}
                    live={nLive}
                    onOpen={
                      nLive.length
                        ? () => openLiveConns(nLive, { title: n.name, nodeKey: n.name })
                        : undefined
                    }
                  />
                )
              })}
              {visibleNodes.length > displayedNodes.length && (
                <div className="flex justify-center pt-1 pb-0.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    data-color="default"
                    className="h-7 text-xs text-foreground-500"
                    onPress={() =>
                      setShowAllChildren((prev) => {
                        const next = new Set(prev)
                        next.add(rowKey)
                        return next
                      })
                    }
                  >
                    {`展开全部 ${visibleNodes.length} 个节点`}
                  </Button>
                </div>
              )}
            </div>
          </StatItem>
        )
      }

      if (detailDim === 'node') {
        const node = row as TrafficNodeStat
        const emoji = resolveNodeFlag(node.name, compiledFlagRules) ?? leadingEmoji(node.name)
        const live = liveNodeMap.get(node.name) ?? []
        const liveByHost = new Map<string, ControllerConnectionDetail[]>()
        for (const conn of live) {
          const k = connDomainKey(conn.metadata).key
          const arr = liveByHost.get(k) ?? []
          arr.push(conn)
          liveByHost.set(k, arr)
        }
        const childNames = new Set(node.domains.map((d) => d.name))
        const leftoverByHost = new Map<string, ControllerConnectionDetail[]>()
        for (const conn of live) {
          const k = connDomainKey(conn.metadata).key
          if (childNames.has(k)) continue
          const arr = leftoverByHost.get(k) ?? []
          arr.push(conn)
          leftoverByHost.set(k, arr)
        }
        const displayDomainCount =
          (statsHideDirect ? node.domains.length : Math.max(node.domainCount, node.domains.length)) +
          leftoverByHost.size
        const matchItself =
          filter !== '' &&
          (includesIgnoreCase(node.name, filter) || includesIgnoreCase(node.provider, filter))
        const visibleDomains =
          filter !== '' && !matchItself
            ? node.domains.filter((d) => includesIgnoreCase(d.name, filter))
            : node.domains
        const isShowingAll = filter !== '' || showAllChildren.has(rowKey)
        const displayedDomains = isShowingAll
          ? visibleDomains
          : visibleDomains.slice(0, DEFAULT_VISIBLE_CHILDREN)

        return (
          <StatItem
            key={rowKey}
            rank={index + 1}
            name={node.name}
            tag={node.provider && node.provider !== node.name ? node.provider : undefined}
            icon={
              emoji ? (
                <span className="flag-emoji text-lg leading-none">{emoji}</span>
              ) : (
                <MdRouter className="text-lg" />
              )
            }
            sub={
              <>
                {`${displayDomainCount} 个域名 · ${node.conns} 连接`}
                {!live.length && node.last ? ` · 最后活跃 ${formatLastActive(node.last)}` : ''}
                {!!live.length && (
                  <span className="text-success">{` · ${live.length} 活跃`}</span>
                )}
              </>
            }
            down={node.down}
            up={node.up}
            share={share}
            barScale={barScale}
            expanded={expanded.has(rowKey)}
            expandable={node.domains.length > 0 || live.length > 0}
            onToggle={() => toggleRow(rowKey)}
          >
            <div className="border-t border-divider mx-3 mb-2 px-2 pt-1">
              {displayedDomains.map((d) => {
                const clive = liveByHost.get(d.name) ?? []
                const domShare = total > 0 ? ((d.down + d.up) / total) * 100 : 0
                return (
                  <StatChildRow
                    key={d.name}
                    name={d.name}
                    sub={`${domShare.toFixed(1)}% · ${d.conns} 连接${clive.length ? ` · ${clive.length} 活跃` : ''}`}
                    down={d.down}
                    up={d.up}
                    live={clive}
                    routes={d.routes}
                    onOpen={
                      clive.length
                        ? () =>
                            openLiveConns(clive, {
                              title: d.name,
                              nodeKey: node.name,
                              host: d.name
                            })
                        : undefined
                    }
                  />
                )
              })}
              {[...leftoverByHost.entries()].map(([host, conns]) => (
                <StatChildRow
                  key={host}
                  name={host}
                  sub={`${conns.length} 活跃`}
                  down={conns.reduce((s, c) => s + c.download, 0)}
                  up={conns.reduce((s, c) => s + c.upload, 0)}
                  live={conns}
                  onOpen={() =>
                    openLiveConns(conns, { title: host, nodeKey: node.name, host })
                  }
                />
              ))}
              {visibleDomains.length > displayedDomains.length && (
                <div className="flex justify-center pt-1 pb-0.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    data-color="default"
                    className="h-7 text-xs text-foreground-500"
                    onPress={() =>
                      setShowAllChildren((prev) => {
                        const next = new Set(prev)
                        next.add(rowKey)
                        return next
                      })
                    }
                  >
                    {`展开全部 ${visibleDomains.length} 个域名`}
                  </Button>
                </div>
              )}
              {!statsHideDirect && !filter && node.domainCount > node.domains.length && (
                <div className="text-[11px] text-foreground-400 text-center py-1">
                  {`仅展示流量前 ${node.domains.length} 个域名（共 ${node.domainCount} 个）`}
                </div>
              )}
            </div>
          </StatItem>
        )
      }

      if (detailDim === 'group') {
        const grp = row as TrafficGroupStat
        const groupMeta = proxyGroupMap.get(grp.name)
        const groupIconUrl = resolveGroupIconUrl(groupMeta?.icon)
        const emoji = groupIconUrl
          ? null
          : (leadingEmoji(grp.name) ?? resolveNodeFlag(grp.name, compiledFlagRules))
        const groupIcon = groupIconUrl ? undefined : emoji ? (
          <span className="flag-emoji text-lg leading-none">{emoji}</span>
        ) : (
          <MdAltRoute className="text-lg" />
        )
        const live = liveGroupMap.get(grp.name) ?? []
        const liveByHost = new Map<string, ControllerConnectionDetail[]>()
        for (const conn of live) {
          const k = connDomainKey(conn.metadata).key
          const arr = liveByHost.get(k) ?? []
          arr.push(conn)
          liveByHost.set(k, arr)
        }
        const childNames = new Set(grp.domains.map((d) => d.name))
        const leftoverByHost = new Map<string, ControllerConnectionDetail[]>()
        for (const conn of live) {
          const k = connDomainKey(conn.metadata).key
          if (childNames.has(k)) continue
          const arr = leftoverByHost.get(k) ?? []
          arr.push(conn)
          leftoverByHost.set(k, arr)
        }
        const displayDomainCount =
          (statsHideDirect ? grp.domains.length : Math.max(grp.domainCount, grp.domains.length)) +
          leftoverByHost.size
        const actualNode = resolveGroupActualNode(grp.name, allGroupMap, grp.routes, live)
        const matchGroupItself =
          filter !== '' &&
          (includesIgnoreCase(grp.name, filter) ||
            includesIgnoreCase(groupMeta?.now ?? '', filter) ||
            includesIgnoreCase(actualNode, filter))
        const visibleDomains =
          filter !== '' && !matchGroupItself
            ? grp.domains.filter((d) => includesIgnoreCase(d.name, filter))
            : grp.domains
        const isShowingAll = filter !== '' || showAllChildren.has(rowKey)
        const displayedDomains = isShowingAll
          ? visibleDomains
          : visibleDomains.slice(0, DEFAULT_VISIBLE_CHILDREN)

        return (
          <StatItem
            key={rowKey}
            rank={index + 1}
            name={grp.name}
            tag={actualNode || undefined}
            sub={
              <>
                {`${displayDomainCount} 个域名 · ${grp.conns} 连接`}
                {!live.length && grp.last ? ` · 最后活跃 ${formatLastActive(grp.last)}` : ''}
                {!!live.length && (
                  <span className="text-success">{` · ${live.length} 活跃`}</span>
                )}
              </>
            }
            down={grp.down}
            up={grp.up}
            iconUrl={groupIconUrl}
            icon={groupIcon}
            share={share}
            barScale={barScale}
            expanded={expanded.has(rowKey)}
            expandable={grp.domains.length > 0 || live.length > 0}
            onToggle={() => toggleRow(rowKey)}
          >
            <div className="border-t border-divider mx-3 mb-2 px-2 pt-1">
              {displayedDomains.map((d) => {
                const clive = liveByHost.get(d.name) ?? []
                const domShare = total > 0 ? ((d.down + d.up) / total) * 100 : 0
                return (
                  <StatChildRow
                    key={d.name}
                    name={d.name}
                    sub={`${domShare.toFixed(1)}% · ${d.conns} 连接${clive.length ? ` · ${clive.length} 活跃` : ''}`}
                    down={d.down}
                    up={d.up}
                    live={clive}
                    routes={d.routes}
                    onOpen={
                      clive.length
                        ? () =>
                            openLiveConns(clive, {
                              title: d.name,
                              host: d.name,
                              groupKey: grp.name,
                              iconUrl: groupIconUrl || undefined
                            })
                        : undefined
                    }
                  />
                )
              })}
              {[...leftoverByHost.entries()].map(([host, conns]) => (
                <StatChildRow
                  key={host}
                  name={host}
                  sub={`${conns.length} 活跃`}
                  down={conns.reduce((s, c) => s + c.download, 0)}
                  up={conns.reduce((s, c) => s + c.upload, 0)}
                  live={conns}
                  onOpen={() =>
                    openLiveConns(conns, {
                      title: host,
                      host,
                      groupKey: grp.name,
                      iconUrl: groupIconUrl || undefined
                    })
                  }
                />
              ))}
              {visibleDomains.length > displayedDomains.length && (
                <div className="flex justify-center pt-1 pb-0.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    data-color="default"
                    className="h-7 text-xs text-foreground-500"
                    onPress={() =>
                      setShowAllChildren((prev) => {
                        const next = new Set(prev)
                        next.add(rowKey)
                        return next
                      })
                    }
                  >
                    {`展开全部 ${visibleDomains.length} 个域名`}
                  </Button>
                </div>
              )}
              {!statsHideDirect && !filter && grp.domainCount > grp.domains.length && (
                <div className="text-[11px] text-foreground-400 text-center py-1">
                  {`仅展示流量前 ${grp.domains.length} 个域名（共 ${grp.domainCount} 个）`}
                </div>
              )}
            </div>
          </StatItem>
        )
      }

      if (detailDim === 'app') {
        const app = row as TrafficAppStat
        const appIconUrl = iconMap[app.path] || ''
        const displayName = displayAppName ? appNameCache[app.path] || app.name : app.name
        const live = liveAppMap.get(app.key) ?? []
        const liveByHost = new Map<string, ControllerConnectionDetail[]>()
        for (const conn of live) {
          const k = connDomainKey(conn.metadata).key
          const arr = liveByHost.get(k) ?? []
          arr.push(conn)
          liveByHost.set(k, arr)
        }
        const childNames = new Set(app.domains.map((d) => d.name))
        const leftoverByHost = new Map<string, ControllerConnectionDetail[]>()
        for (const conn of live) {
          const k = connDomainKey(conn.metadata).key
          if (childNames.has(k)) continue
          const arr = leftoverByHost.get(k) ?? []
          arr.push(conn)
          leftoverByHost.set(k, arr)
        }
        return (
          <StatItem
            key={rowKey}
            rank={index + 1}
            name={displayName}
            sub={
              <>
                {`${app.domains.length} 个域名 · ${app.conns} 连接`}
                {!live.length && app.last ? ` · 最后活跃 ${formatLastActive(app.last)}` : ''}
                {!!live.length && (
                  <span className="text-success">{` · ${live.length} 活跃`}</span>
                )}
              </>
            }
            down={app.down}
            up={app.up}
            iconUrl={appIconUrl}
            letter={app.name}
            share={share}
            barScale={barScale}
            expanded={expanded.has(rowKey)}
            expandable={app.domains.length > 0 || live.length > 0}
            onToggle={() => toggleRow(rowKey)}
          >
            <div className="border-t border-divider mx-3 mb-2 px-2 pt-1">
              {app.domains.map((d) => {
                const clive = liveByHost.get(d.name) ?? []
                return (
                  <StatChildRow
                    key={d.name}
                    name={d.name}
                    sub={`${d.conns} 连接${clive.length ? ` · ${clive.length} 活跃` : ''}`}
                    down={d.down}
                    up={d.up}
                    live={clive}
                    routes={d.routes}
                    onOpen={
                      clive.length
                        ? () =>
                            openLiveConns(clive, {
                              title: d.name,
                              host: d.name,
                              appKey: app.key,
                              iconUrl: appIconUrl || undefined
                            })
                        : undefined
                    }
                  />
                )
              })}
              {[...leftoverByHost.entries()].map(([host, conns]) => (
                <StatChildRow
                  key={host}
                  name={host}
                  sub={`${conns.length} 活跃`}
                  down={conns.reduce((s, c) => s + c.download, 0)}
                  up={conns.reduce((s, c) => s + c.upload, 0)}
                  live={conns}
                  onOpen={() =>
                    openLiveConns(conns, {
                      title: host,
                      host,
                      appKey: app.key,
                      iconUrl: appIconUrl || undefined
                    })
                  }
                />
              ))}
            </div>
          </StatItem>
        )
      }

      // detailDim === 'domain'
      const dom = row as TrafficDomainStat
      const live = liveDomainMap.get(dom.name) ?? []
      const children = dom.isIp ? [] : (dom.children ?? [])
      const childNames = new Set(children.map((c) => c.name))
      const leftoverByHost = new Map<string, ControllerConnectionDetail[]>()
      if (!dom.isIp) {
        for (const conn of live) {
          const k = connDomainKey(conn.metadata).key
          if (childNames.has(k)) continue
          const arr = leftoverByHost.get(k) ?? []
          arr.push(conn)
          leftoverByHost.set(k, arr)
        }
      }
      const domIconUrl = dom.isIp ? '' : domainIconMap[iconKey(dom.name)] || ''
      const isExpandable = !dom.isIp && (children.length > 0 || live.length > 0)

      return (
        <StatItem
          key={rowKey}
          rank={index + 1}
          name={dom.name}
          sub={
            <>
              {dom.isIp ? `${dom.conns} 连接` : `${children.length} 个主机名 · ${dom.conns} 连接`}
              {!live.length && dom.last ? ` · 最后活跃 ${formatLastActive(dom.last)}` : ''}
              {!!live.length && <span className="text-success">{` · ${live.length} 活跃`}</span>}
            </>
          }
          down={dom.down}
          up={dom.up}
          isIp={dom.isIp}
          iconUrl={domIconUrl}
          icon={dom.isIp ? <MdLan className="text-lg" /> : undefined}
          share={share}
          barScale={barScale}
          expanded={expanded.has(rowKey)}
          expandable={isExpandable}
          onToggle={() => toggleRow(rowKey)}
          onPress={
            dom.isIp && live.length > 0
              ? () => openLiveConns(live, { title: dom.name, host: dom.name })
              : undefined
          }
        >
          {isExpandable && (
            <div className="border-t border-divider mx-3 mb-2 px-2 pt-1">
              {children.map((c) => {
                const clive = liveHostMap.get(c.name) ?? []
                return (
                  <StatChildRow
                    key={c.name}
                    name={c.name}
                    sub={`${c.conns} 连接${clive.length ? ` · ${clive.length} 活跃` : ''}`}
                    down={c.down}
                    up={c.up}
                    live={clive}
                    routes={c.routes}
                    onOpen={
                      clive.length
                        ? () =>
                            openLiveConns(clive, {
                              title: c.name,
                              host: c.name,
                              iconUrl: domIconUrl || undefined
                            })
                        : undefined
                    }
                  />
                )
              })}
              {[...leftoverByHost.entries()].map(([host, conns]) => (
                <StatChildRow
                  key={host}
                  name={host}
                  sub={`${conns.length} 活跃`}
                  down={conns.reduce((s, c) => s + c.download, 0)}
                  up={conns.reduce((s, c) => s + c.upload, 0)}
                  live={conns}
                  onOpen={() =>
                    openLiveConns(conns, {
                      title: host,
                      host,
                      iconUrl: domIconUrl || undefined
                    })
                  }
                />
              ))}
            </div>
          )}
        </StatItem>
      )
    },
    [
      detailDim,
      detailViewTotal,
      detailMaxTotal,
      iconMap,
      appNameCache,
      domainIconMap,
      iconKey,
      displayAppName,
      expanded,
      showAllChildren,
      filter,
      statsHideDirect,
      toggleRow,
      liveProviderMap,
      liveNodeMap,
      liveGroupMap,
      liveAppMap,
      liveDomainMap,
      liveHostMap,
      proxyGroupMap,
      allGroupMap,
      compiledFlagRules,
      openLiveConns
    ]
  )

  const headerControls = (
    <>
      <Select
        className="w-28 app-nodrag"
        data-size="sm"
        variant="secondary"
        value={statsRange}
        aria-label="统计范围"
        onChange={(v) => {
          if (Array.isArray(v) || v == null) return
          void patchAppConfig({ statsRange: v as TrafficStatsRange })
        }}
      >
        <Select.Trigger>
          <Select.Value />
          <Select.Indicator />
        </Select.Trigger>
        <Select.Popover placement="bottom" shouldFlip containerPadding={56}>
          <ListBox>
            <ListBox.Item key="run" id="run" textValue="本次运行">
              本次运行
              <ListBox.ItemIndicator />
            </ListBox.Item>
            <ListBox.Item key="day" id="day" textValue="今日">
              今日
              <ListBox.ItemIndicator />
            </ListBox.Item>
            <ListBox.Item key="week" id="week" textValue="近 7 天">
              近 7 天
              <ListBox.ItemIndicator />
            </ListBox.Item>
            <ListBox.Item key="month" id="month" textValue="近 30 天">
              近 30 天
              <ListBox.ItemIndicator />
            </ListBox.Item>
            <ListBox.Item key="all" id="all" textValue="累计">
              累计
              <ListBox.ItemIndicator />
            </ListBox.Item>
          </ListBox>
        </Select.Popover>
      </Select>
      <Button
        size="sm"
        variant={statsHideDirect ? 'secondary' : 'primary'}
        className="app-nodrag"
        aria-label="显示直连流量"
        onPress={() => void patchAppConfig({ statsHideDirect: !statsHideDirect })}
      >
        显示直连
      </Button>
      <Button
        size="sm"
        isIconOnly
        className="app-nodrag"
        variant="ghost"
        data-color="default"
        aria-label={paused ? '继续刷新' : '暂停刷新'}
        onPress={() => setPaused((p) => !p)}
      >
        {paused ? <IoPlay className="text-lg" /> : <IoPause className="text-lg" />}
      </Button>
      {detailDim && (
        <Button
          size="sm"
          isIconOnly
          className="app-nodrag"
          variant="ghost"
          data-color="default"
          aria-label="导出 CSV"
          onPress={handleExport}
        >
          <MdFileDownload className="text-lg" />
        </Button>
      )}
      <Button
        size="sm"
        className="app-nodrag"
        isIconOnly={!resetArmed}
        variant={resetArmed ? 'danger-soft' : 'ghost'}
        data-color="default"
        aria-label="清空统计"
        onPress={handleReset}
      >
        {resetArmed ? '确认清空?' : <CgTrash className="text-lg" />}
      </Button>
    </>
  )

  return (
    <>
      <BasePage
        title={
          detailDim ? (
            <div className="flex items-center gap-1.5 min-w-0">
              <Button
                size="sm"
                isIconOnly
                variant="ghost"
                data-color="default"
                className="app-nodrag h-7 w-7 min-w-7"
                aria-label="返回总览"
                onPress={handleBackToOverview}
              >
                <IoArrowBack className="text-lg" />
              </Button>
              <span className="truncate">{DIMENSION_LABELS[detailDim]}</span>
            </div>
          ) : (
            '流量统计'
          )
        }
        header={headerControls}
        contentClassName={detailDim ? 'overflow-hidden' : ''}
      >
        {detailDim === null ? (
          <div className="p-2 pb-4 space-y-3">
            <DndContext
              sensors={sensors}
              collisionDetection={detectCardCollision}
              onDragEnd={handleSummaryDragEnd}
            >
              <SortableContext items={summaryOrder} strategy={rectSortingStrategy}>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                  {summaryOrder.map((key) => {
                    switch (key) {
                      case 'total':
                        return (
                          <SortableSummaryCard key={key} id={key}>
                            <div className="text-xs text-foreground-500">总流量</div>
                            <div className="text-lg font-bold tabular-nums">
                              {calcTraffic(showTotals.down + showTotals.up)}
                            </div>
                          </SortableSummaryCard>
                        )
                      case 'down':
                        return (
                          <SortableSummaryCard key={key} id={key}>
                            <div className="text-xs text-foreground-500">累计下载</div>
                            <div className="text-lg font-bold text-primary tabular-nums">
                              ↓ {calcTraffic(showTotals.down)}
                            </div>
                          </SortableSummaryCard>
                        )
                      case 'up':
                        return (
                          <SortableSummaryCard key={key} id={key}>
                            <div className="text-xs text-foreground-500">累计上传</div>
                            <div className="text-lg font-bold text-success tabular-nums">
                              ↑ {calcTraffic(showTotals.up)}
                            </div>
                          </SortableSummaryCard>
                        )
                      case 'conns':
                        return (
                          <SortableSummaryCard key={key} id={key}>
                            <div className="text-xs text-foreground-500">累计连接</div>
                            <div className="flex items-baseline gap-2">
                              <span className="text-lg font-bold tabular-nums">
                                {showTotals.conns.toLocaleString()}
                              </span>
                              {effectiveUserLiveConns.length > 0 && (
                                <span className="text-xs text-success tabular-nums">
                                  {effectiveUserLiveConns.length} 活跃
                                </span>
                              )}
                            </div>
                          </SortableSummaryCard>
                        )
                    }
                  })}
                </div>
              </SortableContext>
            </DndContext>

            {paused && (
              <div className="px-1">
                <Chip size="sm" data-color="warning" variant="soft">
                  <Chip.Label>已暂停刷新</Chip.Label>
                </Chip>
              </div>
            )}

            <div style={{ overflowX: 'clip' }}>
              <DndContext
                sensors={sensors}
                collisionDetection={detectCardCollision}
                onDragEnd={handleCardDragEnd}
              >
                <SortableContext items={cardOrder} strategy={siderSortingStrategy}>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                    {cardOrder.map((dim) => {
                      const span = cardSpans[dim]
                      const onToggleSpan = () => handleToggleCardSpan(dim)
                      switch (dim) {
                        case 'provider':
                          return (
                            <StatOverviewCard
                              key={dim}
                              id={dim}
                              span={span}
                              onToggleSpan={onToggleSpan}
                              title={DIMENSION_LABELS.provider}
                              icon={<MdCloudQueue className="text-base" />}
                              totalCount={providers.length}
                              items={providerOverviewItems}
                              emptyText={
                                data ? '暂无 Provider 统计数据' : '等待内核连接产生流量…'
                              }
                              onViewAll={() => openDetail('provider')}
                              onViewItemDetail={(key) => openDetail('provider', key)}
                            />
                          )
                        case 'node':
                          return (
                            <StatOverviewCard
                              key={dim}
                              id={dim}
                              span={span}
                              onToggleSpan={onToggleSpan}
                              title={DIMENSION_LABELS.node}
                              icon={<MdRouter className="text-base" />}
                              totalCount={nodes.length}
                              items={nodeOverviewItems}
                              emptyText={data ? '暂无节点统计数据' : '等待内核连接产生流量…'}
                              onViewAll={() => openDetail('node')}
                              onViewItemDetail={(key) => openDetail('node', key)}
                            />
                          )
                        case 'group':
                          return (
                            <StatOverviewCard
                              key={dim}
                              id={dim}
                              span={span}
                              onToggleSpan={onToggleSpan}
                              title={DIMENSION_LABELS.group}
                              icon={<MdAltRoute className="text-base" />}
                              totalCount={groups.length}
                              items={groupOverviewItems}
                              emptyText={
                                data
                                  ? '暂无策略组统计数据，等待新连接产生流量…'
                                  : '等待内核连接产生流量…'
                              }
                              onViewAll={() => openDetail('group')}
                              onViewItemDetail={(key) => openDetail('group', key)}
                            />
                          )
                        case 'domain':
                          return (
                            <StatOverviewCard
                              key={dim}
                              id={dim}
                              span={span}
                              onToggleSpan={onToggleSpan}
                              title={DIMENSION_LABELS.domain}
                              icon={<MdOutlinePublic className="text-base" />}
                              totalCount={domains.length}
                              items={domainOverviewItems}
                              emptyText={data ? '暂无域名统计数据' : '等待内核连接产生流量…'}
                              onViewAll={() => openDetail('domain')}
                              onViewItemDetail={(key) => openDetail('domain', key)}
                            />
                          )
                        case 'app':
                          return (
                            <StatOverviewCard
                              key={dim}
                              id={dim}
                              span={span}
                              onToggleSpan={onToggleSpan}
                              title={DIMENSION_LABELS.app}
                              icon={<MdApps className="text-base" />}
                              totalCount={apps.length}
                              badge={
                                findProcessMode === 'off' ? (
                                  <Chip size="sm" data-color="warning" variant="soft">
                                    <Chip.Label>进程识别已关闭</Chip.Label>
                                  </Chip>
                                ) : undefined
                              }
                              items={appOverviewItems}
                              emptyText={
                                findProcessMode === 'off'
                                  ? '进程识别已关闭，无法按应用统计'
                                  : data
                                    ? '暂无应用统计数据'
                                    : '等待内核连接产生流量…'
                              }
                              onViewAll={() => openDetail('app')}
                              onViewItemDetail={(key) => openDetail('app', key)}
                            />
                          )
                      }
                    })}
                  </div>
                </SortableContext>
              </DndContext>
            </div>

            <div className="px-1 pt-1 flex items-center gap-1.5 text-xs text-foreground-500">
              <MdOutlinePublic className="flex-none" />
              <span>
                基于内核连接快照采样（间隔 {connectionInterval}
                ms），仅统计经过内核的流量；已断开连接末尾的少量流量可能未计入
              </span>
            </div>
          </div>
        ) : (
          <div className="flex flex-col h-full">
            <div className="shrink-0 bg-background/95 backdrop-blur-sm">
              <div className="flex px-3 py-2 gap-2 items-center flex-wrap">
                <div className="text-xs text-foreground-500 tabular-nums flex items-center gap-2 min-w-0 flex-wrap">
                  <span>{`共 ${detailRows.length} 个${DIMENSION_UNIT_LABELS[detailDim]}`}</span>
                  <span>·</span>
                  <span className="font-medium text-foreground">
                    {`总计 ${calcTraffic(detailTotals.down + detailTotals.up)}`}
                  </span>
                  <span className="text-primary">{`↓ ${calcTraffic(detailTotals.down)}`}</span>
                  <span className="text-success">{`↑ ${calcTraffic(detailTotals.up)}`}</span>
                  {detailDim === 'app' && findProcessMode === 'off' && (
                    <Chip size="sm" data-color="warning" variant="soft">
                      <Chip.Label>进程识别已关闭</Chip.Label>
                    </Chip>
                  )}
                  {paused && (
                    <Chip size="sm" data-color="warning" variant="soft">
                      <Chip.Label>已暂停刷新</Chip.Label>
                    </Chip>
                  )}
                </div>
                <div className="flex-1" />
                <InputGroup variant="secondary" className="w-52 h-8 app-nodrag">
                  <InputGroup.Input
                    value={filter}
                    placeholder="筛选过滤"
                    className="text-sm"
                    onChange={(event) => setFilter(event.target.value)}
                  />
                  {filter && (
                    <InputGroup.Suffix>
                      <Button
                        size="sm"
                        variant="ghost"
                        data-color="default"
                        isIconOnly
                        aria-label="清空"
                        onPress={(event) => {
                          setFilter('')
                          event.target
                            .closest('[data-slot="input-group"]')
                            ?.querySelector('input')
                            ?.focus()
                        }}
                      >
                        ×
                      </Button>
                    </InputGroup.Suffix>
                  )}
                </InputGroup>
              </div>
              <Separator />
            </div>

            <div className="flex-1 min-h-0 pt-2">
              {detailRows.length === 0 ? (
                <div className="h-full flex items-center justify-center text-foreground-500 text-sm">
                  {detailDim === 'group' && data && groups.length === 0 && !filter
                    ? '暂无策略组统计数据，等待新连接产生流量…'
                    : data
                      ? '没有匹配的统计记录'
                      : '暂无统计数据，等待内核连接产生流量…'}
                </div>
              ) : (
                <Virtuoso
                  key={detailDim}
                  data={detailRows}
                  initialTopMostItemIndex={detailInitialIndex}
                  itemContent={renderDetailRow}
                  rangeChanged={({ startIndex, endIndex }) => {
                    const last = Math.min(detailRows.length - 1, endIndex + 10)
                    if (detailDim === 'domain') {
                      for (let i = startIndex; i <= last; i++) {
                        const d = detailRows[i] as TrafficDomainStat | undefined
                        if (d && !d.isIp) requestDomainIcon(d.name)
                      }
                    } else if (detailDim === 'app' && findProcessMode !== 'off') {
                      for (let i = startIndex; i <= last; i++) {
                        const a = detailRows[i] as TrafficAppStat | undefined
                        if (a) requestAppAssets(a.path)
                      }
                    }
                  }}
                />
              )}
            </div>
          </div>
        )}
      </BasePage>
      {liveSel && (
        <LiveConnsModal
          title={liveSel.title}
          conns={liveModalConns}
          hideProcess={liveSel.appKey !== undefined}
          iconUrl={liveSel.iconUrl}
          onClose={() => setLiveSel(undefined)}
        />
      )}
      {detailConn && (
        <ConnectionDetailModal
          connection={detailConn}
          onClose={() => setDetailConn(undefined)}
        />
      )}
    </>
  )
}

export default Stats
