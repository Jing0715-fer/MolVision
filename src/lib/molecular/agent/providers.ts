// AI 供应商目录 + 凭据存储 + OpenAI 兼容直连适配（服务端专用，零客户端依赖）
// 架构：
// - 'zai' = 内置 z-ai-web-dev-sdk（免配置，始终可用）
// - 其余 = OpenAI 兼容 /chat/completions 直连 fetch（含 Anthropic 特殊 auth 头）
// - 凭据落盘 .molvision/agent-providers.json（0600），API Key 永不回传前端明文
// - 目录按 category 分组（builtin/global/cn/aggregator/local/custom），每家带品牌色与官网
// - discoveredModels：输入 Key 后经 /models 探测到的真实可用模型（存 config，前端合并展示）

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cookies, headers } from 'next/headers'
import { LOCALE_COOKIE, type DualText, type Locale } from '@/i18n/locales'
import { readResponseCapped } from '@/lib/api/read-body'
import type { ProxyMessage, ProxyStreamEvent, ProxyToolCall, ProxyToolDef } from './protocol'

/** 请求级语言检测（与 api 路由同规则）：cookie > Accept-Language —— 仅在请求上下文内有效
 *  （本模块只被 API 路由 import）；无请求上下文（工具脚本）时回退 zh */
async function reqLocale(): Promise<Locale> {
  try {
    const stored = (await cookies()).get(LOCALE_COOKIE)?.value
    if (stored === 'en' || stored === 'zh') return stored
    const accept = (await headers()).get('accept-language')?.toLowerCase() ?? ''
    return accept.startsWith('en') ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

/** 服务端双语文案选择（错误消息等） */
function bt(locale: Locale, zh: string, en: string): string {
  return locale === 'en' ? en : zh
}

export type ProviderCategory = 'builtin' | 'global' | 'cn' | 'aggregator' | 'local' | 'custom'

export interface ProviderModel {
  id: string
  name: string
  /** 上下文窗口（token 数，仅展示用） */
  contextWindow?: number
}

export interface ProviderProfile {
  id: string
  displayName: string
  /** 英文界面显示名（缺省回落 displayName） */
  displayNameEn?: string
  /** 1-2 字符短标签（UI 徽章用） */
  label: string
  /** 分类：builtin 内置 | global 国际 | cn 国内 | aggregator 聚合 | local 本地 | custom 自定义 */
  category: ProviderCategory
  /** 品牌主色（hex，前端 monogram 用） */
  brand: string
  baseURL: string
  /** 环境变量回退名（存储键缺失时尝试） */
  apiKeyEnv: string
  /** 认证头名（默认 Authorization） */
  authHeader?: string
  /** 认证前缀（默认 'Bearer '） */
  authPrefix?: string
  defaultModel: string
  models: ProviderModel[]
  /** 附加请求头（如 anthropic-version） */
  extraHeaders?: Record<string, string>
  docsUrl: string
  /** 官网（设置页品牌链接） */
  website: string
  /** 额外说明（设置页展示，双语；服务端仅透传对象，展示语言由客户端决定） */
  note?: DualText
}

export const CATEGORY_META: Record<ProviderCategory, { name: DualText; hint: DualText }> = {
  builtin: { name: { zh: '内置', en: 'Built-in' }, hint: { zh: '沙箱自带，免配置', en: 'Bundled with the sandbox, zero config' } },
  global: { name: { zh: '国际平台', en: 'Global platforms' }, hint: { zh: 'OpenAI / Anthropic / Google 等', en: 'OpenAI / Anthropic / Google, etc.' } },
  cn: { name: { zh: '国内平台', en: 'CN platforms' }, hint: { zh: 'DeepSeek / 通义 / Kimi 等', en: 'DeepSeek / Qwen / Kimi, etc.' } },
  aggregator: { name: { zh: '聚合网关', en: 'Aggregators' }, hint: { zh: '一个 Key 通达多家模型', en: 'One key reaches many providers' } },
  local: { name: { zh: '本地推理', en: 'Local inference' }, hint: { zh: 'Ollama / LM Studio 等', en: 'Ollama / LM Studio, etc.' } },
  custom: { name: { zh: '自定义端点', en: 'Custom endpoints' }, hint: { zh: '任意 OpenAI 兼容网关', en: 'Any OpenAI-compatible gateway' } },
}

export const PROVIDER_CATALOG: ProviderProfile[] = [
  // ———— 内置 ————
  {
    id: 'zai',
    displayName: 'Z.ai GLM',
    label: 'GLM',
    category: 'builtin',
    brand: '#0e9f6e',
    baseURL: '',
    apiKeyEnv: 'ZAI_API_KEY',
    defaultModel: 'glm-4.6',
    models: [
      { id: 'glm-4.6', name: 'GLM-4.6', contextWindow: 128000 },
      { id: 'glm-4.5', name: 'GLM-4.5', contextWindow: 128000 },
      { id: 'glm-4-flash', name: 'GLM-4 Flash', contextWindow: 128000 },
    ],
    docsUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    website: 'https://z.ai',
    note: { zh: '沙箱内置 SDK 直连，无需 API Key；视觉自查的兜底通道（视觉供应商优先直连）', en: 'Built-in sandbox SDK direct connection — no API Key needed; fallback channel for visual self-review (vision-capable providers take priority)' },
  },
  // ———— 国际平台 ————
  {
    id: 'openai',
    displayName: 'OpenAI',
    label: 'OA',
    category: 'global',
    brand: '#0d8069',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-4o-mini',
    models: [
      { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1047576 },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', contextWindow: 1047576 },
      { id: 'gpt-4o', name: 'GPT-4o', contextWindow: 128000 },
      { id: 'gpt-4o-mini', name: 'GPT-4o mini', contextWindow: 128000 },
      { id: 'o4-mini', name: 'o4-mini', contextWindow: 200000 },
    ],
    docsUrl: 'https://platform.openai.com/api-keys',
    website: 'https://openai.com',
  },
  {
    id: 'anthropic',
    displayName: 'Anthropic Claude',
    label: 'CL',
    category: 'global',
    brand: '#c2603d',
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    authHeader: 'x-api-key',
    authPrefix: '',
    extraHeaders: { 'anthropic-version': '2023-06-01' },
    defaultModel: 'claude-sonnet-4-5-20250929',
    models: [
      { id: 'claude-sonnet-4-5-20250929', name: 'Claude Sonnet 4.5', contextWindow: 200000 },
      { id: 'claude-opus-4-1-20250805', name: 'Claude Opus 4.1', contextWindow: 200000 },
      { id: 'claude-3-7-sonnet-20250219', name: 'Claude 3.7 Sonnet', contextWindow: 200000 },
      { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', contextWindow: 200000 },
    ],
    docsUrl: 'https://console.anthropic.com/settings/keys',
    website: 'https://anthropic.com',
    note: { zh: '原生 /v1/models 自动检测；直连原生 /v1/messages 接口（文本与视觉）', en: 'Native /v1/models auto-detection; direct native /v1/messages API (text & vision)' },
  },
  {
    id: 'google',
    displayName: 'Google Gemini',
    label: 'GM',
    category: 'global',
    brand: '#3b7ddd',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GOOGLE_API_KEY',
    defaultModel: 'gemini-2.5-flash',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1048576 },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextWindow: 1048576 },
      { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', contextWindow: 1048576 },
    ],
    docsUrl: 'https://aistudio.google.com/apikey',
    website: 'https://ai.google.dev',
    note: { zh: 'AI Studio 免费额度可观，Flash 系列适合高频调用', en: 'AI Studio free tier is generous; the Flash series suits high-frequency calls' },
  },
  {
    id: 'xai',
    displayName: 'xAI Grok',
    label: 'X',
    category: 'global',
    brand: '#2f2f33',
    baseURL: 'https://api.x.ai/v1',
    apiKeyEnv: 'XAI_API_KEY',
    defaultModel: 'grok-4',
    models: [
      { id: 'grok-4', name: 'Grok 4', contextWindow: 256000 },
      { id: 'grok-3', name: 'Grok 3', contextWindow: 131072 },
      { id: 'grok-3-mini', name: 'Grok 3 mini', contextWindow: 131072 },
    ],
    docsUrl: 'https://console.x.ai',
    website: 'https://x.ai',
  },
  {
    id: 'mistral',
    displayName: 'Mistral AI',
    label: 'MI',
    category: 'global',
    brand: '#e8650c',
    baseURL: 'https://api.mistral.ai/v1',
    apiKeyEnv: 'MISTRAL_API_KEY',
    defaultModel: 'mistral-large-latest',
    models: [
      { id: 'mistral-large-latest', name: 'Mistral Large', contextWindow: 131072 },
      { id: 'mistral-small-latest', name: 'Mistral Small', contextWindow: 131072 },
      { id: 'codestral-latest', name: 'Codestral', contextWindow: 262144 },
      { id: 'magistral-medium-latest', name: 'Magistral（推理）', contextWindow: 40000 },
    ],
    docsUrl: 'https://console.mistral.ai/api-keys',
    website: 'https://mistral.ai',
  },
  {
    id: 'groq',
    displayName: 'Groq',
    label: 'GQ',
    category: 'global',
    brand: '#e5482b',
    baseURL: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    defaultModel: 'llama-3.3-70b-versatile',
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', contextWindow: 131072 },
      { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B（即时）', contextWindow: 131072 },
      { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B', contextWindow: 131072 },
      { id: 'qwen/qwen3-32b', name: 'Qwen3 32B', contextWindow: 131072 },
    ],
    docsUrl: 'https://console.groq.com/keys',
    website: 'https://groq.com',
    note: { zh: 'LPU 推理芯片——生成速度业界第一梯队，免费额度慷慨', en: 'LPU inference chips — top-tier generation speed with a generous free tier' },
  },
  {
    id: 'cohere',
    displayName: 'Cohere',
    label: 'CO',
    category: 'global',
    brand: '#34564e',
    baseURL: 'https://api.cohere.ai/compatibility/v1',
    apiKeyEnv: 'COHERE_API_KEY',
    defaultModel: 'command-a-03-2025',
    models: [
      { id: 'command-a-03-2025', name: 'Command A', contextWindow: 256000 },
      { id: 'command-r-plus-08-2024', name: 'Command R+', contextWindow: 128000 },
      { id: 'command-r-08-2024', name: 'Command R', contextWindow: 128000 },
    ],
    docsUrl: 'https://dashboard.cohere.com/api-keys',
    website: 'https://cohere.com',
    note: { zh: 'OpenAI 兼容层（/compatibility/v1）', en: 'OpenAI compatibility layer (/compatibility/v1)' },
  },
  {
    id: 'perplexity',
    displayName: 'Perplexity',
    label: 'PX',
    category: 'global',
    brand: '#1f7a86',
    baseURL: 'https://api.perplexity.ai',
    apiKeyEnv: 'PERPLEXITY_API_KEY',
    defaultModel: 'sonar',
    models: [
      { id: 'sonar', name: 'Sonar', contextWindow: 127072 },
      { id: 'sonar-pro', name: 'Sonar Pro', contextWindow: 200000 },
      { id: 'sonar-reasoning-pro', name: 'Sonar Reasoning Pro', contextWindow: 127072 },
      { id: 'sonar-deep-research', name: 'Sonar Deep Research', contextWindow: 127072 },
    ],
    docsUrl: 'https://www.perplexity.ai/settings/api',
    website: 'https://perplexity.ai',
    note: { zh: '带联网检索的在线模型', en: 'Online models with built-in web search' },
  },
  {
    id: 'together',
    displayName: 'Together AI',
    label: 'TG',
    category: 'global',
    brand: '#2456d6',
    baseURL: 'https://api.together.xyz/v1',
    apiKeyEnv: 'TOGETHER_API_KEY',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', name: 'Llama 3.3 70B Turbo', contextWindow: 131072 },
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3', contextWindow: 131072 },
      { id: 'Qwen/Qwen2.5-72B-Instruct-Turbo', name: 'Qwen2.5 72B Turbo', contextWindow: 32768 },
    ],
    docsUrl: 'https://api.together.ai/settings/api-keys',
    website: 'https://together.ai',
  },
  {
    id: 'fireworks',
    displayName: 'Fireworks AI',
    label: 'FW',
    category: 'global',
    brand: '#d9550c',
    baseURL: 'https://api.fireworks.ai/inference/v1',
    apiKeyEnv: 'FIREWORKS_API_KEY',
    defaultModel: 'accounts/fireworks/models/deepseek-v3',
    models: [
      { id: 'accounts/fireworks/models/deepseek-v3', name: 'DeepSeek V3', contextWindow: 131072 },
      { id: 'accounts/fireworks/models/llama-v3p3-70b-instruct', name: 'Llama 3.3 70B', contextWindow: 131072 },
      { id: 'accounts/fireworks/models/kimi-k2-instruct', name: 'Kimi K2', contextWindow: 131072 },
    ],
    docsUrl: 'https://fireworks.ai/account/api-keys',
    website: 'https://fireworks.ai',
  },
  {
    id: 'deepinfra',
    displayName: 'DeepInfra',
    label: 'DI',
    category: 'global',
    brand: '#4f5ec9',
    baseURL: 'https://api.deepinfra.com/v1/openai',
    apiKeyEnv: 'DEEPINFRA_API_KEY',
    defaultModel: 'deepseek-ai/DeepSeek-V3-0324',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3-0324', name: 'DeepSeek V3', contextWindow: 163840 },
      { id: 'meta-llama/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B', contextWindow: 131072 },
      { id: 'Qwen/Qwen2.5-72B-Instruct', name: 'Qwen2.5 72B', contextWindow: 32768 },
    ],
    docsUrl: 'https://deepinfra.com/dashboard/tokens',
    website: 'https://deepinfra.com',
  },
  {
    id: 'cerebras',
    displayName: 'Cerebras',
    label: 'CB',
    category: 'global',
    brand: '#e05c2e',
    baseURL: 'https://api.cerebras.ai/v1',
    apiKeyEnv: 'CEREBRAS_API_KEY',
    defaultModel: 'llama-3.3-70b',
    models: [
      { id: 'llama-3.3-70b', name: 'Llama 3.3 70B', contextWindow: 128000 },
      { id: 'llama3.1-8b', name: 'Llama 3.1 8B', contextWindow: 128000 },
      { id: 'qwen-3-235b-a22b-instruct', name: 'Qwen3 235B A22B', contextWindow: 131072 },
    ],
    docsUrl: 'https://cloud.cerebras.ai',
    website: 'https://cerebras.ai',
    note: { zh: '晶圆级引擎（WSE）推理，tokens/s 极高', en: 'Wafer-scale engine (WSE) inference with very high tokens/s' },
  },
  {
    id: 'nvidia',
    displayName: 'NVIDIA NIM',
    label: 'NV',
    category: 'global',
    brand: '#5f8f1f',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    apiKeyEnv: 'NVIDIA_API_KEY',
    defaultModel: 'deepseek-ai/deepseek-r1',
    models: [
      { id: 'deepseek-ai/deepseek-r1', name: 'DeepSeek R1', contextWindow: 163840 },
      { id: 'meta/llama-3.3-70b-instruct', name: 'Llama 3.3 70B', contextWindow: 131072 },
      { id: 'qwen/qwen2.5-coder-32b-instruct', name: 'Qwen2.5 Coder 32B', contextWindow: 32768 },
    ],
    docsUrl: 'https://build.nvidia.com',
    website: 'https://build.nvidia.com',
    note: { zh: 'build.nvidia.com 每模型每小时有免费额度', en: 'build.nvidia.com offers a free per-model hourly quota' },
  },
  {
    id: 'githubmodels',
    displayName: 'GitHub Models',
    label: 'GH',
    category: 'global',
    brand: '#3a3f46',
    baseURL: 'https://models.github.ai/inference',
    apiKeyEnv: 'GITHUB_TOKEN',
    defaultModel: 'openai/gpt-4o-mini',
    models: [
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', contextWindow: 128000 },
      { id: 'openai/gpt-4o', name: 'GPT-4o', contextWindow: 128000 },
      { id: 'meta/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B', contextWindow: 128000 },
      { id: 'deepseek/DeepSeek-V3-0324', name: 'DeepSeek V3', contextWindow: 128000 },
    ],
    docsUrl: 'https://github.com/marketplace/models',
    website: 'https://github.com/marketplace/models',
    note: { zh: 'API Key 填 GitHub PAT（fine-grained，无需任何权限勾选）', en: 'Use a GitHub PAT as the API Key (fine-grained, no permission scopes needed)' },
  },
  // ———— 国内平台 ————
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    label: 'DS',
    category: 'cn',
    brand: '#4a6bf0',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek V3（Chat）', contextWindow: 64000 },
      { id: 'deepseek-reasoner', name: 'DeepSeek R1（Reasoner）', contextWindow: 64000 },
    ],
    docsUrl: 'https://platform.deepseek.com/api_keys',
    website: 'https://deepseek.com',
    note: { zh: '国内性价比标杆，结构生物学知识扎实', en: 'Best value among CN providers; solid structural-biology knowledge' },
  },
  {
    id: 'qwen',
    displayName: '通义千问 Qwen', displayNameEn: 'Qwen (Alibaba Tongyi)',
    label: 'QW',
    category: 'cn',
    brand: '#6b4fd8',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    defaultModel: 'qwen-plus',
    models: [
      { id: 'qwen3-max', name: 'Qwen3 Max', contextWindow: 262144 },
      { id: 'qwen-plus', name: 'Qwen Plus', contextWindow: 131072 },
      { id: 'qwen-turbo', name: 'Qwen Turbo', contextWindow: 1000000 },
      { id: 'qwen-max', name: 'Qwen Max', contextWindow: 32768 },
    ],
    docsUrl: 'https://dashscope.console.aliyun.com/apiKey',
    website: 'https://tongyi.aliyun.com',
  },
  {
    id: 'moonshot',
    displayName: '月之暗面 Kimi', displayNameEn: 'Moonshot Kimi',
    label: 'KI',
    category: 'cn',
    brand: '#0e9c8f',
    baseURL: 'https://api.moonshot.cn/v1',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    defaultModel: 'kimi-k2-0905-preview',
    models: [
      { id: 'kimi-k2-0905-preview', name: 'Kimi K2', contextWindow: 131072 },
      { id: 'kimi-k2-turbo-preview', name: 'Kimi K2 Turbo', contextWindow: 131072 },
      { id: 'moonshot-v1-128k', name: 'Moonshot v1（128k）', contextWindow: 128000 },
    ],
    docsUrl: 'https://platform.moonshot.cn/console/api-keys',
    website: 'https://platform.moonshot.cn',
  },
  {
    id: 'zhipu',
    displayName: '智谱 GLM', displayNameEn: 'Zhipu GLM',
    label: 'ZP',
    category: 'cn',
    brand: '#2f56d9',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'ZHIPU_API_KEY',
    defaultModel: 'glm-4.5',
    models: [
      { id: 'glm-4.5', name: 'GLM-4.5', contextWindow: 128000 },
      { id: 'glm-4.5-air', name: 'GLM-4.5 Air', contextWindow: 128000 },
      { id: 'glm-4-plus', name: 'GLM-4 Plus', contextWindow: 128000 },
      { id: 'glm-4-flash', name: 'GLM-4 Flash（免费）', contextWindow: 128000 },
    ],
    docsUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    website: 'https://bigmodel.cn',
  },
  {
    id: 'doubao',
    displayName: '火山方舟 豆包', displayNameEn: 'Volcano Ark Doubao',
    label: 'DB',
    category: 'cn',
    brand: '#1f6ff0',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyEnv: 'ARK_API_KEY',
    defaultModel: 'doubao-seed-1-6-250615',
    models: [
      { id: 'doubao-seed-1-6-250615', name: 'Doubao Seed 1.6', contextWindow: 256000 },
      { id: 'doubao-1-5-pro-32k-250115', name: 'Doubao 1.5 Pro', contextWindow: 32000 },
      { id: 'doubao-1-5-lite-32k-250115', name: 'Doubao 1.5 Lite', contextWindow: 32000 },
    ],
    docsUrl: 'https://console.volcengine.com/ark',
    website: 'https://www.volcengine.com/product/doubao',
    note: { zh: '字节系；新用户每模型有免费额度', en: 'ByteDance; free per-model quota for new users' },
  },
  {
    id: 'minimax',
    displayName: 'MiniMax',
    label: 'MX',
    category: 'cn',
    brand: '#e0425f',
    baseURL: 'https://api.minimaxi.com/v1',
    apiKeyEnv: 'MINIMAX_API_KEY',
    defaultModel: 'MiniMax-M1',
    models: [
      { id: 'MiniMax-M1', name: 'MiniMax M1', contextWindow: 1000000 },
      { id: 'MiniMax-Text-01', name: 'MiniMax Text 01', contextWindow: 1000000 },
      { id: 'abab6.5s-chat', name: 'abab 6.5s', contextWindow: 245760 },
    ],
    docsUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    website: 'https://www.minimaxi.com',
  },
  {
    id: 'hunyuan',
    displayName: '腾讯混元', displayNameEn: 'Tencent Hunyuan',
    label: 'HY',
    category: 'cn',
    brand: '#1a52c4',
    baseURL: 'https://api.hunyuan.cloud.tencent.com/v1',
    apiKeyEnv: 'HUNYUAN_API_KEY',
    defaultModel: 'hunyuan-turbos-latest',
    models: [
      { id: 'hunyuan-turbos-latest', name: 'Hunyuan Turbos', contextWindow: 28000 },
      { id: 'hunyuan-t1-latest', name: 'Hunyuan T1（推理）', contextWindow: 28000 },
      { id: 'hunyuan-standard', name: 'Hunyuan Standard', contextWindow: 28000 },
    ],
    docsUrl: 'https://console.cloud.tencent.com/hunyuan/api-key',
    website: 'https://cloud.tencent.com/product/hunyuan',
  },
  {
    id: 'baichuan',
    displayName: '百川智能', displayNameEn: 'Baichuan',
    label: 'BC',
    category: 'cn',
    brand: '#e5623a',
    baseURL: 'https://api.baichuan-ai.com/v1',
    apiKeyEnv: 'BAICHUAN_API_KEY',
    defaultModel: 'Baichuan4-Turbo',
    models: [
      { id: 'Baichuan4-Turbo', name: 'Baichuan4 Turbo', contextWindow: 32768 },
      { id: 'Baichuan4', name: 'Baichuan4', contextWindow: 32768 },
      { id: 'Baichuan4-Air', name: 'Baichuan4 Air', contextWindow: 32768 },
    ],
    docsUrl: 'https://platform.baichuan-ai.com/console/apikey',
    website: 'https://www.baichuan-ai.com',
  },
  {
    id: 'stepfun',
    displayName: '阶跃星辰', displayNameEn: 'StepFun',
    label: 'SF',
    category: 'cn',
    brand: '#dd4a41',
    baseURL: 'https://api.stepfun.com/v1',
    apiKeyEnv: 'STEPFUN_API_KEY',
    defaultModel: 'step-2-16k',
    models: [
      { id: 'step-2-16k', name: 'Step-2 16k', contextWindow: 16384 },
      { id: 'step-2-mini', name: 'Step-2 Mini', contextWindow: 8192 },
      { id: 'step-1v-8k', name: 'Step-1V（视觉）', contextWindow: 8192 },
    ],
    docsUrl: 'https://platform.stepfun.com/interface-key',
    website: 'https://www.stepfun.com',
  },
  {
    id: 'lingyi',
    displayName: '零一万物 Yi', displayNameEn: '01.AI Yi',
    label: 'YI',
    category: 'cn',
    brand: '#2c3138',
    baseURL: 'https://api.lingyiwanwu.com/v1',
    apiKeyEnv: 'LINGYI_API_KEY',
    defaultModel: 'yi-lightning',
    models: [
      { id: 'yi-lightning', name: 'Yi Lightning', contextWindow: 16384 },
      { id: 'yi-large', name: 'Yi Large', contextWindow: 32768 },
      { id: 'yi-medium', name: 'Yi Medium', contextWindow: 16384 },
    ],
    docsUrl: 'https://platform.lingyiwanwu.com/apikeys',
    website: 'https://www.lingyiwanwu.com',
  },
  {
    id: 'baidu',
    displayName: '百度千帆', displayNameEn: 'Baidu Qianfan',
    label: 'QF',
    category: 'cn',
    brand: '#2736c4',
    baseURL: 'https://qianfan.baidubce.com/v2',
    apiKeyEnv: 'QIANFAN_API_KEY',
    defaultModel: 'ernie-4.5-turbo-128k',
    models: [
      { id: 'ernie-4.5-turbo-128k', name: 'ERNIE 4.5 Turbo', contextWindow: 128000 },
      { id: 'ernie-4.0-8k-latest', name: 'ERNIE 4.0', contextWindow: 8000 },
      { id: 'deepseek-v3', name: 'DeepSeek V3（千帆托管）', contextWindow: 64000 },
    ],
    docsUrl: 'https://console.bce.baidu.com/iam/#/iam/apikey/list',
    website: 'https://cloud.baidu.com/product/wentinxingchen',
  },
  {
    id: 'spark',
    displayName: '讯飞星火', displayNameEn: 'iFlytek Spark',
    label: 'SP',
    category: 'cn',
    brand: '#1266d8',
    baseURL: 'https://spark-api-open.xf-yun.com/v1',
    apiKeyEnv: 'SPARK_API_KEY',
    defaultModel: '4.0Ultra',
    models: [
      { id: '4.0Ultra', name: '星火 4.0 Ultra', contextWindow: 8000 },
      { id: 'generalv3.5', name: '星火 V3.5', contextWindow: 8000 },
      { id: 'generalv3', name: '星火 V3', contextWindow: 8000 },
    ],
    docsUrl: 'https://console.xfyun.cn/services/bm4',
    website: 'https://xinghuo.xfyun.cn',
  },
  {
    id: 'modelscope',
    displayName: '魔搭 ModelScope', displayNameEn: 'ModelScope',
    label: 'MS',
    category: 'cn',
    brand: '#6d4ae0',
    baseURL: 'https://api-inference.modelscope.cn/v1',
    apiKeyEnv: 'MODELSCOPE_API_KEY',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3', contextWindow: 64000 },
      { id: 'Qwen/Qwen2.5-72B-Instruct', name: 'Qwen2.5 72B', contextWindow: 32768 },
      { id: 'ZhipuAI/glm-4-9b-chat', name: 'GLM-4 9B（免费）', contextWindow: 128000 },
    ],
    docsUrl: 'https://modelscope.cn/my/myaccesstoken',
    website: 'https://modelscope.cn',
    note: { zh: '阿里达摩院开源社区，多数开源模型免费推理额度', en: 'Alibaba DAMO open-source community; free inference quota for most open models' },
  },
  {
    id: 'gitee',
    displayName: 'Gitee AI',
    label: 'GT',
    category: 'cn',
    brand: '#c3272b',
    baseURL: 'https://ai.gitee.com/v1',
    apiKeyEnv: 'GITEE_API_KEY',
    defaultModel: 'DeepSeek-R1-Distill-Qwen-32B',
    models: [
      { id: 'DeepSeek-R1-Distill-Qwen-32B', name: 'DeepSeek R1 蒸馏 32B', contextWindow: 32768 },
      { id: 'Qwen2.5-72B-Instruct', name: 'Qwen2.5 72B', contextWindow: 32768 },
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3', contextWindow: 64000 },
    ],
    docsUrl: 'https://ai.gitee.com/dashboard/settings/tokens',
    website: 'https://ai.gitee.com',
    note: { zh: '开源中国出品，大量模型免费调用', en: 'By OSChina; many models free to call' },
  },
  // ———— 聚合网关 ————
  {
    id: 'openrouter',
    displayName: 'OpenRouter',
    label: 'OR',
    category: 'aggregator',
    brand: '#6165d8',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    defaultModel: 'deepseek/deepseek-chat',
    models: [
      { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', contextWindow: 1000000 },
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', contextWindow: 128000 },
      { id: 'deepseek/deepseek-chat', name: 'DeepSeek V3', contextWindow: 64000 },
      { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextWindow: 1048576 },
      { id: 'qwen/qwen3-coder', name: 'Qwen3 Coder', contextWindow: 262144 },
    ],
    docsUrl: 'https://openrouter.ai/keys',
    website: 'https://openrouter.ai',
    note: { zh: '一个 Key 聚合全主流模型（含免费款 :free）', en: 'One key aggregates all mainstream models (including :free variants)' },
  },
  {
    id: 'siliconflow',
    displayName: '硅基流动 SiliconFlow', displayNameEn: 'SiliconFlow',
    label: 'SI',
    category: 'aggregator',
    brand: '#2749d0',
    baseURL: 'https://api.siliconflow.cn/v1',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3', contextWindow: 64000 },
      { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1', contextWindow: 64000 },
      { id: 'Qwen/Qwen3-235B-A22B-Instruct', name: 'Qwen3 235B A22B', contextWindow: 32768 },
      { id: 'THUDM/GLM-4-9B-0414-Chat', name: 'GLM-4 9B（免费）', contextWindow: 128000 },
    ],
    docsUrl: 'https://cloud.siliconflow.cn/account/ak',
    website: 'https://siliconflow.cn',
    note: { zh: '聚合国内主流开源模型，注册送额度', en: 'Aggregates mainstream CN open-source models; signup bonus credits' },
  },
  // ———— 本地推理 ————
  {
    id: 'ollama',
    displayName: 'Ollama（本地）', displayNameEn: 'Ollama (local)',
    label: 'OL',
    category: 'local',
    brand: '#2b2b2e',
    baseURL: 'http://localhost:11434/v1',
    apiKeyEnv: 'OLLAMA_API_KEY',
    defaultModel: '',
    models: [],
    docsUrl: 'https://ollama.com',
    website: 'https://ollama.com',
    note: { zh: '本机运行 Ollama 后可用；API Key 随意填（如 ollama）。模型列表自动检测', en: 'Available once Ollama runs locally; fill in any API Key (e.g. ollama). Model list auto-detected' },
  },
  {
    id: 'lmstudio',
    displayName: 'LM Studio（本地）', displayNameEn: 'LM Studio (local)',
    label: 'LM',
    category: 'local',
    brand: '#0f6f6b',
    baseURL: 'http://localhost:1234/v1',
    apiKeyEnv: 'LMSTUDIO_API_KEY',
    defaultModel: '',
    models: [],
    docsUrl: 'https://lmstudio.ai',
    website: 'https://lmstudio.ai',
    note: { zh: '本地桌面版；API Key 随意填。模型列表自动检测', en: 'Local desktop app; fill in any API Key. Model list auto-detected' },
  },
  // ———— 自定义 ————
  {
    id: 'custom',
    displayName: '自定义兼容端点', displayNameEn: 'Custom compatible endpoint',
    label: '⌘',
    category: 'custom',
    brand: '#6f6f76',
    baseURL: '',
    apiKeyEnv: 'CUSTOM_LLM_API_KEY',
    defaultModel: '',
    models: [],
    docsUrl: '',
    website: '',
    note: { zh: '任意兼容 /chat/completions 的网关（vLLM / one-api / 内网代理等）', en: 'Any /chat/completions-compatible gateway (vLLM / one-api / intranet proxy, etc.)' },
  },
]

