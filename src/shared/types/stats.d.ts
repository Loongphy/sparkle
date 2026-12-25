type TrafficStatsRange = 'run' | 'day' | 'week' | 'month' | 'all'
type TrafficStatsDomainMode = 'host' | 'etld'
type TrafficStatsSortBy = 'total' | 'down' | 'up' | 'conns' | 'last'
type TrafficStatsTab = 'domain' | 'app' | 'group'
type TrafficStatsDimension = 'provider' | 'node' | 'group' | 'domain' | 'app'
type TrafficStatsSummaryKey = 'total' | 'down' | 'up' | 'conns'
type TrafficStatsCardSpan = 1 | 2

interface TrafficRouteStat {
  rule: string
  node: string
  direct: boolean
  down: number
  up: number
  conns: number
}

interface TrafficStatChild {
  name: string
  down: number
  up: number
  conns: number
  last: number
  routes?: TrafficRouteStat[]
}

interface TrafficDomainStat {
  name: string
  down: number
  up: number
  conns: number
  last: number
  isIp: boolean
  routes?: TrafficRouteStat[]
  children?: TrafficStatChild[]
}

interface TrafficAppStat {
  key: string
  name: string
  path: string
  down: number
  up: number
  conns: number
  last: number
  routes?: TrafficRouteStat[]
  domains: TrafficStatChild[]
}

interface TrafficGroupStat {
  name: string
  down: number
  up: number
  conns: number
  last: number
  domainCount: number
  routes?: TrafficRouteStat[]
  domains: TrafficStatChild[]
}

interface TrafficNodeStat {
  name: string
  provider: string
  direct: boolean
  down: number
  up: number
  conns: number
  last: number
  domainCount: number
  routes?: TrafficRouteStat[]
  domains: TrafficStatChild[]
}

interface TrafficProviderStat {
  name: string
  vehicleType?: string
  direct: boolean
  down: number
  up: number
  conns: number
  last: number
  nodeCount: number
  routes?: TrafficRouteStat[]
  nodes: TrafficStatChild[]
}

interface TrafficNodeFlagRule {
  flag: string
  filter: string
}

interface TrafficStatsResult {
  updatedAt: number
  totalDown: number
  totalUp: number
  totalConns: number
  domains: TrafficDomainStat[]
  apps: TrafficAppStat[]
  groups: TrafficGroupStat[]
  nodes: TrafficNodeStat[]
  providers: TrafficProviderStat[]
  flagRules?: TrafficNodeFlagRule[]
}

interface TrafficStatsSummary {
  down: number
  up: number
  conns: number
}
