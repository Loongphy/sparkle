import { existsSync, readFileSync } from 'fs'
import { rename, writeFile } from 'fs/promises'
import path from 'path'
import { connDomainKey, etldOf, isIpAddress, UNKNOWN_DOMAIN } from '../../shared/domain'
import { connPolicyGroup, connProxyNode, isDialerProxyConnection } from '../../shared/traffic'
import { trafficStatsPath } from '../utils/dirs'

export interface ProviderMeta {
  name: string
  vehicleType: string
}

export interface ProviderLookup {
  nodeToProvider: Map<string, string>
  providers: Map<string, ProviderMeta>
  dialerLandingHosts: Set<string>
  flagRules: TrafficNodeFlagRule[]
}

interface RouteBucket {
  rule: string
  node: string
  direct: boolean
  down: number
  up: number
  conns: number
}

interface StatBucket {
  down: number
  up: number
  conns: number
  last: number
  routes?: Record<string, RouteBucket>
}

interface AppBucket extends StatBucket {
  name: string
  path: string
  domains: Record<string, StatBucket>
}

interface GroupBucket extends StatBucket {
  domains: Record<string, StatBucket>
}

interface NodeBucket extends StatBucket {
  provider?: string
  direct: boolean
  domains: Record<string, StatBucket>
}

interface DayStats {
  domains: Record<string, StatBucket>
  apps: Record<string, AppBucket>
  groups?: Record<string, GroupBucket>
  nodes?: Record<string, NodeBucket>
}

interface TrafficStatsFile {
  version: number
  days: Record<string, DayStats>
}

const RETAIN_DAYS = 92
const MAX_APP_DOMAINS = 200
const MAX_GROUP_DOMAINS = 500
const MAX_GROUP_CHILDREN = 200
const MAX_NODE_DOMAINS = 500
const MAX_NODE_CHILDREN = 200
const OTHER_DOMAIN = '(其他)'
const UNKNOWN_PROVIDER = '(未归属)'
const SAVE_INTERVAL = 15000
const MAX_CHILDREN = 20
const MAX_ROUTES = 10
const OTHER_ROUTE = '(其他)'
const PROVIDER_CACHE_TTL = 30000

let loaded = false
let stats: TrafficStatsFile = { version: 1, days: {} }
let session: DayStats = emptyDay()
const connTrack = new Map<string, { up: number; down: number }>()
let dirty = false
let saveTimer: NodeJS.Timeout | null = null
let updatedAt = 0

let providerLoader: (() => Promise<ProviderLookup>) | null = null
let providerLookup: ProviderLookup = {
  nodeToProvider: new Map(),
  providers: new Map(),
  dialerLandingHosts: new Set(),
  flagRules: []
}
let providerLookupAt = 0
let providerLookupPromise: Promise<void> | null = null

export function registerProviderLoader(loader: () => Promise<ProviderLookup>): void {
  providerLoader = loader
  providerLookupAt = 0
}

export function invalidateProviderCache(): void {
  providerLookupAt = 0
}

async function refreshProviderLookup(force = false): Promise<void> {
  if (!providerLoader) return
  if (!force && providerLookupAt > 0 && Date.now() - providerLookupAt < PROVIDER_CACHE_TTL) {
    return
  }
  if (providerLookupPromise) {
    await providerLookupPromise
    return
  }
  providerLookupPromise = (async () => {
    try {
      const next = await providerLoader()
      providerLookup = next
      providerLookupAt = Date.now()
    } catch {
      // keep previous lookup on transient controller errors
    } finally {
      providerLookupPromise = null
    }
  })()
  await providerLookupPromise
}

function providerOfNode(nodeKey: string, direct: boolean, stored?: string): string {
  if (direct || nodeKey === 'DIRECT') return 'DIRECT'
  if (nodeKey === 'REJECT' || nodeKey === 'REJECT-DROP') return 'REJECT'
  if (nodeKey === OTHER_DOMAIN) return OTHER_DOMAIN
  return providerLookup.nodeToProvider.get(nodeKey) ?? stored ?? UNKNOWN_PROVIDER
}

function emptyDay(): DayStats {
  return { domains: {}, apps: {}, groups: {}, nodes: {} }
}

function dayKeyOf(t: number): string {
  const d = new Date(t)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}



