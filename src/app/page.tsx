'use client'

import { useEffect } from 'react'

// MolVision 主页面：未加载结构 → 欢迎页（仪器待机大屏，仅保留加载/会话入口）；
// 结构就位 → 完整工作台（工具栏 + 左面板 + 3D 视口取景框 + 序列条 + 墨色仪表状态栏）
import dynamic from 'next/dynamic'
import { Toolbar } from '@/components/studio/Toolbar'
import { LeftPanel } from '@/components/studio/LeftPanel'
import { SequenceBar } from '@/components/studio/SequenceBar'
import { ConsoleBar } from '@/components/studio/ConsoleBar'
import { StatusBar } from '@/components/studio/StatusBar'
import { WelcomeScreen } from '@/components/studio/WelcomeScreen'
import { LoadDialog } from '@/components/studio/LoadDialog'
import { HelpDialog } from '@/components/studio/HelpDialog'
import { FigureTemplatesDialog } from '@/components/studio/FigureTemplatesDialog'
import { HistoryDialog } from '@/components/studio/HistoryDialog'
import { CommandPalette } from '@/components/studio/CommandPalette'
import { AgentPanel } from '@/components/studio/AgentPanel'
import { ViewportHUD } from '@/components/studio/ViewportHUD'
import { AnnotationOverlay } from '@/components/studio/AnnotationOverlay'
import { SwipeCurtainOverlay } from '@/components/studio/SwipeCurtainOverlay'
import { EmbedCardOverlay } from '@/components/studio/EmbedCardOverlay'
import { useMolStore } from '@/lib/molecular/store'
import { consumeShareLinkOnBoot } from '@/lib/molecular/share-link'
import { consumeEmbedCardOnBoot, useEmbedStore } from '@/lib/molecular/embed-mode'
import { initMolVisionBridge } from '@/lib/molecular/bridge'
import { useI18n } from '@/i18n'

const MolViewer = dynamic(() => import('@/components/molecular/MolViewer'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-3">
        <span className="h-8 w-8 animate-spin rounded-full border-2 border-muted-foreground/40 border-t-foreground/70" />
        <RenderI18nText />
      </div>
    </div>
  ),
})

/** dynamic loading 占位文案（需组件化以使用 useI18n 钩子） */
function RenderI18nText() {
  const { t } = useI18n()
  return <span className="text-xs text-muted-foreground">{t({ zh: '正在初始化渲染引擎…', en: 'Initializing render engine…' })}</span>
}

export default function Home() {
  const { t } = useI18n()
  // 未加载任何结构 → 欢迎页接管整个视口（会话恢复 / PDB / 文件 / 示例入口在此完成）
  const empty = useMolStore(s => s.structures.length === 0)
  const embedMode = useEmbedStore(s => s.embedMode)
  // r85 分享链接：启动时消费 URL 片段（#s=…）——立即清 hash 后异步重拉结构恢复会话；
  // 幂等（StrictMode 双效应下第二次 hash 已清）且无片段时零开销
  useEffect(() => {
    void consumeShareLinkOnBoot()
    void consumeEmbedCardOnBoot()
    return initMolVisionBridge()
  }, [])
  // v6.4-A：极简嵌入式 3D 卡片模式（?embed=card）——零侧栏/工具栏，全画布仅保留 3D 视口与极简浮层
  if (embedMode === 'card') {
    return (
      <div className="relative h-dvh w-full overflow-hidden bg-background text-foreground" aria-label={t({ zh: 'MolVision 嵌入式 3D 卡片', en: 'MolVision Embedded 3D Card' })}>
        <MolViewer />
        <AnnotationOverlay />
        <SwipeCurtainOverlay />
        <EmbedCardOverlay />
      </div>
    )
  }
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      {empty ? (
        <WelcomeScreen />
      ) : (
        <>
          <Toolbar />
          <div className="relative flex min-h-0 flex-1">
            <LeftPanel />
            <main className="relative flex min-w-0 flex-1 bg-background p-1.5 sm:p-2" aria-label={t({ zh: '3D 分子视图', en: '3D molecular viewport' })}>
              {/* 光学取景视窗：用细微暗色机壳倒角框住 3D 画布，消除纯白出版底与深色工作台直切的割裂感 */}
              <div className="relative h-full w-full overflow-hidden rounded-xl ring-1 ring-foreground/[0.09] shadow-xs dark:ring-white/[0.10]">
                <MolViewer />
                {/* 取景器 OSD 读数：活动结构 · 原子数 · 主表示法（相机取景框信息条，不拦截交互） */}
                <ViewportHUD />
                <AnnotationOverlay />
                <SwipeCurtainOverlay />
                {/* 仪器取景框：四角刻度线（签名细节，不拦截交互） */}
                <div aria-hidden className="pointer-events-none absolute inset-0 z-10">
                  <span className="corner-tick tl" />
                  <span className="corner-tick tr" />
                  <span className="corner-tick bl" />
                  <span className="corner-tick br" />
                </div>
                {/* 视口标定层：中心十字线 + 四边中点刻度（与取景框同族，不拦截交互） */}
                <div aria-hidden className="viewport-reticle">
                  <span className="reticle-tick rt" />
                  <span className="reticle-tick rb" />
                  <span className="reticle-tick rl" />
                  <span className="reticle-tick rr" />
                </div>
              </div>
              <ConsoleBar />
              <AgentPanel />
            </main>
          </div>
          <SequenceBar />
          <StatusBar />
        </>
      )}
      {/* 全局弹窗（欢迎页亦挂载：Ctrl+K 面板及其快速动作全程可用） */}
      <LoadDialog />
      <HelpDialog />
      <FigureTemplatesDialog />
      <HistoryDialog />
      <CommandPalette />
    </div>
  )
}
