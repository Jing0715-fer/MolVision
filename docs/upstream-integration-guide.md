# MolVision 上游平台接入指南（v6.7）

本指南说明如何在 **Target-Eval-Web**、**VS-Platform**、**SMART-L4** 或任意内部 LIMS / 科研报告系统中，以零额外依赖的方式接入 MolVision 的 **极简 3D 卡片（`?embed=card`）** 与 **双向 Bridge v1 协议（`molvision-bridge/v1`）**。

## 1. 引入零依赖宿主 SDK

MolVision 已在静态资源目录提供开箱即用的跨仓库脚本：

- 脚本地址：`http://localhost:3014/molvision-embed-sdk.js`（生产环境替换为对应 MolVision 域名）
- TypeScript 同源源码：`src/lib/molecular/bridge-client.ts`

```html
<script src="http://localhost:3014/molvision-embed-sdk.js"></script>
```

## 2. 场景 A：Target-Eval-Web 靶点详情页嵌入 3D 卡片

在靶点评估详情页或离线交付报告中，一行代码即可挂载极简交互式 3D 卡片（自动隐藏工具栏、侧栏、控制台与状态栏，仅保留标题、原子/RMSD 徽章及 4 个快捷控制钮）：

```js
const card = window.MolVisionSDK.mountEmbedCard(
  document.getElementById('target-3d-slot'),
  'http://localhost:3014/',
  {
    pdb: '4HHB',
    spin: true,
    caption: 'Target 4HHB · 2.5 Å Cryo-EM',
    bg: 'light',
    height: 380,
  },
)
```

如需双版本 Base A | Head B 卷帘对比卡片（例如精修前/精修后验收）：

```js
const diffUrl = window.MolVisionSDK.buildEmbedCardUrl('http://localhost:3014/', {
  pdb: '4HHB',
  head: '2HHB',
  swipe: true,
  caption: 'Model v1 → v2 Revision Swipe',
})
const htmlSnippet = window.MolVisionSDK.buildEmbedIframeSnippet(diffUrl, { height: 420 })
```

## 3. 场景 B：VS-Platform / SMART-L4 双向 Bridge v1 集成

当上游平台需要批量推送受体 + 多配体 SAR（VS-Platform）、自动执行 Cryo-EM Auto-QC / 双版本 Diff（SMART-L4），并接收结构化的质检与专家签收（Sign-Off）回执时，使用 `createMolVisionBridge`：

```js
const iframe = document.getElementById('molvision-studio')
const bridge = window.MolVisionSDK.createMolVisionBridge(iframe.contentWindow, {
  targetOrigin: 'http://localhost:3014', // 生产环境务必绑定精确 origin
})

bridge.on((msg) => {
  if (msg.type === 'AUTO_QC_COMPLETED') {
    console.log('Auto-QC 回执:', msg.payload.status, msg.payload.metrics)
  }
  if (msg.type === 'DIFF_COMPLETED') {
    console.log('3D Revision Diff 回执:', msg.payload.globalCaRmsd, msg.payload.regressedCount)
  }
  if (msg.type === 'REVIEW_SIGNED_OFF') {
    console.log('专家签收决定:', msg.payload.decision, msg.payload.reviewer)
  }
})

await bridge.waitForReady()

// 示例：SMART-L4 推送双版本模型并自动开启 3D Diff + 卷帘对比
bridge.loadBundle({
  protocol: 'molvision-bridge/v1',
  workspace: 'cryoem',
  receptor: { name: 'model_v1.pdb', format: 'pdb', content: pdbTextV1 },
  headReceptor: { name: 'model_v2.pdb', format: 'pdb', content: pdbTextV2 },
  autoDiff: true,
  autoSwipe: true,
  readOnly: true,
})
```

## 4. 安全与部署检查清单

1. **严格校验 Origin**：生产环境调用 `createMolVisionBridge` 时务必传入精确 `targetOrigin`，避免使用 `'*'`。
2. **只读验收链路**：交付给外部客户或 PI 评审时，在 `MolVisionBundleV1` 中设置 `readOnly: true`（或 URL 追加 `&mode=review&readonly=1`），锁定结构编辑权限并启用内联 **Sign Off** 签收弹层。
3. **CSP 放行**：宿主站点若启用了 Content-Security-Policy，请在 `frame-src` 中放行 MolVision 部署域名。

## 5. 大体系 WebGL2 性能压测验收

上线前可打开 `http://localhost:3014/perf-bench.html` 或在 MolVision 命令行直接运行：

```text
perf bench 50k
perf bench 100k
perf bench export
```

验收基线（开启交互动态 LOD 连续旋转采样）：
- **10k 原子**：Mean FPS ≥ 45 FPS
- **50k 原子**：Mean FPS ≥ 30 FPS
- **100k 原子**：Mean FPS ≥ 20 FPS 且无 WebGL Context Lost