function appKeyOf(md: ControllerConnectionDetail['metadata']): {
  key: string
  name: string
  path: string
} {
  if (md.type === 'Inner') {
    return { key: 'mihomo', name: 'mihomo（内核内部）', path: 'mihomo' }
  }
  const procPath = md.processPath || ''
  const procName = md.process || (procPath ? path.basename(procPath) : '')
  if (!procPath && !procName) {
    return { key: '(unknown)', name: '未知应用', path: '' }
  }
  return { key: procPath || procName, name: procName || path.basename(procPath), path: procPath }
}

function routeOf(conn: ControllerConnectionDetail): {
  key: string
  rule: string
  node: string
  direct: boolean
} {
  const node = conn.chains?.[0] || 'DIRECT'
  const direct = !conn.chains?.length || conn.chains.includes('DIRECT')
  const rule = conn.rule
    ? `${conn.rule}${conn.rulePayload ? ` (${conn.rulePayload})` : ''}`
    : direct
      ? 'DIRECT'
      : ''
  return { key: `${rule}|${node}`, rule, node, direct }
}

function addRoute(
  b: { routes?: Record<string, RouteBucket> },
  rt: { key: string; rule: string; node: string; direct: boolean },
  dUp: number,
  dDown: number,
  isNew: boolean
): void {
  const routes = (b.routes ??= {})
  let key = rt.key
  if (!routes[key] && Object.keys(routes).length >= MAX_ROUTES) {
    key = rt.direct ? `${OTHER_ROUTE}|DIRECT` : OTHER_ROUTE
  }
  const slot = (routes[key] ??= {
    rule: key === OTHER_ROUTE || key === `${OTHER_ROUTE}|DIRECT` ? OTHER_ROUTE : rt.rule,
    node: key === OTHER_ROUTE || key === `${OTHER_ROUTE}|DIRECT` ? '' : rt.node,
    direct: key === `${OTHER_ROUTE}|DIRECT` ? true : key === OTHER_ROUTE ? false : rt.direct,
    down: 0,
    up: 0,
    conns: 0
  })
  slot.down += dDown
  slot.up += dUp
  if (isNew) slot.conns += 1
}

type RouteInfo = { key: string; rule: string; node: string; direct: boolean }

function addToBucket(
  bucket: StatBucket,
  rt: RouteInfo,
  dUp: number,
  dDown: number,
  now: number,
  isNew: boolean
): void {
  bucket.down += dDown
  bucket.up += dUp
  bucket.last = now
  if (isNew) bucket.conns += 1
  addRoute(bucket, rt, dUp, dDown, isNew)
}

function addDomainChild(
  map: Record<string, StatBucket>,
  dKey: string,
  maxDomains: number,
  rt: RouteInfo,
  dUp: number,
  dDown: number,
  now: number,
  isNew: boolean
): void {
  let slot = map[dKey]
  if (!slot) {
    const capped = Object.keys(map).length >= maxDomains
    slot = map[capped ? OTHER_DOMAIN : dKey] ??= { down: 0, up: 0, conns: 0, last: 0 }
  }
  addToBucket(slot, rt, dUp, dDown, now, isNew)
}

