// 轻量非阻塞异步调度器：为大体系分析任务提供帧让渡与 2 槽位并发限流，避免主线程卡顿
const MAX_CONCURRENT = 2
let runningCount = 0
const queue: Array<() => void> = []

function acquireSlot(): Promise<void> {
  if (runningCount < MAX_CONCURRENT) {
    runningCount++
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    queue.push(() => {
      runningCount++
      resolve()
    })
  })
}

function releaseSlot(): void {
  runningCount = Math.max(0, runningCount - 1)
  const next = queue.shift()
  if (next) next()
}

/** 让出一次浏览器绘制帧，确保加载态 UI 立即渲染后再执行重计算 */
export function yieldToMain(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
  }
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** 在全局 2 槽位并发闸门下执行重计算任务，自动让出首帧以防 UI 假死 */
export async function runHeavyTask<T>(fn: () => T | Promise<T>): Promise<T> {
  await acquireSlot()
  try {
    await yieldToMain()
    return await fn()
  } finally {
    releaseSlot()
  }
}
