import { getCookie, setCookie } from 'hono/cookie'
import type { Context, MiddlewareHandler } from 'hono'
import type { SessionClaims, SessionManager, SessionTokens } from '../session/manager.js'

/**
 * cookie Secure 解析：
 * - boolean：静态部署形态
 * - function：按请求判定（反代后看 x-forwarded-proto 等）
 */
export type CookieSecure = boolean | ((c: Context) => boolean)

function resolveSecure(secure: CookieSecure | undefined, c: Context): boolean {
  if (typeof secure === 'function') return secure(c)
  return secure ?? false
}

export interface SessionMiddlewareOptions {
  /** 允许 Authorization: Bearer（默认 true） */
  bearer?: boolean
  /** cookie Secure 属性（https 部署传 true；本地 http dev 传 false；也可传函数按请求判定） */
  secure?: CookieSecure
}

/**
 * cookie 优先、Authorization: Bearer 兼容；
 * access 过期且 refresh cookie 有效 → 透明 rotate 续期；c.set('auth', claims)。
 * 无身份不报错（交给 requireAuth 决定 401/302）。
 *
 * 并发 refresh 单飞：同一 refresh token 的并发请求只真正 rotate 一次。
 * 否则 rotate 的二次消费会被 store 判成复用信号，触发整族吊销（多 tab 集体登出）。
 */
export function sessionMiddleware(
  sessions: SessionManager,
  opts?: SessionMiddlewareOptions,
): MiddlewareHandler {
  const bearer = opts?.bearer ?? true
  const secureOption = opts?.secure
  const names = sessions.cookies
  const inflightRefreshes = new Map<string, Promise<SessionTokens | null>>()

  return async (c, next) => {
    const secure = resolveSecure(secureOption, c)
    let token = getCookie(c, names.access)
    if (!token && bearer) {
      const auth = c.req.header('authorization')
      if (auth?.startsWith('Bearer ')) token = auth.slice('Bearer '.length)
    }

    let claims = token ? await sessions.verifyAccessToken(token) : null

    // access 过期但有 refresh cookie → 透明 rotate
    if (!claims) {
      const refreshToken = getCookie(c, names.refresh)
      if (refreshToken) {
        let inflight = inflightRefreshes.get(refreshToken)
        if (!inflight) {
          inflight = sessions.refresh(refreshToken)
          inflightRefreshes.set(refreshToken, inflight)
          // 清掉 in-flight 记录；catch 防止 finally 链产生未处理 rejection
          // （调用方 await 的是原 promise，错误仍会正常抛出）
          void inflight.finally(() => inflightRefreshes.delete(refreshToken)).catch(() => {})
        }
        const rotated = await inflight
        if (rotated) {
          claims = await sessions.verifyAccessToken(rotated.accessToken)
          setCookie(c, names.access, rotated.accessToken, {
            httpOnly: true,
            sameSite: 'Lax',
            secure,
            path: '/',
            maxAge: sessions.accessTokenTtlSec,
          })
          setCookie(c, names.refresh, rotated.refreshToken, {
            httpOnly: true,
            sameSite: 'Lax',
            secure,
            path: '/',
            maxAge: sessions.refreshTokenTtlSec,
          })
        }
      }
    }

    if (claims) c.set('auth', claims)
    await next()
  }
}

/**
 * 无身份：/api 或 Accept:json → 401 JSON；页面请求 → 302 login。
 *
 * ⚠ loginPath 缺省 = OIDC 授权入口 `/auth/oidc/authorize`。
 *   SDK 不渲染登录页，故缺省指向唯一内置的 GET 登录入口；
 *   纯密码认证或自带登录 UI 的 App 必须显式传 `loginPath` 指向自己的登录页，
 *   否则页面请求会 302 到一个不存在的路径（被 SPA fallback 判成 404 JSON）。
 */
export function requireAuth(opts?: { loginPath?: string }): MiddlewareHandler {
  const loginPath = opts?.loginPath ?? '/auth/oidc/authorize'
  return async (c, next) => {
    if (c.get('auth')) {
      await next()
      return
    }
    const isApi = c.req.path.startsWith('/api') || c.req.header('accept')?.includes('application/json')
    if (isApi) {
      return c.json({ error: 'unauthorized' }, 401)
    }
    const returnTo = c.req.url
    return c.redirect(`${loginPath}?returnTo=${encodeURIComponent(returnTo)}`)
  }
}

export type { SessionClaims }

declare module 'hono' {
  interface ContextVariableMap {
    auth: SessionClaims
  }
}
