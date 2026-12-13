/**
 * WebAuthn 路由（JSON API，不渲染页面）。
 *
 * POST /auth/webauthn/register/options   → 已登录用户 → registration options JSON（含 challengeKey）
 * POST /auth/webauthn/register/verify    → 验证 attestation → 存储凭证 → 200 JSON
 * POST /auth/webauthn/auth/options       → authentication options JSON（含 challengeKey）
 * POST /auth/webauthn/auth/verify        → 验证 assertion → session cookies + 200 JSON
 * GET  /auth/webauthn/credentials        → 已登录用户 → 凭证列表
 * POST /auth/webauthn/credentials/rename → 已登录用户 → 重命名凭证
 * POST /auth/webauthn/credentials/delete → 已登录用户 → 删除指定凭证
 *
 * 独立子路径，消费者从 @homurajs/auth/webauthn 取 createWebAuthnRoutes 自行挂载。
 */
import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import { randomToken } from '@homurajs/core'
import type { SessionManager } from '../session/manager.js'
import { WebAuthnError, WebAuthProvider } from './provider.js'
import type { AuthUser } from '../types.js'

export interface WebAuthnPaths {
  registerOptions?: string
  registerVerify?: string
  authOptions?: string
  authVerify?: string
  listCredentials?: string
  renameCredential?: string
  deleteCredential?: string
}

export interface WebAuthnRoutesOptions {
  webauthn: WebAuthProvider
  sessions: SessionManager
  paths?: WebAuthnPaths
  secure?: boolean
  /**
   * challenge CSRF 绑定（默认 'cookie'）：
   * 首次 auth/options 下发一个稳定的 HttpOnly binding cookie，challenge 记录绑定该值；
   * auth/verify 必须回传同一 binding。跨站 POST 因 SameSite=Lax 不带 cookie → 被拒。
   * 多标签页共享同一 binding，但各自 challengeKey 随机，不再互相覆盖。
   */
  challengeBinding?: 'cookie' | 'none'
  challengeCookieName?: string
  challengeCookiePath?: string
  /** binding cookie 有效期（默认 30 天） */
  challengeCookieMaxAgeMs?: number
  /**
   * 删除最后一个凭证前的钩子：返回 false 则拒绝（409）。
   * App 可在此时检查是否还有密码/OIDC 等其它登录方式。
   */
  allowDeleteLastCredential?: (userId: string) => boolean | Promise<boolean>
}

const DEFAULT_CHALLENGE_COOKIE = 'homura_wa_bind'
const DEFAULT_CHALLENGE_COOKIE_PATH = '/auth/webauthn'
const DEFAULT_CHALLENGE_COOKIE_MAX_AGE = 30 * 24 * 3600 * 1000

function errorPayload(e: unknown): { code?: string; message: string } {
  return e instanceof WebAuthnError
    ? { code: e.code, message: e.message }
    : { message: e instanceof Error ? e.message : String(e) }
}

