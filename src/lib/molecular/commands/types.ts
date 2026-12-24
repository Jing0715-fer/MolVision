// 命令行分域路由共享上下文类型
import type { useMolStore } from '../store'

export type MolStoreState = ReturnType<typeof useMolStore.getState>

export interface CommandContext {
  input: string
  lower: string
  parts: string[]
  cmd: string
  ok: (msg: string) => void
  err: (msg: string) => void
  store: MolStoreState
  runCommand?: (raw: string) => void
}

export function clampNum(v: number, min: number, max: number, dflt: number): number {
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : dflt
}
