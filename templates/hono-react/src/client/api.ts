/**
 * API 封装：fetch + 401 → 登录入口跳转（与后端 requireAuth 302 策略闭环）。
 * 缺省登录入口 = OIDC 授权页 `/auth/oidc/authorize`。
 *
 * 注意：WebAuthn 登录 verify 的 401 表示「凭据错误」，不是会话过期，
 * 因此这些端点用 `{ on401: 'throw' }` 避免被重定向到 OIDC。
 */
export interface WebauthnCredentialInfo {
  id: string
  displayName: string | null
  deviceType: string
  backedUp: boolean
  createdAt: number
  lastUsedAt: number | null
}

async function request<T>(
  path: string,
  init?: RequestInit,
  opts?: { on401?: 'redirect' | 'throw' },
): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (res.status === 401) {
    if (opts?.on401 !== 'throw') {
      window.location.href = `/auth/oidc/authorize?returnTo=${encodeURIComponent(location.pathname)}`
    }
    throw new Error('unauthorized')
  }
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json() as Promise<T>
}

export const api = {
  me: () => request<{ user: { sub: string; nickname?: string; avatarUrl?: string } | null }>('/api/me'),
  listTodos: () => request<{ todos: import('../shared/types.js').Todo[] }>('/api/todos'),
  createTodo: (title: string) =>
    request<{ todo: import('../shared/types.js').Todo }>('/api/todos', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  toggleTodo: (id: string) =>
    request<{ todo: import('../shared/types.js').Todo }>(`/api/todos/${id}`, { method: 'PATCH' }),
  deleteTodo: (id: string) => request<{ ok: true }>(`/api/todos/${id}`, { method: 'DELETE' }),
  capabilities: () =>
    request<{ name: string; capabilities: string[] }>('/api/platform/capabilities').catch(() => null),
  logout: () => request<{ ok: true }>('/auth/logout', { method: 'POST' }),
  passwordLogin: (username: string, password: string) =>
    request<{ ok: true }>('/auth/password/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  passwordRegister: (username: string, password: string, nickname?: string) =>
    request<{ ok: true }>('/auth/password/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, nickname }),
    }),

  // ── WebAuthn / Passkey ─────────────────────────────
  webauthnRegisterOptions: () =>
    request<Record<string, unknown> & { challengeKey: string }>('/auth/webauthn/register/options', {
      method: 'POST',
    }),
  webauthnRegisterVerify: (response: unknown, displayName?: string, challengeKey?: string) =>
    request<{ ok: true; credentialId: string }>('/auth/webauthn/register/verify', {
      method: 'POST',
      body: JSON.stringify({ response, displayName, challengeKey }),
    }),
  webauthnAuthOptions: (userId?: string) =>
    request<Record<string, unknown> & { challengeKey: string }>(
      '/auth/webauthn/auth/options',
      { method: 'POST', body: JSON.stringify(userId ? { userId } : {}) },
      { on401: 'throw' },
    ),
  webauthnAuthVerify: (response: unknown, challengeKey?: string) =>
    request<{ ok: true; user: { id: string; username: string | null; nickname: string | null } }>(
      '/auth/webauthn/auth/verify',
      { method: 'POST', body: JSON.stringify({ response, challengeKey }) },
      { on401: 'throw' },
    ),
  listWebauthnCredentials: () =>
    request<{ credentials: WebauthnCredentialInfo[] }>('/auth/webauthn/credentials'),
  renameWebauthnCredential: (credentialId: string, displayName: string) =>
    request<{ ok: true }>('/auth/webauthn/credentials/rename', {
      method: 'POST',
      body: JSON.stringify({ credentialId, displayName }),
    }),
  deleteWebauthnCredential: (credentialId: string) =>
    request<{ ok: true }>('/auth/webauthn/credentials/delete', {
      method: 'POST',
      body: JSON.stringify({ credentialId }),
    }),
}
