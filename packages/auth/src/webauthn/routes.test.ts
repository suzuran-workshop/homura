/**
 * WebAuthn 路由集成测试 —— 真实 Hono + in-memory sqlite + 真实 ceremony。
 *
 * 覆盖：bind cookie 防登录 CSRF、Origin 校验、注册/列表/重命名/删除、
 * 最后一个凭证守卫、未登录 401。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { createSqliteDb } from '@homurajs/db'
import { createMemoryTtlKv } from '@homurajs/core'
import { createDrizzleUserStore } from '../identity/user-store.js'
import { createDrizzleWebauthnCredentialStore } from './credential-drizzle-store.js'
import { createWebAuthnRoutes } from './routes.js'
import { WebAuthProvider } from './provider.js'
import { createTestAuthenticator } from './test-authenticator.js'
import { SessionManager } from '../session/manager.js'
import type { RefreshTokenStore } from '../session/store.js'
import { sessionMiddleware } from '../hono/middleware.js'

const RP_ID = 'app.example.com'
const ORIGIN = 'https://app.example.com'

async function makeDb() {
  const db = createSqliteDb({ dialect: 'sqlite', path: ':memory:' })
  await db.run(
    sql.raw(
      `CREATE TABLE users (
        id TEXT PRIMARY KEY, username TEXT, nickname TEXT, avatar_url TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`,
    ),
  )
  await db.run(sql.raw(`CREATE UNIQUE INDEX users_username_uidx ON users (username)`))
  await db.run(
    sql.raw(
      `CREATE TABLE webauthn_credentials (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, public_key TEXT NOT NULL,
        counter INTEGER NOT NULL, device_type TEXT NOT NULL, backed_up INTEGER NOT NULL,
        transports TEXT, display_name TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER
      )`,
    ),
  )
  await db.run(sql.raw(`CREATE INDEX webauthn_creds_user_idx ON webauthn_credentials (user_id)`))
  return db
}

const memoryStore: RefreshTokenStore = {
  create: async () => {},
  consume: async () => null,
  revokeFamily: async () => {},
  revokeUser: async () => {},
}

function cookieValue(res: Response, name: string): string | undefined {
  for (const cookie of res.headers.getSetCookie()) {
    const pair = cookie.split(';', 1)[0]
    const idx = pair?.indexOf('=') ?? -1
    if (idx > 0 && pair?.slice(0, idx) === name) return pair.slice(idx + 1)
  }
  return undefined
}

let app: Hono
let sessions: SessionManager
let accessToken: string
let userId: string

beforeEach(async () => {
  const db = await makeDb()
  const userStore = createDrizzleUserStore(db)
  const user = await userStore.create({ username: 'route-user' })
  userId = user.id
  const webauthn = new WebAuthProvider({
    rpId: RP_ID,
    rpName: 'Route Test',
    origin: ORIGIN,
    policy: { residentKey: 'required' },
    credentialStore: createDrizzleWebauthnCredentialStore(db),
    userStore,
    challengeKv: createMemoryTtlKv(),
  })
  sessions = new SessionManager({ secret: 'a'.repeat(40) }, memoryStore)
  const tokens = await sessions.createSession({ sub: userId })
  accessToken = tokens.accessToken
  app = new Hono()
  app.use('*', sessionMiddleware(sessions, { secure: false }))
  app.route(
    '/',
    createWebAuthnRoutes({
      webauthn,
      sessions,
      secure: false,
      challengeBinding: 'cookie',
      allowDeleteLastCredential: () => false,
    }),
  )
})

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { 'content-type': 'application/json', cookie: `homura_at=${accessToken}`, ...extra }
}

async function httpRegister(authenticator: ReturnType<typeof createTestAuthenticator>, name: string) {
  const optRes = await app.request('/auth/webauthn/register/options', {
    method: 'POST',
    headers: authHeaders(),
  })
  expect(optRes.status).toBe(200)
  const options = (await optRes.json()) as { challenge: string; challengeKey: string }
  const response = authenticator.register(options.challenge)
  const verifyRes = await app.request('/auth/webauthn/register/verify', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ response, displayName: name, challengeKey: options.challengeKey }),
  })
  expect(verifyRes.status).toBe(200)
}

describe('WebAuthn routes', () => {
  it('未登录访问注册/列表 → 401', async () => {
    const r1 = await app.request('/auth/webauthn/register/options', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })
    expect(r1.status).toBe(401)
    const r2 = await app.request('/auth/webauthn/credentials')
    expect(r2.status).toBe(401)
  })

  it('Origin 不在白名单 → 403 origin_mismatch', async () => {
    const res = await app.request('/auth/webauthn/auth/options', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: '{}',
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe('origin_mismatch')
  })

  it('注册 → 列表 → 重命名 → 删除（含最后一个凭证守卫）', async () => {
    const a1 = createTestAuthenticator({ rpId: RP_ID, origin: ORIGIN })
    const a2 = createTestAuthenticator({ rpId: RP_ID, origin: ORIGIN })
    await httpRegister(a1, '第一把')
    await httpRegister(a2, '第二把')

    const listRes = await app.request('/auth/webauthn/credentials', { headers: authHeaders() })
    expect(listRes.status).toBe(200)
    const list = (await listRes.json()) as { credentials: Array<{ id: string; displayName: string }> }
    expect(list.credentials).toHaveLength(2)

    const renameRes = await app.request('/auth/webauthn/credentials/rename', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ credentialId: a1.credentialId, displayName: '改名后' }),
    })
    expect(renameRes.status).toBe(200)

    // 删第一把（还剩一把）→ 成功
    const delRes = await app.request('/auth/webauthn/credentials/delete', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ credentialId: a1.credentialId }),
    })
    expect(delRes.status).toBe(200)

    // 删最后一把 → 钩子拒绝 409
    const lastRes = await app.request('/auth/webauthn/credentials/delete', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ credentialId: a2.credentialId }),
    })
    expect(lastRes.status).toBe(409)
    expect(((await lastRes.json()) as { error: string }).error).toBe('last_credential')
  })

  it('无用户名登录：bind cookie 缺失 → 401；带 cookie 成功并签发 session', async () => {
    const authenticator = createTestAuthenticator({ rpId: RP_ID, origin: ORIGIN })
    await httpRegister(authenticator, '主钥匙')

    const optRes = await app.request('/auth/webauthn/auth/options', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: '{}',
    })
    expect(optRes.status).toBe(200)
    const options = (await optRes.json()) as { challenge: string; challengeKey: string }
    const bind = cookieValue(optRes, 'homura_wa_bind')
    expect(bind).toBeTruthy()

    const assertion = authenticator.authenticate(options.challenge)
    const body = JSON.stringify({ response: assertion, challengeKey: options.challengeKey })

    const noCookie = await app.request('/auth/webauthn/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body,
    })
    expect(noCookie.status).toBe(401)
    expect(((await noCookie.json()) as { error: string }).error).toBe('challenge_binding_missing')

    const ok = await app.request('/auth/webauthn/auth/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        cookie: `homura_wa_bind=${bind}`,
      },
      body,
    })
    expect(ok.status).toBe(200)
    expect(cookieValue(ok, 'homura_at')).toBeTruthy()
    expect(cookieValue(ok, 'homura_rt')).toBeTruthy()
  })
})