export function getProviderProfile(id: string): ProviderProfile | undefined {
  return PROVIDER_CATALOG.find(p => p.id === id)
}

// ———— 凭据存储（文件落盘 + mtime 失效缓存） ————

/** /models 探测到的模型条目 */
export interface DiscoveredModel {
  id: string
  ownedBy?: string
  contextLength?: number
  kind?: 'chat' | 'embedding' | 'image' | 'audio' | 'video' | 'other'
}

export interface ProviderConfig {
  apiKey?: string
  baseURL?: string
  defaultModel?: string
  /** 可选视觉专用模型：仅在携带视口截图（capture_viewport）的轮次自动切换路由，平时工具调度仍用 defaultModel */
  visionModel?: string
  /** 流式/非流式补全超时（毫秒，5s-600s）：缺省按模型分档（推理类 120s / 常规 60s） */
  timeoutMs?: number
  /** 最近一次 /models 探测结果（前端合并目录展示） */
  discoveredModels?: DiscoveredModel[]
}

interface StoreShape {
  configs: Record<string, ProviderConfig>
  default: string
}

const STORE_DIR = process.env.MOLVISION_DATA_DIR?.trim()
  ? resolve(process.env.MOLVISION_DATA_DIR.trim())
  : resolve(process.cwd(), '.molvision')
