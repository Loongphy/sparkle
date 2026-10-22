import { addProfileItem, getProfileConfig, getProfileItem } from '../config'

const intervalPool: Record<string, NodeJS.Timeout> = {}

// 正在执行自动更新的配置，避免定时器与进行中的更新并发重复拉取
const updatingIds = new Set<string>()

function calculateUpdateDelay(item: ProfileItem): number {
  if (!item.interval) {
    return -1
  }

  const now = Date.now()
  const lastUpdated = item.updated || 0
  const intervalMs = item.interval * 60 * 1000
  const timeSinceLastUpdate = now - lastUpdated

  if (timeSinceLastUpdate >= intervalMs) {
    return 0
  }

  return intervalMs - timeSinceLastUpdate
}

function shouldAutoUpdate(item: ProfileItem | undefined): item is ProfileItem {
  return !!item && item.type === 'remote' && !!item.interval && item.autoUpdate !== false
}

function scheduleProfileUpdate(id: string, delay: number): void {
  if (intervalPool[id]) {
    clearTimeout(intervalPool[id])
  }

  intervalPool[id] = setTimeout(() => {
    void refreshProfile(id)
  }, delay)
}

// 定时器触发时必须按 id 重新读取最新配置：
// 闭包里捕获的 item 是调度时的旧快照，直接使用会在下次自动更新时
// 用旧字段（如 override 绑定）覆盖掉用户之后修改的内容
async function refreshProfile(id: string): Promise<void> {
  if (updatingIds.has(id)) {
    // 已有更新在执行：按最新状态重新调度，不并发拉取
    const latest = await getProfileItem(id)
    if (shouldAutoUpdate(latest)) {
      const delay = calculateUpdateDelay(latest)
      scheduleProfileUpdate(id, delay > 0 ? delay : (latest.interval || 0) * 60 * 1000)
    } else {
      await delProfileUpdater(id)
    }
    return
  }

  const item = await getProfileItem(id)
  if (!shouldAutoUpdate(item)) {
    await delProfileUpdater(id)
    return
  }

  updatingIds.add(id)
  try {
    await addProfileItem(item)
  } catch {
    // 更新失败也要按当前间隔继续调度，否则自动更新会静默停止
    const latest = await getProfileItem(id)
    if (shouldAutoUpdate(latest)) {
      scheduleProfileUpdate(id, (latest.interval || 0) * 60 * 1000)
    } else {
      await delProfileUpdater(id)
    }
  } finally {
    updatingIds.delete(id)
  }
}

export async function initProfileUpdater(): Promise<void> {
  const { items, current } = await getProfileConfig()
  for (const item of items) {
    // 当前订阅的下一次调度延后 10 秒，避免启动阶段抢占核心重启
    await addProfileUpdater(item, item.id === current ? 10000 : 0)
  }
}

export async function addProfileUpdater(item: ProfileItem, extraDelayMs = 0): Promise<void> {
  const { id } = item
  if (!shouldAutoUpdate(item)) {
    await delProfileUpdater(id)
    return
  }

  const delay = calculateUpdateDelay(item)

  if (delay <= 0) {
    await refreshProfile(id)
    // refreshProfile 成功/失败后都会重新调度，这里按最新状态兜底一次
    const latest = await getProfileItem(id)
    if (shouldAutoUpdate(latest)) {
      scheduleProfileUpdate(id, (latest.interval || 0) * 60 * 1000 + extraDelayMs)
    } else {
      await delProfileUpdater(id)
    }
    return
  }

  scheduleProfileUpdate(id, delay + extraDelayMs)
}

export async function delProfileUpdater(id: string): Promise<void> {
  if (intervalPool[id]) {
    clearTimeout(intervalPool[id])
    delete intervalPool[id]
  }
}
