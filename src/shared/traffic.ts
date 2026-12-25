import { connDomainKey } from './domain'

export function connPolicyGroup(chains?: string[]): string {
  if (!chains?.length) return 'DIRECT'
  for (let i = chains.length - 1; i >= 0; i--) {
    const entry = chains[i]
    if (entry) return entry
  }
  return 'DIRECT'
}

export function connProxyNode(chains?: string[]): string {
  if (!chains?.length) return 'DIRECT'
  for (let i = 0; i < chains.length; i++) {
    const entry = chains[i]
    if (entry) return entry
  }
  return 'DIRECT'
}

export function isDialerProxyConnection(
  conn: Pick<ControllerConnectionDetail, 'metadata' | 'rule'>,
  dialerLandingHosts?: ReadonlySet<string>
): boolean {
  if (conn.metadata?.type !== 'Inner') return false
  if (Boolean(conn.metadata.specialProxy) && !conn.rule) return true
  if (dialerLandingHosts?.has(connDomainKey(conn.metadata).key)) return true
  return false
}
