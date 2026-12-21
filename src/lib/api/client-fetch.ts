// 前端内部 API 请求包装：当服务端启用 MOLVISION_API_TOKEN 鉴权门时，
// 自动从 localStorage 读取并附带 x-api-token 请求头；未配置时与原生 fetch 完全等价。

export const API_TOKEN_STORAGE_KEY = 'molvision-api-token'

export function getStoredApiToken(): string {
  if (typeof window === 'undefined') return ''
  try {
    return (window.localStorage.getItem(API_TOKEN_STORAGE_KEY) ?? '').trim()
  } catch {
    return ''
  }
}

export function setStoredApiToken(token: string): void {
  if (typeof window === 'undefined') return
  try {
    const trimmed = token.trim()
    if (trimmed) window.localStorage.setItem(API_TOKEN_STORAGE_KEY, trimmed)
    else window.localStorage.removeItem(API_TOKEN_STORAGE_KEY)
  } catch {
    /* 隐私模式等忽略 */
  }
}

/** 内部 /api/* 请求统一入口：自动注入已保存的 x-api-token */
export function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const token = getStoredApiToken()
  if (!token) return fetch(input, init)
  const headers = new Headers(init?.headers)
  if (!headers.has('x-api-token') && !headers.has('authorization')) {
    headers.set('x-api-token', token)
  }
  return fetch(input, { ...init, headers })
}