export function createWebAuthnRoutes(opts: WebAuthnRoutesOptions): Hono {
  const { webauthn, sessions } = opts
  const paths = {
    registerOptions: opts.paths?.registerOptions ?? '/auth/webauthn/register/options',
    registerVerify: opts.paths?.registerVerify ?? '/auth/webauthn/register/verify',
    authOptions: opts.paths?.authOptions ?? '/auth/webauthn/auth/options',
    authVerify: opts.paths?.authVerify ?? '/auth/webauthn/auth/verify',
    listCredentials: opts.paths?.listCredentials ?? '/auth/webauthn/credentials',
    renameCredential: opts.paths?.renameCredential ?? '/auth/webauthn/credentials/rename',
    deleteCredential: opts.paths?.deleteCredential ?? '/auth/webauthn/credentials/delete',
  }
  const secure = opts.secure ?? false
  const names = sessions.cookies
  const challengeBinding = opts.challengeBinding ?? 'cookie'
  const challengeCookieName = opts.challengeCookieName ?? DEFAULT_CHALLENGE_COOKIE
  const challengeCookiePath = opts.challengeCookiePath ?? DEFAULT_CHALLENGE_COOKIE_PATH
  const challengeCookieMaxAge = Math.floor(
    (opts.challengeCookieMaxAgeMs ?? DEFAULT_CHALLENGE_COOKIE_MAX_AGE) / 1000,
  )

  const app = new Hono()

  // Origin 校验：浏览器 POST 会带 Origin；存在时必须命中 RP 配置的 origin。
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST') {
      const origin = c.req.header('origin')
      if (origin && !webauthn.allowedOrigins.includes(origin)) {
        return c.json({ error: 'origin_mismatch' }, 403)
      }
    }
    await next()
  })

  /** 确保 binding cookie 存在并返回其值 */
  function ensureBindingCookie(c: Context): string {
    const existing = getCookie(c, challengeCookieName)
    if (existing) return existing
    const bind = randomToken(16)
    setCookie(c, challengeCookieName, bind, {
      httpOnly: true,
      sameSite: 'Lax',
      secure,
      path: challengeCookiePath,
      maxAge: challengeCookieMaxAge,
    })
    return bind
  }

  // ── 注册 ceremony ──────────────────────────────────

  app.post(paths.registerOptions, async (c) => {
    const claims = c.get('auth')
    if (!claims) return c.json({ error: 'unauthorized' }, 401)
    try {
      const options = await webauthn.generateRegistrationOptions(claims.sub)
      return c.json(options)
    } catch (e) {
      return c.json({ error: 'options_failed', ...errorPayload(e) }, 400)
    }
  })

  app.post(paths.registerVerify, async (c) => {
    const claims = c.get('auth')
    if (!claims) return c.json({ error: 'unauthorized' }, 401)
    let body: { response?: unknown; displayName?: string; challengeKey?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid_body' }, 400)
    }
    if (!body.response) {
      return c.json({ error: 'missing_response' }, 400)
    }
    try {
      const result = await webauthn.verifyRegistration(
        claims.sub,
        body.response as never,
        body.displayName,
        body.challengeKey,
      )
      return c.json({ ok: true, credentialId: result.id })
    } catch (e) {
      return c.json({ error: 'verify_failed', ...errorPayload(e) }, 400)
    }
  })

  // ── 认证 ceremony ──────────────────────────────────

  app.post(paths.authOptions, async (c) => {
    let body: { userId?: string } = {}
    try {
      body = (await c.req.json().catch(() => ({}))) as { userId?: string }
    } catch {
      // 空 body 也可以
    }
    try {
      const binding = challengeBinding === 'cookie' ? ensureBindingCookie(c) : undefined
      const { options, challengeKey } = await webauthn.generateAuthenticationOptions(body.userId, {
        binding,
      })
      // challengeKey 一并下发：匿名（discoverable credential）流程必须回传给 auth/verify。
      return c.json({ ...options, challengeKey })
    } catch (e) {
      return c.json({ error: 'options_failed', ...errorPayload(e) }, 400)
    }
  })

  app.post(paths.authVerify, async (c) => {
    let body: { response?: unknown; challengeKey?: string; userId?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid_body' }, 400)
    }
    if (!body.response) {
      return c.json({ error: 'missing_response' }, 400)
    }
    let binding: string | undefined
    if (challengeBinding === 'cookie') {
      binding = getCookie(c, challengeCookieName) ?? undefined
      if (!binding) return c.json({ error: 'challenge_binding_missing' }, 401)
    }
    try {
      const user = await webauthn.verifyAuthentication(body.response as never, body.challengeKey, {
        expectedUserId: body.userId,
        binding,
      })
      const authUser: AuthUser = {
        sub: user.id,
        nickname: user.nickname ?? undefined,
        avatarUrl: user.avatarUrl ?? undefined,
      }
      const tokens = await sessions.createSession(authUser)
      setCookie(c, names.access, tokens.accessToken, {
        httpOnly: true,
        sameSite: 'Lax',
        secure,
        path: '/',
        maxAge: sessions.accessTokenTtlSec,
      })
      setCookie(c, names.refresh, tokens.refreshToken, {
        httpOnly: true,
        sameSite: 'Lax',
        secure,
        path: '/',
        maxAge: sessions.refreshTokenTtlSec,
      })
      return c.json({
        ok: true,
        user: { id: user.id, username: user.username, nickname: user.nickname },
      })
    } catch (e) {
      return c.json({ error: 'verify_failed', ...errorPayload(e) }, 401)
    }
  })

  // ── 凭证管理 ───────────────────────────────────────

  app.get(paths.listCredentials, async (c) => {
    const claims = c.get('auth')
    if (!claims) return c.json({ error: 'unauthorized' }, 401)
    const creds = await webauthn.listCredentials(claims.sub)
    return c.json({
      credentials: creds.map((cred) => ({
        id: cred.id,
        displayName: cred.displayName,
        deviceType: cred.deviceType,
        backedUp: cred.backedUp === 1,
        createdAt: cred.createdAt,
        lastUsedAt: cred.lastUsedAt,
      })),
    })
  })

  app.post(paths.renameCredential, async (c) => {
    const claims = c.get('auth')
    if (!claims) return c.json({ error: 'unauthorized' }, 401)
    let body: { credentialId?: string; displayName?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid_body' }, 400)
    }
    if (!body.credentialId || !body.displayName) {
      return c.json({ error: 'missing_fields' }, 400)
    }
    try {
      await webauthn.renameCredential(claims.sub, body.credentialId, body.displayName)
      return c.json({ ok: true })
    } catch (e) {
      return c.json({ error: 'rename_failed', ...errorPayload(e) }, 400)
    }
  })

  app.post(paths.deleteCredential, async (c) => {
    const claims = c.get('auth')
    if (!claims) return c.json({ error: 'unauthorized' }, 401)
    let body: { credentialId?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid_body' }, 400)
    }
    if (!body.credentialId) {
      return c.json({ error: 'missing_credential_id' }, 400)
    }
    const creds = await webauthn.listCredentials(claims.sub)
    const isLast = creds.length === 1 && creds[0]?.id === body.credentialId
    if (isLast && opts.allowDeleteLastCredential) {
      const allowed = await opts.allowDeleteLastCredential(claims.sub)
      if (!allowed) return c.json({ error: 'last_credential' }, 409)
    }
    try {
      await webauthn.deleteCredential(claims.sub, body.credentialId)
      return c.json({ ok: true })
    } catch (e) {
      return c.json({ error: 'delete_failed', ...errorPayload(e) }, 400)
    }
  })

  return app
}