const STORE_FILE = resolve(STORE_DIR, 'agent-providers.json')

let cache: StoreShape | null = null
let cacheMtime = 0

const DEFAULT_STORE: StoreShape = { configs: {}, default: 'zai' }

function loadStore(): StoreShape {
  try {
    if (!existsSync(STORE_FILE)) return DEFAULT_STORE
    const stat = statSync(STORE_FILE)
    if (cache && stat.mtimeMs === cacheMtime) return cache
    const raw = JSON.parse(readFileSync(STORE_FILE, 'utf-8')) as Partial<StoreShape>
    cache = {
      configs: raw.configs && typeof raw.configs === 'object' ? raw.configs : {},
      default: typeof raw.default === 'string' && getProviderProfile(raw.default) ? raw.default : 'zai',
    }
    cacheMtime = stat.mtimeMs
    return cache
  } catch {
    return DEFAULT_STORE
  }
}

function saveStore(next: StoreShape): boolean {
  // 原子写 + 唯一临时文件名：避免并发写盘互相覆盖 .tmp 导致 renameSync ENOENT
  const tmp = `${STORE_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    if (!existsSync(STORE_DIR)) mkdirSync(STORE_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf-8', mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* 最佳努力 */ }
    renameSync(tmp, STORE_FILE)
    cache = next
    cacheMtime = statSync(STORE_FILE).mtimeMs
    return true
  } catch (err) {
    try { if (existsSync(tmp)) rmSync(tmp) } catch { /* 最佳努力 */ }
    console.error('[providers] saveStore failed:', err)
    return false
  }
}

/** 解析生效 API Key：存储优先，环境变量回退 */
export function resolveApiKey(id: string): string | undefined {
  const profile = getProviderProfile(id)
  if (!profile) return undefined
  const conf = loadStore().configs[id]
  return conf?.apiKey?.trim() || process.env[profile.apiKeyEnv]?.trim() || undefined
}

/** 解析生效 Base URL：存储覆盖优先，目录默认回退 */
export function resolveBaseURL(id: string): string | undefined {
  const profile = getProviderProfile(id)
  if (!profile) return undefined
  const conf = loadStore().configs[id]
  return conf?.baseURL?.trim() || profile.baseURL || undefined
}

/** 解析生效模型：存储覆盖优先，目录默认回退 */
export function resolveModel(id: string): string | undefined {
  const profile = getProviderProfile(id)
  if (!profile) return undefined
  const conf = loadStore().configs[id]
  return conf?.defaultModel?.trim() || profile.defaultModel || undefined
}

/** Base URL 安全校验：仅允许 http(s)、拒绝 userinfo/畸形 URL（收敛 SSRF 反射面）。
 *  本地单机工具语义：环回/私网地址放行（mock-llm 联调等合法场景）；
 *  多用户部署前请设置 MOLVISION_API_TOKEN 开启 API 鉴权（见 src/proxy.ts，Next 16 约定）。 */
export function sanitizeBaseURL(raw: string): { ok: true; url: string } | { ok: false; zh: string; en: string } {
  const s = raw.trim()
  if (!s) return { ok: false, zh: 'Base URL 为空', en: 'Base URL is empty' }
  if (!/^https?:\/\//i.test(s)) return { ok: false, zh: 'Base URL 必须以 http:// 或 https:// 开头', en: 'Base URL must start with http:// or https://' }
  let u: URL
  try { u = new URL(s) } catch { return { ok: false, zh: 'Base URL 不是合法 URL', en: 'Base URL is not a valid URL' } }
  if (u.username || u.password) return { ok: false, zh: 'Base URL 不允许携带 userinfo（user:pass@host）', en: 'Base URL must not contain userinfo (user:pass@host)' }
  if (!u.hostname || /\s/.test(u.hostname)) return { ok: false, zh: 'Base URL 主机名无效', en: 'Base URL hostname is invalid' }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  // 拦截云元数据 / 链路本地 / 未指定地址（防 IMDS SSRF 攻击）
  if (
    host === 'metadata.google.internal'
    || host === 'metadata'
    || host === '0.0.0.0'
    || host === '::'
    || host.startsWith('169.254.')
    || host.startsWith('fe80:')
    || host.startsWith('fc00:')
    || host.startsWith('fd00:ec2:')
    || host.startsWith('::ffff:169.254.')
    || host.startsWith('::ffff:0.')
    || host.startsWith('0.')
  ) {
    return { ok: false, zh: 'Base URL 命中受限元数据或链路本地地址，已拦截', en: 'Base URL targets a restricted link-local or cloud metadata host' }
  }
  // 规范化：丢弃 query/hash，去除尾部多余斜杠（拼接 /chat/completions 语义不变）
  return { ok: true, url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}` }
}