function addToDay(
  day: DayStats,
  dKey: string,
  appInfo: { key: string; name: string; path: string },
  groupKey: string,
  nodeKey: string,
  provider: string | undefined,
  rt: RouteInfo,
  dUp: number,
  dDown: number,
  now: number,
  isNew: boolean,
  excludeFromDomainAndApp: boolean
): void {
  if (!excludeFromDomainAndApp) {
    const dom = (day.domains[dKey] ??= { down: 0, up: 0, conns: 0, last: 0 })
    addToBucket(dom, rt, dUp, dDown, now, isNew)

    const app = (day.apps[appInfo.key] ??= {
      down: 0,
      up: 0,
      conns: 0,
      last: 0,
      name: appInfo.name,
      path: appInfo.path,
      domains: {}
    })
    app.name = appInfo.name
    app.path = appInfo.path
    addToBucket(app, rt, dUp, dDown, now, isNew)
    addDomainChild(app.domains, dKey, MAX_APP_DOMAINS, rt, dUp, dDown, now, isNew)
  }

  const groups = (day.groups ??= {})
  const grp = (groups[groupKey] ??= {
    down: 0,
    up: 0,
    conns: 0,
    last: 0,
    domains: {}
  })
  addToBucket(grp, rt, dUp, dDown, now, isNew)
  addDomainChild(grp.domains, dKey, MAX_GROUP_DOMAINS, rt, dUp, dDown, now, isNew)

  const nodes = (day.nodes ??= {})
  const node = (nodes[nodeKey] ??= {
    down: 0,
    up: 0,
    conns: 0,
    last: 0,
    direct: rt.direct,
    domains: {}
  })
  node.direct = node.direct && rt.direct
  if (provider) node.provider = provider
  addToBucket(node, rt, dUp, dDown, now, isNew)
  addDomainChild(node.domains, dKey, MAX_NODE_DOMAINS, rt, dUp, dDown, now, isNew)
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  try {
    if (existsSync(trafficStatsPath())) {
      const raw = JSON.parse(readFileSync(trafficStatsPath(), 'utf-8')) as TrafficStatsFile
      if (raw && typeof raw === 'object' && raw.days && typeof raw.days === 'object') {
        stats = raw
      }
    }
  } catch {
    // ignore corrupted file and start fresh
  }
}

function scheduleSave(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    void flushTrafficStats()
  }, SAVE_INTERVAL)
}

function pruneDays(): void {
  const cutoff = dayKeyOf(Date.now() - RETAIN_DAYS * 86400000)
  for (const key of Object.keys(stats.days)) {
    if (key < cutoff) delete stats.days[key]
  }
}

export async function flushTrafficStats(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!dirty || !loaded) return
  dirty = false
  try {
    pruneDays()
    const file = trafficStatsPath()
    const tmp = `${file}.tmp`
    await writeFile(tmp, JSON.stringify(stats))
    await rename(tmp, file)
  } catch {
    dirty = true
  }
}

export function ingestConnectionsSnapshot(info: ControllerConnections): void {
  ensureLoaded()
  if (providerLookupAt === 0 && !providerLookupPromise && providerLoader) {
    void refreshProviderLookup()
  }
  const conns = info.connections ?? []
  const now = Date.now()
  const day = (stats.days[dayKeyOf(now)] ??= emptyDay())
  const seen = new Set<string>()

  for (const conn of conns) {
    seen.add(conn.id)
    const md = conn.metadata
    const dom = connDomainKey(md)
    const appInfo = appKeyOf(md)
    const prev = connTrack.get(conn.id)
    let dUp: number
    let dDown: number
    let isNew = false
    if (!prev || conn.upload < prev.up || conn.download < prev.down) {
      connTrack.set(conn.id, { up: conn.upload, down: conn.download })
      dUp = conn.upload
      dDown = conn.download
      isNew = true
    } else {
      dUp = conn.upload - prev.up
      dDown = conn.download - prev.down
      prev.up = conn.upload
      prev.down = conn.download
    }
    if (!isNew && dUp === 0 && dDown === 0) continue
    const groupKey = connPolicyGroup(conn.chains)
    const nodeKey = connProxyNode(conn.chains)
    const provider = providerLookup.nodeToProvider.get(nodeKey)
    const rt = routeOf(conn)
    const isDialerTunnel = isDialerProxyConnection(conn, providerLookup.dialerLandingHosts)
    addToDay(
      day,
      dom.key,
      appInfo,
      groupKey,
      nodeKey,
      provider,
      rt,
      dUp,
      dDown,
      now,
      isNew,
      isDialerTunnel
    )
    addToDay(
      session,
      dom.key,
      appInfo,
      groupKey,
      nodeKey,
      provider,
      rt,
      dUp,
      dDown,
      now,
      isNew,
      isDialerTunnel
    )
    dirty = true
    updatedAt = now
  }

  for (const id of connTrack.keys()) {
    if (!seen.has(id)) connTrack.delete(id)
  }
  if (dirty) scheduleSave()
}

function collectDays(range: TrafficStatsRange): DayStats[] {
  if (range === 'run') return [session]
  if (range === 'all') return Object.values(stats.days)
  const count = range === 'week' ? 7 : range === 'month' ? 30 : 1
  const days: DayStats[] = []
  for (let i = 0; i < count; i++) {
    const d = stats.days[dayKeyOf(Date.now() - i * 86400000)]
    if (d) days.push(d)
  }
  return days
}

