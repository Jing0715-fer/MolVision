// 出版级轮廓线（描边）与亚像素 FXAA 抗锯齿后处理：Scharr 各向同性三信号边缘检测 + FXAA + 色调映射上屏
// ① 几何抗锯齿（FXAA 边缘定向滤波）：补齐 EffectComposer 无硬件 MSAA 导致的斜边锯齿
// ② 剪影（几何↔背景边界，Scharr 3-10-3 各向同性梯度 + 软羽化）——论文图发丝级细描边
// ③ 内部遮挡（几何↔几何的显著深度落差，平滑衰减）——保留前后层叠空间感
// ④ 亮度边界（高阈值轻权重）——避免彩虹渐变在螺旋内部产生碎噪点
// 本 pass 为 composer 末位（唯一直接上屏）：输入为线性场景色（RenderPass→rt1 / GTAO→rt2），
// 在 shader 内完成 ACES 色调映射 + sRGB 编码（吸收原 OutputPass 职责）——由此 RenderPass 之后
// 任何 pass 都不再写回 rt1，rt1.depthTexture 的场景深度全程保持完好。
import * as THREE from 'three'

/** hex（#rrggbb）→ 原始 sRGB 分量（不做 working-space 转换；着色器直接输出上屏） */
export function srgbComponents(hex: string): THREE.Vector3 {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  const v = m ? parseInt(m[1], 16) : 0xffffff
  return new THREE.Vector3(((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255)
}

export const EdgeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    /** 采样步长（像素）：0.8=发丝细线 1.5=标准 3=粗线 */
    uThickness: { value: 1.2 },
    /** 内部遮挡相对深度梯度阈值（越小内部线越多） */
    uInteriorThresh: { value: 0.085 },
    /** 亮度梯度阈值（伽马空间，抬高以防彩虹渐变噪线） */
    uColorThresh: { value: 0.52 },
    /** 轮廓线开关（关闭时仍执行 FXAA + 色调映射 + 背景还原） */
    uOutlineOn: { value: 1 },
    /** 线条不透明度倍率 */
    uStrength: { value: 0.9 },
    /** 线色（原始 sRGB 分量） */
    uEdgeColor: { value: srgbComponents('#1f2933') },
    /** 用户背景色（原始 sRGB 分量；背景像素还原用） */
    uBgColor: { value: srgbComponents('#ffffff') },
    /** 曝光（与 renderer.toneMappingExposure 同步） */
    uExposure: { value: 1.05 },
    uNear: { value: 0.5 },
    uFar: { value: 8000 },
    uIsOrtho: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform vec2 uResolution;
    uniform float uThickness;
    uniform float uInteriorThresh;
    uniform float uColorThresh;
    uniform float uOutlineOn;
    uniform float uStrength;
    uniform vec3 uEdgeColor;
    uniform vec3 uBgColor;
    uniform float uExposure;
    uniform float uNear;
    uniform float uFar;
    uniform float uIsOrtho;
    varying vec2 vUv;

    /** ACES Filmic（three.js OutputShader 同款曲线）——几何体色调映射 */
    vec3 acesToneMap(vec3 color) {
      color *= uExposure;
      return clamp((color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14), 0.0, 1.0);
    }

    /** sRGB 编码（线性 → 显示空间） */
    vec3 srgbEncode(vec3 c) {
      return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
    }

    /** 完整显示变换：ACES + sRGB（背景还原前对几何体应用） */
    vec3 displayTransform(vec3 linearColor) {
      return srgbEncode(acesToneMap(linearColor));
    }

    /** 线性化深度（透视：逆投影；正交：本就线性） */
    float getDepth(vec2 uv) {
      float d = texture2D(tDepth, uv).x;
      if (uIsOrtho > 0.5) return d;
      float z = d * 2.0 - 1.0;
      return (2.0 * uNear * uFar) / (uNear + uFar - z * (uFar - uNear));
    }

    /** 背景 mask（原始深度 ≥0.9995 视为空） */
    float isBg(vec2 uv) {
      return step(0.9995, texture2D(tDepth, uv).x);
    }

    /** 采样并转换单点显示色（保留背景精确还原语义，不破坏透明叠加层） */
    vec3 sampleDisplay(vec2 uv, vec3 bgLin) {
      vec3 raw = texture2D(tDiffuse, uv).rgb;
      float bgC = isBg(uv);
      float colorIsBg = all(lessThanEqual(abs(raw - bgLin), vec3(0.012))) ? 1.0 : 0.0;
      return mix(displayTransform(raw), uBgColor, bgC * colorIsBg);
    }

    float lumaSrgb(vec3 c) {
      return dot(c, vec3(0.299, 0.587, 0.114));
    }

    /** 高质量单 pass FXAA（补齐 EffectComposer 无 MSAA 的锯齿，沿边缘切向亚像素平滑） */
    vec3 fxaaDisplay(vec2 uv, vec2 px, vec3 bgLin, out vec3 cM) {
      cM = sampleDisplay(uv, bgLin);
      vec3 cNW = sampleDisplay(uv + vec2(-px.x, -px.y), bgLin);
      vec3 cNE = sampleDisplay(uv + vec2( px.x, -px.y), bgLin);
      vec3 cSW = sampleDisplay(uv + vec2(-px.x,  px.y), bgLin);
      vec3 cSE = sampleDisplay(uv + vec2( px.x,  px.y), bgLin);

      float lM  = lumaSrgb(cM);
      float lNW = lumaSrgb(cNW);
      float lNE = lumaSrgb(cNE);
      float lSW = lumaSrgb(cSW);
      float lSE = lumaSrgb(cSE);

      float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
      float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
      float range = lMax - lMin;
      if (range < max(0.0312, lMax * 0.125)) return cM;

      vec2 dir;
      dir.x = -((lNW + lNE) - (lSW + lSE));
      dir.y =  ((lNW + lSW) - (lNE + lSE));
      float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
      float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
      dir = clamp(dir * rcpDirMin, vec2(-6.0), vec2(6.0)) * px;

      vec3 rgbA = 0.5 * (
        sampleDisplay(uv + dir * (1.0 / 3.0 - 0.5), bgLin) +
        sampleDisplay(uv + dir * (2.0 / 3.0 - 0.5), bgLin)
      );
      vec3 rgbB = rgbA * 0.5 + 0.25 * (
        sampleDisplay(uv + dir * -0.5, bgLin) +
        sampleDisplay(uv + dir *  0.5, bgLin)
      );
      float lB = lumaSrgb(rgbB);
      return (lB < lMin || lB > lMax) ? rgbA : rgbB;
    }

    void main() {
      vec4 base = texture2D(tDiffuse, vUv);
      vec3 bgLin = pow(uBgColor, vec3(2.2));
      vec2 px = vec2(1.0) / uResolution;

      // 先执行边缘定向 FXAA，消除 EffectComposer 无 MSAA 的斜边阶梯锯齿
      vec3 rawCenter;
      vec3 col = fxaaDisplay(vUv, px, bgLin, rawCenter);

      if (uOutlineOn < 0.5) {
        gl_FragColor = vec4(col, base.a);
        return;
      }

      // 亚像素校准步长（0.72× 压缩发丝线宽，避免 3×3 核把 1px 描边拉成 2-3px 粗黑块）
      vec2 texel = vec2(max(0.55, uThickness * 0.72)) / uResolution;
      vec2 p00 = vUv + vec2(-texel.x, -texel.y);
      vec2 p10 = vUv + vec2(0.0, -texel.y);
      vec2 p20 = vUv + vec2(texel.x, -texel.y);
      vec2 p01 = vUv + vec2(-texel.x, 0.0);
      vec2 p21 = vUv + vec2(texel.x, 0.0);
      vec2 p02 = vUv + vec2(-texel.x, texel.y);
      vec2 p12 = vUv + vec2(0.0, texel.y);
      vec2 p22 = vUv + vec2(texel.x, texel.y);

      // ① 剪影：Scharr (3-10-3) 各向同性梯度，消除斜向螺旋上的串珠感与阶梯感
      float b00 = isBg(p00), b10 = isBg(p10), b20 = isBg(p20);
      float b01 = isBg(p01),                  b21 = isBg(p21);
      float b02 = isBg(p02), b12 = isBg(p12), b22 = isBg(p22);
      float bgx = (3.0 * b20 + 10.0 * b21 + 3.0 * b22) - (3.0 * b00 + 10.0 * b01 + 3.0 * b02);
      float bgy = (3.0 * b02 + 10.0 * b12 + 3.0 * b22) - (3.0 * b00 + 10.0 * b10 + 3.0 * b20);
      float silhouetteRaw = clamp(length(vec2(bgx, bgy)) / 16.0, 0.0, 1.0);
      // 柔和羽化曲线：保留高清发丝感同时抑制硬锯齿跳变
      float silhouette = smoothstep(0.14, 0.86, silhouetteRaw);

      // ② 内部遮挡：Scharr 深度落差（相对中心距离透视补偿，仅在几何体内生效）
      float dC = getDepth(vUv);
      float d00 = getDepth(p00), d10 = getDepth(p10), d20 = getDepth(p20);
      float d01 = getDepth(p01),                      d21 = getDepth(p21);
      float d02 = getDepth(p02), d12 = getDepth(p12), d22 = getDepth(p22);
      float dx = (3.0 * d20 + 10.0 * d21 + 3.0 * d22) - (3.0 * d00 + 10.0 * d01 + 3.0 * d02);
      float dy = (3.0 * d02 + 10.0 * d12 + 3.0 * d22) - (3.0 * d00 + 10.0 * d10 + 3.0 * d20);
      float dg = (length(vec2(dx, dy)) / 4.0) / max(dC, 1e-4);
      float interior = smoothstep(uInteriorThresh, uInteriorThresh * 2.4, dg) * (1.0 - isBg(vUv));

      // ③ 亮度边界（高阈值轻权重：保留清晰分链界线，抑制彩虹渐变在螺旋表面的杂点）
      float l00 = lumaSrgb(sampleDisplay(p00, bgLin)), l10 = lumaSrgb(sampleDisplay(p10, bgLin)), l20 = lumaSrgb(sampleDisplay(p20, bgLin));
      float l01 = lumaSrgb(sampleDisplay(p01, bgLin)),                                             l21 = lumaSrgb(sampleDisplay(p21, bgLin));
      float l02 = lumaSrgb(sampleDisplay(p02, bgLin)), l12 = lumaSrgb(sampleDisplay(p12, bgLin)), l22 = lumaSrgb(sampleDisplay(p22, bgLin));
      float lx = (3.0 * l20 + 10.0 * l21 + 3.0 * l22) - (3.0 * l00 + 10.0 * l01 + 3.0 * l02);
      float ly = (3.0 * l02 + 10.0 * l12 + 3.0 * l22) - (3.0 * l00 + 10.0 * l10 + 3.0 * l20);
      float lg = length(vec2(lx, ly)) / 4.0;
      float colorEdge = smoothstep(uColorThresh, uColorThresh * 2.2, lg) * (1.0 - isBg(vUv));

      // 合成：剪影 92% · 内部遮挡 58% · 颜色边界 26%（更精致的期刊线条层次）
      float edgeWeight = max(max(silhouette * 0.92, interior * 0.58), colorEdge * 0.26);
      float a = clamp(edgeWeight * uStrength, 0.0, 0.94);

      // ChimeraX 风格微着色线色：浅底时混入 24% 局部深色调，消除生硬黑边感
      float bgLum = lumaSrgb(uBgColor);
      vec3 tintedEdge = bgLum > 0.5
        ? mix(uEdgeColor, col * 0.26, 0.24 * (1.0 - isBg(vUv)))
        : uEdgeColor;

      gl_FragColor = vec4(mix(col, tintedEdge, a), base.a);
    }
  `,
}
