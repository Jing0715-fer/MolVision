// 全模型空间碰撞（Clashscore）诊断状态镜像，供 AnalysisPanel、RamaSection 与命令行共享
import { create } from 'zustand'
import type { ClashReport } from './clash'

interface ClashState {
  report: ClashReport | null
  visible3D: boolean
  cutoff: number
  setReport: (report: ClashReport | null, visible3D?: boolean) => void
  setVisible3D: (visible3D: boolean) => void
  setCutoff: (cutoff: number) => void
  clear: () => void
}

export const useClashStore = create<ClashState>()(set => ({
  report: null,
  visible3D: true,
  cutoff: 0.4,
  setReport: (report, visible3D = true) => set({ report, visible3D }),
  setVisible3D: visible3D => set({ visible3D }),
  setCutoff: cutoff => set({ cutoff }),
  clear: () => set({ report: null, visible3D: false }),
}))