/** 推理/思考类模型生成更长——超时默认分档（ProviderConfig.timeoutMs 可显式覆盖） */
function defaultTimeoutForModel(modelId: string): number {
  const s = modelId.toLowerCase()
  if (/\bo[134]\b|\br1\b|thinking|reasoner|deepseek-r|deepseek-v4|qwq|extended-thinking|glm-4\.[5-9]/.test(s)) return 120_000
  return 60_000
}

/** 解析生效补全超时（毫秒）：显式配置（5s-600s 合法窗）> 模型分档默认 */
export function resolveTimeoutMs(providerId: string): number {
  const raw = loadStore().configs[providerId]?.timeoutMs
  const explicit = typeof raw === 'number' && Number.isFinite(raw) && raw >= 5_000 && raw <= 600_000 ? raw : undefined
  return explicit ?? defaultTimeoutForModel(resolveModel(providerId) ?? '')
}

/** 当前默认供应商 id（zai 保底） */
export function getDefaultProviderId(): string {
  return loadStore().default
}

export function setDefaultProviderId(id: string): boolean {
  if (!getProviderProfile(id)) return false
  const store = loadStore()
  return saveStore({ ...store, default: id })
}

/** r99-f3：入库字段 clamp（trim 后截断，空串归 undefined）——超大字符串不再直接写盘。
 *  上限取真实 Key/URL/模型 ID 的宽松上界（apiKey 512 / baseURL 500 / defaultModel 200
 *  字符）；API 层 64KB 体积预检之外的服务端兜底，防未来新调用方绕过路由校验直写超长串 */