function mergeRoutes(
  dst: Record<string, RouteBucket>,
  src: Record<string, RouteBucket> | undefined
): void {
  if (!src) return
  for (const [key, r] of Object.entries(src)) {
    const slot = (dst[key] ??= { ...r, down: 0, up: 0, conns: 0 })
    slot.down += r.down
    slot.up += r.up
    slot.conns += r.conns
  }
}

function mergeBucket(dst: StatBucket, src: StatBucket): void {
  dst.down += src.down
  dst.up += src.up
  dst.conns += src.conns
  dst.last = Math.max(dst.last, src.last)
  mergeRoutes((dst.routes ??= {}), src.routes)
}

function mergeDomainMap(dst: Record<string, StatBucket>, src: Record<string, StatBucket>): void {
  for (const [dn, ds] of Object.entries(src)) {
    const slot = (dst[dn] ??= { down: 0, up: 0, conns: 0, last: 0 })
    mergeBucket(slot, ds)
  }
}

function mergeDays(days: DayStats[]): {
  domains: Record<string, StatBucket>
  apps: Record<string, AppBucket>
  groups: Record<string, GroupBucket>
  nodes: Record<string, NodeBucket>
} {
  const domains: Record<string, StatBucket> = {}
  const apps: Record<string, AppBucket> = {}
  const groups: Record<string, GroupBucket> = {}
  const nodes: Record<string, NodeBucket> = {}
  for (const day of days) {
    mergeDomainMap(domains, day.domains)
    for (const [key, s] of Object.entries(day.apps)) {
      const a = (apps[key] ??= {
        down: 0,
        up: 0,
        conns: 0,
        last: 0,
        name: s.name,
        path: s.path,
        domains: {}
      })
      mergeBucket(a, s)
      if (s.last >= a.last) {
        a.name = s.name
        a.path = s.path
      }
      mergeDomainMap(a.domains, s.domains)
    }
    for (const [key, s] of Object.entries(day.groups ?? {})) {
      const g = (groups[key] ??= {
        down: 0,
        up: 0,
        conns: 0,
        last: 0,
        domains: {}
      })
      mergeBucket(g, s)
      mergeDomainMap(g.domains, s.domains)
    }
    if (day.nodes) {
      for (const [key, s] of Object.entries(day.nodes)) {
        const existing = nodes[key]
        const n = (nodes[key] ??= {
          down: 0,
          up: 0,
          conns: 0,
          last: 0,
          provider: s.provider,
          direct: s.direct,
          domains: {}
        })
        if (existing) {
          n.direct = n.direct && s.direct
          if (s.last >= n.last && s.provider) {
            n.provider = s.provider
          }
        }
        mergeBucket(n, s)
        mergeDomainMap(n.domains, s.domains)
      }
    } else {
      // Backfill legacy days without day.nodes from day.domains[*].routes
      for (const [dKey, dom] of Object.entries(day.domains)) {
        for (const rt of Object.values(dom.routes ?? {})) {
          const nodeKey = rt.node || (rt.direct ? 'DIRECT' : OTHER_DOMAIN)
          const rtKey = `${rt.rule}|${rt.node}`
          const existing = nodes[nodeKey]
          const n = (nodes[nodeKey] ??= {
            down: 0,
            up: 0,
            conns: 0,
            last: 0,
            direct: rt.direct,
            domains: {}
          })
          if (existing) {
            n.direct = n.direct && rt.direct
          }
          n.down += rt.down
          n.up += rt.up
          n.conns += rt.conns
          n.last = Math.max(n.last, dom.last)
          const nRoutes = (n.routes ??= {})
          const nRt = (nRoutes[rtKey] ??= { ...rt, down: 0, up: 0, conns: 0 })
          nRt.down += rt.down
          nRt.up += rt.up
          nRt.conns += rt.conns

          const nd = (n.domains[dKey] ??= { down: 0, up: 0, conns: 0, last: 0 })
          nd.down += rt.down
          nd.up += rt.up
          nd.conns += rt.conns
          nd.last = Math.max(nd.last, dom.last)
          const ndRoutes = (nd.routes ??= {})
          const ndRt = (ndRoutes[rtKey] ??= { ...rt, down: 0, up: 0, conns: 0 })
          ndRt.down += rt.down
          ndRt.up += rt.up
          ndRt.conns += rt.conns
        }
      }
    }
  }
  return { domains, apps, groups, nodes }
}

