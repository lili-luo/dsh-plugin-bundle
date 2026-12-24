/**
 * Process-wide resident coordinator shared across single-session-per-process ACP
 * providers (CodeBuddy and Cursor) via a well-known global symbol so their
 * combined live child count stays bounded on memory-constrained hosts.
 * @module acp-resident-budget
 */

const COORDINATOR_KEY = Symbol.for('dsh.acp.residentCoordinator.v1')
/** Soft ceiling on combined live single-session ACP processes across providers. */
export const DEFAULT_GLOBAL_ACP_RESIDENT_SOFT_LIMIT = 8

/** Hooks exposed by one runtime instance to participate in global eviction. */
export interface ResidentProviderHooks {
  /** Number of currently open ACP child processes owned by this instance. */
  countLive(): number
  /** Timestamp (`Date.now()`) of this instance's oldest idle evictable session, if any. */
  oldestIdleAt(): number | undefined
  /** Close and delete the oldest idle session; returns true when one was evicted. */
  evictOldestIdle(): boolean
}

interface ResidentCoordinatorState {
  providers: Map<string, ResidentProviderHooks>
}

function coordinator(): ResidentCoordinatorState {
  const g = globalThis as Record<symbol, ResidentCoordinatorState | undefined>
  let state = g[COORDINATOR_KEY]
  if (state === undefined) {
    state = { providers: new Map() }
    g[COORDINATOR_KEY] = state
  }
  return state
}

/**
 * Register one provider runtime instance in the global resident coordinator.
 * @param id - unique instance identifier.
 * @param hooks - live count and idle eviction hooks.
 * @returns disposer that unregisters this instance.
 */
export function registerResidentProvider(id: string, hooks: ResidentProviderHooks): () => void {
  const state = coordinator()
  state.providers.set(id, hooks)
  return () => { state.providers.delete(id) }
}

/**
 * Rebalance live ACP processes across all registered providers so total
 * combined live count stays at or below `softLimit` by evicting the globally
 * oldest idle sessions first.
 * @param softLimit - maximum combined live processes before evicting idle ones.
 * @returns number of idle sessions evicted.
 */
export function rebalanceGlobalResidents(softLimit = DEFAULT_GLOBAL_ACP_RESIDENT_SOFT_LIMIT): number {
  const state = coordinator()
  let total = 0
  for (const hooks of state.providers.values()) total += hooks.countLive()
  let evicted = 0
  while (total > softLimit) {
    let bestHooks: ResidentProviderHooks | undefined
    let oldest = Number.POSITIVE_INFINITY
    for (const hooks of state.providers.values()) {
      const candidate = hooks.oldestIdleAt()
      if (candidate !== undefined && candidate < oldest) {
        oldest = candidate
        bestHooks = hooks
      }
    }
    if (bestHooks === undefined || !bestHooks.evictOldestIdle()) break
    total -= 1
    evicted += 1
  }
  return evicted
}