function clampStored(raw: string | undefined, max: number): string | undefined {
  const t = raw?.trim()
  return t ? t.slice(0, max) : undefined
}

export function setProviderConfig(id: string, patch: ProviderConfig): boolean {
  if (!getProviderProfile(id)) return false
  // baseURL 入库前防御性净化（API 层已先行校验并回 400；此处失败即拒绝保存，防未来新调用方绕过）
  if (patch.baseURL !== undefined && patch.baseURL.trim() !== '') {
    const san = sanitizeBaseURL(patch.baseURL)
    if (!san.ok) return false
    patch = { ...patch, baseURL: san.url }
  }
  const store = loadStore()
  const prev = store.configs[id] ?? {}
  // timeoutMs 钳制到合法窗（非数值/越界 → 清除，回落模型分档默认）
  const t = typeof patch.timeoutMs === 'number' && Number.isFinite(patch.timeoutMs) ? Math.round(patch.timeoutMs) : undefined
  const timeoutMs = t !== undefined && t >= 5_000 && t <= 600_000 ? t : undefined
  // apiKey 省略 = 保留原值；但若 baseURL 更换了不同 origin 且未显式传入新 apiKey，则清空旧密钥防外泄
  const prevOrigin = (() => {
    const u = prev.baseURL || getProviderProfile(id)?.baseURL
    try { return u ? new URL(u).origin : null } catch { return null }
  })()
  const nextBaseURL = clampStored(patch.baseURL ?? prev.baseURL, 500)
  const nextOrigin = (() => {
    const u = nextBaseURL || getProviderProfile(id)?.baseURL
    try { return u ? new URL(u).origin : null } catch { return null }
  })()
  const originChanged = Boolean(patch.baseURL !== undefined && prevOrigin && nextOrigin && prevOrigin !== nextOrigin)
  const next: ProviderConfig = {
    ...prev,
    ...patch,
    // r99-f3：clamp 兜底（含 prev 来源——旧存量超长串在下一次任意保存时一并收敛）
    apiKey: clampStored(patch.apiKey === undefined ? (originChanged ? undefined : prev.apiKey) : patch.apiKey, 512),
    baseURL: nextBaseURL,
    defaultModel: clampStored(patch.defaultModel ?? prev.defaultModel, 200),
    visionModel: clampStored(patch.visionModel === undefined ? prev.visionModel : patch.visionModel, 200),
    timeoutMs: patch.timeoutMs === undefined ? prev.timeoutMs : timeoutMs,
    discoveredModels: patch.discoveredModels === undefined ? prev.discoveredModels : patch.discoveredModels,
  }
  return saveStore({ ...store, configs: { ...store.configs, [id]: next } })
}

export function deleteProviderConfig(id: string): boolean {
  if (id === 'zai') return false // 内置通道不可删
  const store = loadStore()
  if (!(id in store.configs)) return true
  const configs = { ...store.configs }
  delete configs[id]
  return saveStore({ configs, default: store.default === id ? 'zai' : store.default })
}

// ———— 供应商状态（供 GET 返回；Key 掩码，永不回明文） ————

export interface AvailableModel {
  id: string
  name: string
  contextWindow?: number
  ownedBy?: string
  kind?: string
  /** 来源：catalog 目录静态 | probe /models 探测 */
  source: 'catalog' | 'probe'
}

export interface ProviderStatus extends ProviderProfile {
  hasApiKey: boolean
  hasBaseURLOverride: boolean
  effectiveModel: string
  /** 可选视觉专用模型（仅在携带截图轮次自动路由） */
  visionModel?: string
  isDefault: boolean
  maskedKey: string | null
  envKeySource: boolean
  /** 目录模型 + 探测模型（去重合并，探测优先） */
  availableModels: AvailableModel[]
  /** 当前生效请求超时（毫秒）：显式配置 > 模型分档默认（推理类 120s / 常规 60s） */
  effectiveTimeoutMs: number
}

/** 目录 + 探测合并（同 id 探测版优先，保留目录命名） */
function mergeAvailableModels(profile: ProviderProfile, discovered?: DiscoveredModel[]): AvailableModel[] {
  const out: AvailableModel[] = profile.models.map(m => ({
    id: m.id, name: m.name, contextWindow: m.contextWindow, source: 'catalog',
  }))
  if (!discovered?.length) return out
  const seen = new Set(out.map(m => m.id))
  for (const d of discovered) {
    if (!d.id) continue
    if (seen.has(d.id)) continue
    seen.add(d.id)
    out.push({
      id: d.id,
      name: d.id,
      contextWindow: d.contextLength,
      ownedBy: d.ownedBy,
      kind: d.kind,
      source: 'probe',
    })
  }
  return out
}

export function listProviderStatus(): ProviderStatus[] {
  const store = loadStore()
  return PROVIDER_CATALOG.map(p => {
    const conf = store.configs[p.id]
    const envKey = !conf?.apiKey && !!process.env[p.apiKeyEnv]?.trim()
    const key = conf?.apiKey?.trim() || process.env[p.apiKeyEnv]?.trim() || ''
    return {
      ...p,
      hasApiKey: p.id === 'zai' || !!key,
      hasBaseURLOverride: !!(conf?.baseURL?.trim() && conf.baseURL.trim() !== p.baseURL),
      effectiveModel: conf?.defaultModel?.trim() || p.defaultModel,
      ...(conf?.visionModel?.trim() ? { visionModel: conf.visionModel.trim() } : {}),
      isDefault: store.default === p.id,
      // r99-main：短 key（≤8，本地网关常见）掩码即全文回显——全遮
      maskedKey: key ? (key.length <= 8 ? '••••' : `${key.slice(0, 4)}…${key.slice(-4)}`) : null,
      envKeySource: envKey,
      availableModels: mergeAvailableModels(p, conf?.discoveredModels),
      effectiveTimeoutMs: resolveTimeoutMs(p.id),
    }
  })
}

// ———— /models 探测规范化（供 API 路由使用） ————

