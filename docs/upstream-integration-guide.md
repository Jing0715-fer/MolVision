# MolVision 上游平台生产接入与验收指南（v7.7）

本指南说明如何在 **Target-Eval-Web**、**VS-Platform**、**SMART-L4** 或任意内部 LIMS / 科研报告系统中，以零额外依赖的方式接入 MolVision 的 **极简 3D 卡片（`?embed=card`）**、**双向 Bridge v1 协议（`molvision-bridge/v1`）**、**≤15 MB 加密离线审阅包（DeliveryV2）** 以及 **确定性科研复现锁文件（`.mvlock.json`）**。

## 1. 引入零依赖宿主 SDK

MolVision 在静态资源目录提供开箱即用的跨仓库 UMD 脚本与 TypeScript 同源客户端：

- UMD 脚本：`http://localhost:3014/molvision-embed-sdk.js`（生产环境替换为实际部署域名）
- TypeScript 源码：`src/lib/molecular/bridge-client.ts`

```html
<script src="http://localhost:3014/molvision-embed-sdk.js"></script>
```

## 2. 场景 A：Target-Eval-Web 靶点详情页嵌入 3D 卡片

一行代码挂载极简交互式 3D 卡片（自动隐藏工具栏、侧栏、控制台与状态栏，仅保留标题、原子/RMSD 徽章与 4 个快捷控制钮）：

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

双版本 Base A | Head B 卷帘对比卡片（精修前后验收）：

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

### 3.1 `READY` 能力握手矩阵

宿主调用 `await bridge.waitForReady()` 后会收到 `capabilities` 列表，可据此动态启用高级能力：

| Capability | 引入版本 | 能力说明 |
|---|---|---|
| `autoqc-v2` | v6.1 | 确定性 Auto-QC 预检与 `AUTO_QC_COMPLETED` 回执 |
| `adaptive-calibration` | v7.0 | Pintilie 分辨率自适应阈值 + 膜蛋白/LocRes OOD 门控 |
| `swipe-diff` | v6.3 | Base A vs Head B 3D Revision Diff + 单上下文 `setScissor` 卷帘 |
| `signoff` | v6.3 | 只读审阅模式与专家签收 `REVIEW_SIGNED_OFF` 回执 |
| `embed-card` | v6.4 | 极简 `?embed=card` 嵌入式 3D 卡片 |
| `delivery-v2` | v7.4 | ≤15 MB ROI Uint8 + Gzip + Web Crypto AES-GCM-256 离线交付包 |
| `lockfile-v1` | v7.7 | 确定性 `.mvlock.json` 场景锁 + SHA-256 校验 + Methods 参数表导出 |

### 3.2 完整双向联调示例（含 `.mvlock.json` 与 Methods 参数表拉取）

```js
const iframe = document.getElementById('molvision-studio')
const bridge = window.MolVisionSDK.createMolVisionBridge(iframe.contentWindow, {
  targetOrigin: 'http://localhost:3014', // 生产环境务必绑定精确 origin
})

bridge.on((msg) => {
  if (msg.type === 'AUTO_QC_COMPLETED') {
    console.log('Auto-QC 回执:', msg.receipt.verdict, msg.receipt.summary)
  }
  if (msg.type === 'DIFF_COMPLETED') {
    console.log('3D Revision Diff 回执:', msg.report.globalCaRmsd, msg.report.regressedCount)
  }
  if (msg.type === 'REVIEW_SIGNED_OFF') {
    console.log('专家签收决定:', msg.receipt.decision, msg.receipt.reviewer)
  }
  if (msg.type === 'LOCKFILE_EXPORTED' && msg.ok) {
    console.log('确定性复现锁 (.mvlock.json):', msg.lock.schema, msg.lock.structures.length)
  }
  if (msg.type === 'METHODS_TABLE_EXPORTED' && msg.ok) {
    console.log('Methods 渲染参数表:', msg.format, msg.content)
  }
})

const caps = await bridge.waitForReady()

// SMART-L4 推送双版本模型并自动开启 3D Diff + 卷帘对比
bridge.loadBundle({
  version: 1,
  workspace: 'cryoem',
  receptor: { name: 'model_v1.pdb', format: 'pdb', text: pdbTextV1 },
  headReceptor: { name: 'model_v2.pdb', format: 'pdb', text: pdbTextV2 },
  autoDiff: true,
  autoSwipe: true,
  readOnly: true,
})

// 若支持 lockfile-v1，可直接拉取复现锁与论文 Methods 渲染参数表
if (caps.includes('lockfile-v1')) {
  bridge.exportLockfile({ title: 'Milestone M2 Acceptance' })
  bridge.exportMethodsTable({ format: 'markdown', title: 'Cryo-EM Rendering Parameters' })
}
```

## 4. 安全加固与生产部署清单（v7.7）

1. **Origin 白名单强校验**：
   - Bridge 默认仅放行同源与本机回环跨端口（`localhost` / `127.0.0.1` / `[::1]`），显式拒绝空源、`'null'`（sandboxed iframe）及伪造回环子域。
   - 生产环境通过环境变量 `NEXT_PUBLIC_BRIDGE_ALLOWED_ORIGINS`（逗号分隔精确 origin）配置允许的上游宿主域名，严禁使用 `'*'`。
2. **只读审阅与离线加密交付（DeliveryV2）**：
   - 外部客户或 PI 评审时在 `MolVisionBundleV1` 设置 `readOnly: true`（或 URL 追加 `&mode=review&readonly=1`）。
   - 需离线邮件/网盘分发 3D 模型与 12 Å 局部密度时，使用 `delivery export pass=<口令> watermark=<标签>` 导出 ≤15 MB 的 `PBKDF2-SHA256` + `AES-GCM-256` 加密包（内置 zip-bomb 解压体积上限保护）。
3. **CSP 放行**：宿主站点若启用 Content-Security-Policy，请在 `frame-src` 中放行 MolVision 部署域名。

## 5. 上线前一键验收命令清单

在发布或接入新上游系统前，按顺序执行以下 5 项本地验收（全部零失败方可放行）：

```powershell
# 1. 严格 TypeScript 类型校验
bunx tsc --noEmit

# 2. 全量单元测试（含真实脏数据与安全红队验收套件）
bun test

# 3. 核心架构与回归静态守卫
node scripts/smoke-v5.mjs

# 4. 科学数值黄金基准验证（Horn-Kabsch RMSD / Pintilie Q-score / AF3 PAE）
node scripts/validate-science.mjs
```

5. **WebGL2 大体系性能压测**：打开 `http://localhost:3014/perf-bench.html` 或在命令行运行 `perf bench 50k` / `perf bench 100k` / `perf bench export`，验收基线：
   - **10k 原子**：Mean FPS ≥ 45 FPS
   - **50k 原子**：Mean FPS ≥ 30 FPS
   - **100k 原子**：Mean FPS ≥ 20 FPS 且无 WebGL Context Lost