function toRouteList(routes: Record<string, RouteBucket> | undefined): TrafficRouteStat[] | undefined {
  if (!routes) return undefined
  const list = Object.values(routes).sort((a, b) => b.down + b.up - (a.down + a.up))
  return list.length ? list : undefined
}

function toChildren(
  map: Record<string, StatBucket>,
  limit: number = MAX_CHILDREN
): TrafficStatChild[] {
  return Object.entries(map)
    .map(([name, s]) => ({
      name,
      down: s.down,
      up: s.up,
      conns: s.conns,
      last: s.last,
      routes: toRouteList(s.routes)
    }))
    .sort((a, b) => b.down + b.up - (a.down + a.up))
    .slice(0, limit)
}

export async function getTrafficStats(
  range: TrafficStatsRange = 'week',
  domainMode: TrafficStatsDomainMode = 'etld'
): Promise<TrafficStatsResult> {
  ensureLoaded()
  await refreshProviderLookup()
  const merged = mergeDays(collectDays(range))
  const landingHosts = providerLookup.dialerLandingHosts

  const filteredDomains: Record<string, StatBucket> = {}
  for (const [host, s] of Object.entries(merged.domains)) {
    if (landingHosts.has(host)) continue
    filteredDomains[host] = s
  }

  if (landingHosts.size > 0 && merged.apps['mihomo']) {
    const mh = merged.apps['mihomo']
    let subDown = 0
    let subUp = 0
    let subConns = 0
    for (const host of Object.keys(mh.domains)) {
      if (!landingHosts.has(host)) continue
      const ds = mh.domains[host]
      subDown += ds.down
      subUp += ds.up
      subConns += ds.conns
      delete mh.domains[host]
    }
    if (subDown > 0 || subUp > 0 || subConns > 0) {
      mh.down = Math.max(0, mh.down - subDown)
      mh.up = Math.max(0, mh.up - subUp)
      mh.conns = Math.max(0, mh.conns - subConns)
    }
    if (mh.down + mh.up === 0 && mh.conns === 0) {
      delete merged.apps['mihomo']
    }
  }

  let domains: TrafficDomainStat[]
  if (domainMode === 'etld') {
    const groups = new Map<string, { isIp: boolean; children: Record<string, StatBucket> }>()
    for (const [host, s] of Object.entries(filteredDomains)) {
      const ip = isIpAddress(host) || host === UNKNOWN_DOMAIN
      const gk = ip ? host : etldOf(host)
      const g = groups.get(gk) ?? { isIp: ip, children: {} }
      g.children[host] = s
      groups.set(gk, g)
    }
    domains = [...groups.entries()].map(([name, g]) => {
      if (g.isIp) {
        const s = g.children[name]
        return {
          name,
          isIp: true,
          down: s.down,
          up: s.up,
          conns: s.conns,
          last: s.last,
          routes: toRouteList(s.routes)
        }
      }
      const children = Object.values(g.children)
      const routes: Record<string, RouteBucket> = {}
      const agg = children.reduce(
        (acc, c) => {
          mergeRoutes(routes, c.routes)
          return {
            down: acc.down + c.down,
            up: acc.up + c.up,
            conns: acc.conns + c.conns,
            last: Math.max(acc.last, c.last)
          }
        },
        { down: 0, up: 0, conns: 0, last: 0 }
      )
      return {
        name,
        isIp: false,
        ...agg,
        routes: toRouteList(routes),
        children: toChildren(g.children)
      }
    })
  } else {
    domains = Object.entries(filteredDomains).map(([name, s]) => ({
      name,
      isIp: isIpAddress(name) || name === UNKNOWN_DOMAIN,
      down: s.down,
      up: s.up,
      conns: s.conns,
      last: s.last,
      routes: toRouteList(s.routes)
    }))
  }
  domains.sort((a, b) => b.down + b.up - (a.down + a.up))

  const apps: TrafficAppStat[] = Object.entries(merged.apps)
    .map(([key, a]) => ({
      key,
      name: a.name,
      path: a.path,
      down: a.down,
      up: a.up,
      conns: a.conns,
      last: a.last,
      routes: toRouteList(a.routes),
      domains: toChildren(a.domains)
    }))
    .sort((a, b) => b.down + b.up - (a.down + a.up))

  const groups: TrafficGroupStat[] = Object.entries(merged.groups)
    .map(([name, g]) => ({
      name,
      down: g.down,
      up: g.up,
      conns: g.conns,
      last: g.last,
      domainCount: Object.keys(g.domains).length,
      routes: toRouteList(g.routes),
      domains: toChildren(g.domains, MAX_GROUP_CHILDREN)
    }))
    .sort((a, b) => b.down + b.up - (a.down + a.up))

  const nodes: TrafficNodeStat[] = Object.entries(merged.nodes)
    .map(([name, n]) => ({
      name,
      provider: providerOfNode(name, n.direct, n.provider),
      direct: n.direct || name === 'DIRECT',
      down: n.down,
      up: n.up,
      conns: n.conns,
      last: n.last,
      domainCount: Object.keys(n.domains).length,
      routes: toRouteList(n.routes),
      domains: toChildren(n.domains, MAX_NODE_CHILDREN)
    }))
    .sort((a, b) => b.down + b.up - (a.down + a.up))

  const providerMap = new Map<
    string,
    {
      down: number
      up: number
      conns: number
      last: number
      routes: Record<string, RouteBucket>
      nodes: TrafficStatChild[]
    }
  >()
  for (const node of nodes) {
    const pName = node.provider
    const slot = providerMap.get(pName) ?? {
      down: 0,
      up: 0,
      conns: 0,
      last: 0,
      routes: {},
      nodes: []
    }
    slot.down += node.down
    slot.up += node.up
    slot.conns += node.conns
    slot.last = Math.max(slot.last, node.last)
    if (node.routes) {
      for (const rt of node.routes) {
        const rtKey = `${rt.rule}|${rt.node}`
        const rSlot = (slot.routes[rtKey] ??= { ...rt, down: 0, up: 0, conns: 0 })
        rSlot.down += rt.down
        rSlot.up += rt.up
        rSlot.conns += rt.conns
      }
    }
    slot.nodes.push({
      name: node.name,
      down: node.down,
      up: node.up,
      conns: node.conns,
      last: node.last,
      routes: node.routes
    })
    providerMap.set(pName, slot)
  }

  const providers: TrafficProviderStat[] = [...providerMap.entries()]
    .map(([name, p]) => {
      p.nodes.sort((a, b) => b.down + b.up - (a.down + a.up))
      return {
        name,
        vehicleType: providerLookup.providers.get(name)?.vehicleType,
        direct: name === 'DIRECT',
        down: p.down,
        up: p.up,
        conns: p.conns,
        last: p.last,
        nodeCount: p.nodes.length,
        routes: toRouteList(p.routes),
        nodes: p.nodes
      }
    })
    .sort((a, b) => b.down + b.up - (a.down + a.up))

  return {
    updatedAt,
    totalDown: domains.reduce((s, d) => s + d.down, 0),
    totalUp: domains.reduce((s, d) => s + d.up, 0),
    totalConns: domains.reduce((s, d) => s + d.conns, 0),
    domains,
    apps,
    groups,
    nodes,
    providers,
    flagRules: providerLookup.flagRules
  }
}

export async function getTrafficStatsSummary(
  range: TrafficStatsRange = 'run'
): Promise<TrafficStatsSummary> {
  ensureLoaded()
  await refreshProviderLookup()
  const merged = mergeDays(collectDays(range))
  const landingHosts = providerLookup.dialerLandingHosts
  let down = 0
  let up = 0
  let conns = 0
  for (const [host, s] of Object.entries(merged.domains)) {
    if (landingHosts.has(host)) continue
    down += s.down
    up += s.up
    conns += s.conns
  }
  return { down, up, conns }
}

export async function resetTrafficStats(): Promise<void> {
  ensureLoaded()
  stats = { version: 1, days: {} }
  session = emptyDay()
  dirty = true
  await flushTrafficStats()
}