/** 按模型 id 粗分用途（前端默认只显示 chat 类） */
export function classifyModelKind(id: string): DiscoveredModel['kind'] {
  const s = id.toLowerCase()
  if (/embed|bge-|gte-|jina-|rerank|retriev|conan|text-embedding/.test(s)) return 'embedding'
  if (/dall-e|image|flux|sdxl|stable-diff|cogview|wanx|seedream|ideogram|recraft/.test(s)) return 'image'
  if (/tts|whisper|audio|speech|cosyvoice|f5-tts|voice|speech/.test(s)) return 'audio'
  if (/video|cogvideo|wan2|vidu|kling|seaweed|hailuo|ltx|animatediff/.test(s)) return 'video'
  if (/moderation|guard|shield|safety/.test(s)) return 'other'
  return 'chat'
}

/** 解析各家 /models 响应 → 统一 DiscoveredModel[]（chat 优先、字母序） */
export function normalizeModelsResponse(raw: unknown): DiscoveredModel[] {
  const out: DiscoveredModel[] = []
  const push = (id: unknown, ownedBy?: unknown, ctx?: unknown) => {
    if (typeof id !== 'string' || !id.trim()) return
    const contextLength = typeof ctx === 'number' && ctx > 0 ? ctx : undefined
    out.push({
      id: id.trim(),
      ownedBy: typeof ownedBy === 'string' && ownedBy ? ownedBy : undefined,
      contextLength,
      kind: classifyModelKind(id),
    })
  }
  // 形态 1（OpenAI 标准）：{ object:"list", data:[{ id, owned_by, context_length? }] }
  // 形态 2（Anthropic）：{ data:[{ type:"model", id, display_name }] }
  // 形态 3（Ollama tags）：{ models:[{ name }] }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    const arr = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : Array.isArray(raw) ? raw : null
    if (arr) {
      for (const item of arr) {
        if (typeof item === 'string') { push(item); continue }
        if (item && typeof item === 'object') {
          const m = item as Record<string, unknown>
          push(m.id ?? m.name ?? m.model, m.owned_by ?? m.ownedBy ?? m.owner, m.context_length ?? m.max_model_len ?? m.max_tokens ?? m.contextWindow)
        }
      }
    }
  }
  // 去重
  const seen = new Set<string>()
  const uniq = out.filter(m => (seen.has(m.id) ? false : (seen.add(m.id), true)))
  // chat 优先，其次字母序
  const order: Record<string, number> = { chat: 0, embedding: 1, image: 2, audio: 3, video: 4, other: 5 }
  return uniq.sort((a, b) => (order[a.kind ?? 'chat'] - order[b.kind ?? 'chat']) || a.id.localeCompare(b.id))
}

// ———— OpenAI 兼容直连（对话补全；SSE 流式与整段两种形态） ————

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 判断是否应走 Anthropic 原生 /v1/messages 协议 */
function isAnthropicNative(providerId: string, baseURL: string): boolean {
  return providerId === 'anthropic' && !/\/openai(\/|$)/i.test(baseURL)
}

/** 提取非 2xx 上游错误摘要：流式限长读取 4KB，仅抽取 JSON error.message，拒绝把 HTML/原始敏感体透传客户端 */async function formatUpstreamError(providerId: string, res: Response, locale: Locale): Promise<Error> {
  let detail = ''
  try {
    const capped = await readResponseCapped(res, 4096)
    const raw = capped.ok ? capped.text : ''
    if (raw && !raw.trimStart().startsWith('<')) {
      const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown }
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : ''
      if (msg) detail = msg.trim().slice(0, 180)
    }
  } catch { /* 非 JSON 或已断流，仅报状态码 */ }
  return new Error(detail
    ? bt(locale, `${providerId} HTTP ${res.status}：${detail}`, `${providerId} HTTP ${res.status}: ${detail}`)
    : bt(locale, `${providerId} HTTP ${res.status}（上游返回异常状态）`, `${providerId} HTTP ${res.status} (upstream returned an error status)`))
}

/** OpenAI 消息格式 → Anthropic /v1/messages 负载转换（支持文本与 base64 图片） */function toAnthropicBody(
  model: string,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string | ContentPart[] }>,
  stream: boolean,
): Record<string, unknown> {
  const sysParts: string[] = []
  const conv: Array<{ role: 'user' | 'assistant'; content: string | Record<string, unknown>[] }> = []
  for (const m of messages) {
    if (m.role === 'system') {
      if (typeof m.content === 'string' && m.content.trim()) sysParts.push(m.content)
      continue
    }
    if (typeof m.content === 'string') {
      conv.push({ role: m.role, content: m.content })
    } else {
      const blocks: Record<string, unknown>[] = []
      for (const p of m.content) {
        if (p.type === 'text') {
          blocks.push({ type: 'text', text: p.text })
        } else if (p.type === 'image_url') {
          const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/i.exec(p.image_url.url)
          if (match) {
            blocks.push({ type: 'image', source: { type: 'base64', media_type: match[1].toLowerCase(), data: match[2] } })
          }
        }
      }
      conv.push({ role: m.role, content: blocks })
    }
  }
  return {
    model,
    max_tokens: 4096,
    temperature: 0.3,
    stream,
    ...(sysParts.length ? { system: sysParts.join('\n\n') } : {}),
    messages: conv,
  }
}

/** 直连补全（非流式）：返回完整文本 */
export async function chatCompletionOnce(
  providerId: string,
  messages: ChatMessage[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const { baseURL, headers, model, locale, defaultTimeout } = await prepareRequest(providerId)
  const controller = new AbortController()
  if (opts.signal?.aborted) controller.abort()
  const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), opts.timeoutMs ?? defaultTimeout)
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener('abort', onAbort)
  try {
    const anthropic = isAnthropicNative(providerId, baseURL)
    const url = anthropic ? `${baseURL}/messages` : `${baseURL}/chat/completions`
    const payload = anthropic ? toAnthropicBody(model, messages, false) : { model, messages, stream: false, temperature: 0.3 }
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    if (!res.ok) throw await formatUpstreamError(providerId, res, locale)
    if (anthropic) {
      const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> }
      return (data.content ?? []).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    return data.choices?.[0]?.message?.content ?? ''
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

/** 直连补全（SSE 流式）：onDelta 收增量，返回完整文本；signal 中止（客户端取消 / 超时兜底） */
export async function chatCompletionStream(
  providerId: string,
  messages: ChatMessage[],
  opts: { onDelta?: (piece: string) => void; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const { baseURL, headers, model, locale, defaultTimeout } = await prepareRequest(providerId)
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? defaultTimeout)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal
  const anthropic = isAnthropicNative(providerId, baseURL)
  const url = anthropic ? `${baseURL}/messages` : `${baseURL}/chat/completions`
  const payload = anthropic ? toAnthropicBody(model, messages, true) : { model, messages, stream: true, temperature: 0.3 }
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(payload),
    signal,
  })
  if (!res.ok) throw await formatUpstreamError(providerId, res, locale)
  if (!res.body) throw new Error(bt(locale, `${providerId} 无响应体`, `${providerId} returned no response body`))
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let full = ''
  const drainEvent = (ev: string) => {
    for (const line of ev.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (!raw || raw === '[DONE]') continue
      try {
        if (anthropic) {
          const j = JSON.parse(raw) as { type?: string; delta?: { type?: string; text?: string } }
          const piece = j.type === 'content_block_delta' && j.delta?.type === 'text_delta' ? (j.delta.text ?? '') : ''
          if (piece) { full += piece; opts.onDelta?.(piece) }
        } else {
          const j = JSON.parse(raw) as { choices?: { delta?: { content?: string }; message?: { content?: string } }[] }
          const piece = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content ?? ''
          if (piece) { full += piece; opts.onDelta?.(piece) }
        }
      } catch { /* 不可解析分片跳过 */ }
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const events = buf.split(/\r?\n\r?\n/)
      buf = events.pop() ?? ''
      for (const ev of events) drainEvent(ev)
    }
    // 终局 flush：刷新多字节尾段并消费无尾空行的最后一个事件
    buf += decoder.decode()
    if (buf.trim()) drainEvent(buf)
  } catch (e) {
    try { await reader.cancel() } catch { /* 已关闭 */ }
    throw e
  }
  return full
}

// ———— 视觉自查（VLM）供应商分派：多模态 OpenAI 兼容直连（zai 内置 SDK 通道由调用方兜底） ————

/** 多模态内容片（OpenAI 兼容视觉格式：文本段或图片 data URL 段；与 z-ai SDK VisionMessage 内容同构） */
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

/** 视觉消息：content 纯文本或多模态内容片数组 */
export interface VisionMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | ContentPart[]
}

/** 视觉能力模型判定（大小写不敏感；前后词边界防子串误伤——glm-4.6 不可被 4.6v 吞、mock-pro 不可被 vl 吞）：
 *  vl / vlm / vision / 4.6v / glm-4v / gpt-4o / gpt-4.1 / omni / gemini / claude / llava / qwen-vl /
 *  internvl / mock-vision / deepseek-v4（实测 antdigital 网关 deepseek-v4.1-flash-1214 接受 image_url）
 *  等视觉线命名惯例命中即认为可接受 image_url 多模态输入 */
const VISION_MODEL_RE = /(^|[^a-z0-9])(vl|vlm|vision|4\.[0-9]v|glm-?4v|gpt-4o|gpt-4\.1|omni|gemini|claude|llava|qwen-?vl|internvl|mock-vision|deepseek-v4)(?![a-z0-9])/i

/** 当前供应商是否具备视觉（多模态）能力。zai 内置通道恒 false——其视觉自查走专用
 *  SDK createVision（由 route 层兜底调用），不经 OpenAI 兼容直连分派 */
export function providerSupportsVision(providerId: string): boolean {
  if (providerId === 'zai') return false
  const model = resolveModel(providerId)
  return !!model && VISION_MODEL_RE.test(model)
}

/** 视觉自查（VLM）供应商分派：默认供应商模型具备视觉能力时走 OpenAI 兼容直连
 *  （多模态 content 数组原样透传；SDK 习惯的 assistant 首位消息转 system 位——与文本直连同款约定）。
 *  返回补全文本；fetch 异常 / 非 2xx → throw（调用方决定回退 ZAI 兜底）。
 *  无供应商 / 模型非视觉（含 zai 内置）→ 返回 null（调用方回退 ZAI SDK 视觉通道）。 */
export async function visionWithProvider(
  messages: VisionMessage[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
  const providerId = getDefaultProviderId()
  if (!providerSupportsVision(providerId)) return null
  const { baseURL, headers, model, locale, defaultTimeout } = await prepareRequest(providerId)
  // 超时/取消语义与 chatCompletionOnce 对齐：TimeoutError（上游故障，调用方可回退重试）
  // 与 AbortError（客户端取消）区分
  const controller = new AbortController()
  if (opts.signal?.aborted) controller.abort()
  const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), opts.timeoutMs ?? defaultTimeout)
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener('abort', onAbort)
  try {
    const normalized = messages.map((m, i) => (i === 0 && m.role === 'assistant' ? { ...m, role: 'system' as const } : m))
    const anthropic = isAnthropicNative(providerId, baseURL)
    const url = anthropic ? `${baseURL}/messages` : `${baseURL}/chat/completions`
    const payload = anthropic ? toAnthropicBody(model, normalized, false) : { model, messages: normalized, stream: false, temperature: 0.3 }
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    if (!res.ok) throw await formatUpstreamError(providerId, res, locale)
    if (anthropic) {
      const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> }
      return (data.content ?? []).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    return data.choices?.[0]?.message?.content ?? ''
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

// ———— 原生 Tool Calling 流式代理（Pi/ReAct 多轮闭环共用，OpenAI 兼容 + Anthropic 原生 + ZAI） ————

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed }
  } catch {
    return { raw }
  }
}

function toOpenAiToolMessages(
  systemPrompt: string,
  messages: ProxyMessage[],
  supportsVision: boolean,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (systemPrompt.trim()) out.push({ role: 'system', content: systemPrompt })
  let pendingImages: string[] = []
  const flushImages = () => {
    if (!pendingImages.length) return
    const parts: ContentPart[] = [
      { type: 'text', text: '[Viewport screenshot captured by capture_viewport tool for visual inspection]' },
      ...pendingImages.map(url => ({ type: 'image_url' as const, image_url: { url } })),
    ]
    out.push({ role: 'user', content: parts })
    pendingImages = []
  }

  for (const m of messages) {
    if (m.role !== 'tool') flushImages()
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const item: Record<string, unknown> = { role: 'assistant', content: m.content || (m.toolCalls?.length ? null : '') }
      if (m.toolCalls?.length) {
        item.tool_calls = m.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
        }))
      }
      out.push(item)
    } else {
      const content = m.image && !supportsVision
        ? `${m.content}\n[Note: Active model is text-only, so the viewport image was omitted; rely on cameraDistance and settings metadata above.]`
        : m.content
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId,
        name: m.toolName,
        content,
      })
      if (m.image && supportsVision) pendingImages.push(m.image)
    }
  }
  flushImages()
  return out
}

function toAnthropicToolBody(
  model: string,
  systemPrompt: string,
  messages: ProxyMessage[],
  tools: ProxyToolDef[],
  supportsVision: boolean,
): Record<string, unknown> {
  const conv: Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> = []
  for (const m of messages) {
    if (m.role === 'user') {
      const prev = conv[conv.length - 1]
      const block = { type: 'text', text: m.content }
      if (prev && prev.role === 'user') prev.content.push(block)
      else conv.push({ role: 'user', content: [block] })
    } else if (m.role === 'assistant') {
      const blocks: Record<string, unknown>[] = []
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments ?? {} })
      }
      if (blocks.length) conv.push({ role: 'assistant', content: blocks })
    } else {
      let toolContent: string | Record<string, unknown>[] = m.content
      if (m.image && supportsVision) {
        const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/i.exec(m.image)
        if (match) {
          toolContent = [
            { type: 'text', text: m.content },
            { type: 'image', source: { type: 'base64', media_type: match[1].toLowerCase(), data: match[2] } },
          ]
        }
      }
      const block: Record<string, unknown> = {
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: toolContent,
        ...(m.isError ? { is_error: true } : {}),
      }
      const prev = conv[conv.length - 1]
      if (prev && prev.role === 'user') prev.content.push(block)
      else conv.push({ role: 'user', content: [block] })
    }
  }
  return {
    model,
    max_tokens: 4096,
    temperature: 0.2,
    stream: true,
    ...(systemPrompt.trim() ? {
      system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
    } : {}),
    ...(tools.length ? {
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    } : {}),
    messages: conv,
  }
}

/** 可被 AbortSignal 打断的等待（429/5xx 退避重试共用；中止/超时立即抛出，不拖到计时结束） */
function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abortErr = () => signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    if (signal.aborted) { reject(abortErr()); return }
    const onAbort = () => { clearTimeout(timer); reject(abortErr()) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Tool Calling 流式请求的瞬时失败重试次数（429 限流 / 5xx 网关繁忙） */
const TOOL_STREAM_MAX_RETRIES = 3

/** 原生 Tool Calling 流式补全（支持 OpenAI 兼容 / Anthropic 原生 / ZAI 内置，含多模态工具结果） */
export async function chatToolsStream(
  providerId: string,
  systemPrompt: string,
  messages: ProxyMessage[],
  tools: ProxyToolDef[],
  opts: {
    onEvent: (ev: ProxyStreamEvent) => void
    signal?: AbortSignal
    timeoutMs?: number
  },
): Promise<void> {
  const { baseURL, headers, model: baseModel, locale, defaultTimeout } = await prepareRequest(providerId)
  const hasImages = messages.some(m => m.role === 'tool' && Boolean(m.image))
  const visionOverride = hasImages ? loadStore().configs[providerId]?.visionModel?.trim() : undefined
  const model = visionOverride || baseModel
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? defaultTimeout)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal
  const anthropic = isAnthropicNative(providerId, baseURL)
  const supportsVision = Boolean(visionOverride) || providerSupportsVision(providerId)
  const url = anthropic ? `${baseURL}/messages` : `${baseURL}/chat/completions`
  const payload = anthropic
    ? toAnthropicToolBody(model, systemPrompt, messages, tools, supportsVision)
    : {
      model,
      messages: toOpenAiToolMessages(systemPrompt, messages, supportsVision),
      ...(tools.length ? {
        tools: tools.map(t => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
        tool_choice: 'auto',
      } : {}),
      stream: true,
      temperature: 0.2,
    }

  // 上游瞬时失败有限重试 + 指数退避（3s → 6s → 9s，受 signal 约束）：
  // 复合工作流一轮一次模型调用，几十秒内十几轮可触发网关 RPM 限流（实测 antdigital 15 RPM →
  // HTTP 429）或 509 service_busy；只在尚未向客户端发出任何流式事件前重试（非 2xx 响应体已读尽丢弃），
  // 不会产生重复文本或重复工具调用。非瞬时 4xx（Key 错/模型错/参数错）照旧立即失败。
  let res: Response | null = null
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(payload),
      signal,
    })
    if (res.ok) break
    const status = res.status
    const err = await formatUpstreamError(providerId, res, locale)
    const transient = status === 429 || (status >= 500 && status <= 599)
    if (transient && attempt < TOOL_STREAM_MAX_RETRIES) {
      await sleepWithSignal((attempt + 1) * 3000 + Math.floor(Math.random() * 400), signal)
      continue
    }
    throw err
  }
  if (!res.body) throw new Error(bt(locale, `${providerId} 无响应体`, `${providerId} returned no response body`))

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let emittedToolCalls = 0
  let promptTokens: number | undefined
  let completionTokens: number | undefined
  let totalTokens: number | undefined
  let cachedTokens: number | undefined

  // OpenAI 分片 tool_calls 累积表（按 index 聚拢）
  const oaTools = new Map<number, { id: string; name: string; args: string }>()
  // Anthropic 分片 tool_use 累积表（按 content_block index 聚拢）
  const anthTools = new Map<number, { id: string; name: string; args: string }>()
  // 流内错误载荷：部分网关用 HTTP 200 + SSE error 帧报告上游错误（如视觉模型拒绝图片 → 422）。
  // 旧版忽略该帧 → 整轮以「无内容」静默收尾，用户只看到空气泡；这里捕获后向上抛错。
  let upstreamStreamError: string | null = null

  const drainEvent = (ev: string) => {
    for (const line of ev.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (!raw || raw === '[DONE]') continue
      try {
        if (anthropic) {
          const j = JSON.parse(raw) as {
            type?: string
            index?: number
            message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number } }
            usage?: { output_tokens?: number }
            content_block?: { type?: string; id?: string; name?: string }
            delta?: { type?: string; text?: string; thinking?: string; partial_json?: string }
            error?: { message?: string } | string
          }
          if (j.type === 'error' || j.error) {
            const e = j.error
            upstreamStreamError = typeof e === 'string' ? e : (e?.message ?? JSON.stringify(e))
          }
          if (j.type === 'message_start' && j.message?.usage) {
            if (typeof j.message.usage.input_tokens === 'number') promptTokens = j.message.usage.input_tokens
            if (typeof j.message.usage.cache_read_input_tokens === 'number') cachedTokens = j.message.usage.cache_read_input_tokens
          } else if (j.type === 'message_delta' && typeof j.usage?.output_tokens === 'number') {
            completionTokens = j.usage.output_tokens
          } else if (j.type === 'content_block_start' && j.content_block?.type === 'tool_use' && typeof j.index === 'number') {
            anthTools.set(j.index, {
              id: j.content_block.id || `tc_${j.index}_${Date.now()}`,
              name: j.content_block.name || '',
              args: '',
            })
          } else if (j.type === 'content_block_delta') {
            if (j.delta?.type === 'thinking_delta' && j.delta.thinking) {
              opts.onEvent({ type: 'thinking_delta', delta: j.delta.thinking })
            } else if (j.delta?.type === 'text_delta' && j.delta.text) {
              opts.onEvent({ type: 'text_delta', delta: j.delta.text })
            } else if (j.delta?.type === 'input_json_delta' && typeof j.index === 'number' && j.delta.partial_json) {
              const entry = anthTools.get(j.index)
              if (entry) entry.args += j.delta.partial_json
            }
          } else if (j.type === 'content_block_stop' && typeof j.index === 'number') {
            const entry = anthTools.get(j.index)
            if (entry && entry.name) {
              emittedToolCalls++
              opts.onEvent({
                type: 'tool_call',
                call: { id: entry.id, name: entry.name, arguments: safeParseJsonObject(entry.args) },
              })
              anthTools.delete(j.index)
            }
          }
        } else {
          const j = JSON.parse(raw) as {
            usage?: {
              prompt_tokens?: number
              completion_tokens?: number
              total_tokens?: number
              prompt_tokens_details?: { cached_tokens?: number }
            }
            choices?: Array<{
              delta?: {
                content?: string | null
                reasoning_content?: string | null
                tool_calls?: Array<{
                  index?: number
                  id?: string
                  function?: { name?: string; arguments?: string }
                }>
              }
              message?: {
                content?: string | null
                reasoning_content?: string | null
                tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
              }
            }>
          }
          if (j.usage) {
            if (typeof j.usage.prompt_tokens === 'number') promptTokens = j.usage.prompt_tokens
            if (typeof j.usage.completion_tokens === 'number') completionTokens = j.usage.completion_tokens
            if (typeof j.usage.total_tokens === 'number') totalTokens = j.usage.total_tokens
            if (typeof j.usage.prompt_tokens_details?.cached_tokens === 'number') cachedTokens = j.usage.prompt_tokens_details.cached_tokens
          }
          // 流内错误帧（HTTP 200 + error 载荷）：记录后向上抛，避免静默空回复
          const errPayload = (j as { error?: { message?: string } | string }).error
          if (errPayload) {
            upstreamStreamError = typeof errPayload === 'string'
              ? errPayload
              : (errPayload.message ?? JSON.stringify(errPayload))
          }
          const choice = j.choices?.[0]
          const delta = choice?.delta
          if (delta?.reasoning_content) opts.onEvent({ type: 'thinking_delta', delta: delta.reasoning_content })
          if (delta?.content) opts.onEvent({ type: 'text_delta', delta: delta.content })
          if (Array.isArray(delta?.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === 'number' ? tc.index : 0
              const prev = oaTools.get(idx) ?? { id: `tc_${idx}_${Date.now()}`, name: '', args: '' }
              if (tc.id) prev.id = tc.id
              if (tc.function?.name) prev.name += tc.function.name
              if (tc.function?.arguments) prev.args += tc.function.arguments
              oaTools.set(idx, prev)
            }
          }
          // 兼容非流式整包回退形态
          if (!delta && choice?.message) {
            if (choice.message.reasoning_content) opts.onEvent({ type: 'thinking_delta', delta: choice.message.reasoning_content })
            if (choice.message.content) opts.onEvent({ type: 'text_delta', delta: choice.message.content })
            if (Array.isArray(choice.message.tool_calls)) {
              for (let idx = 0; idx < choice.message.tool_calls.length; idx++) {
                const tc = choice.message.tool_calls[idx]
                if (tc.function?.name) {
                  oaTools.set(idx, {
                    id: tc.id || `tc_${idx}_${Date.now()}`,
                    name: tc.function.name,
                    args: tc.function.arguments || '',
                  })
                }
              }
            }
          }
        }
      } catch { /* 跳过不可解析分片 */ }
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const events = buf.split(/\r?\n\r?\n/)
      buf = events.pop() ?? ''
      for (const ev of events) drainEvent(ev)
    }
    buf += decoder.decode()
    if (buf.trim()) drainEvent(buf)
  } catch (e) {
    try { await reader.cancel() } catch { /* 已关闭 */ }
    throw e
  }

  // 冲刷 OpenAI / 未闭合的 tool_calls
  if (upstreamStreamError) {
    throw new Error(`${model} 上游返回错误：${upstreamStreamError}`)
  }
  for (const [, tc] of [...oaTools.entries()].sort((a, b) => a[0] - b[0])) {
    if (!tc.name) continue
    emittedToolCalls++
    opts.onEvent({
      type: 'tool_call',
      call: { id: tc.id, name: tc.name, arguments: safeParseJsonObject(tc.args) },
    })
  }
  for (const [, tc] of [...anthTools.entries()].sort((a, b) => a[0] - b[0])) {
    if (!tc.name) continue
    emittedToolCalls++
    opts.onEvent({
      type: 'tool_call',
      call: { id: tc.id, name: tc.name, arguments: safeParseJsonObject(tc.args) },
    })
  }

  const computedTotal = totalTokens ?? (promptTokens !== undefined || completionTokens !== undefined ? (promptTokens ?? 0) + (completionTokens ?? 0) : undefined)
  const hasUsage = promptTokens !== undefined || completionTokens !== undefined || computedTotal !== undefined || cachedTokens !== undefined
  opts.onEvent({
    type: 'done',
    stopReason: emittedToolCalls > 0 ? 'tool_use' : 'stop',
    provider: providerId,
    model,
    ...(hasUsage ? { usage: { promptTokens, completionTokens, totalTokens: computedTotal, cachedTokens } } : {}),
  })
}

/** 组装认证请求头 + 校验配置完备（async：错误文案需请求级 locale） */
async function prepareRequest(providerId: string): Promise<{ baseURL: string; apiKey: string; headers: Record<string, string>; model: string; locale: Locale; defaultTimeout: number }> {
  const locale = await reqLocale()
  const profile = getProviderProfile(providerId)
  if (!profile) throw new Error(bt(locale, `未知供应商：${providerId}`, `Unknown provider: ${providerId}`))
  const baseURLRaw = resolveBaseURL(providerId)
  if (!baseURLRaw) throw new Error(bt(locale, `供应商 ${profile.displayName} 未配置 Base URL`, `Provider ${profile.displayNameEn ?? profile.displayName} has no Base URL configured`))
  // 运行面二次卡点：历史脏数据/环境变量注入的非常规 URL 在出站前拦截
  const san = sanitizeBaseURL(baseURLRaw)
  if (!san.ok) throw new Error(bt(locale, `Base URL 无效：${san.zh}`, `Invalid Base URL: ${san.en}`))
  const baseURL = san.url
  const apiKey = resolveApiKey(providerId)
  if (!apiKey) throw new Error(bt(locale, `供应商 ${profile.displayName} 未配置 API Key（设置页或环境变量 ${profile.apiKeyEnv}）`, `Provider ${profile.displayNameEn ?? profile.displayName} has no API Key configured (settings page or env var ${profile.apiKeyEnv})`))
  const model = resolveModel(providerId)
  if (!model) throw new Error(bt(locale, `供应商 ${profile.displayName} 未配置模型`, `Provider ${profile.displayNameEn ?? profile.displayName} has no model configured`))
  const headers: Record<string, string> = {
    [profile.authHeader ?? 'Authorization']: `${profile.authPrefix ?? 'Bearer '}${apiKey}`,
    ...(profile.extraHeaders ?? {}),
  }
  return { baseURL, apiKey, headers, model, locale, defaultTimeout: resolveTimeoutMs(providerId) }
}
