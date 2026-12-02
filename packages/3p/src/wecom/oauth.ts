import type { OidcPreset } from '../index.js'

/**
 * oidc-wecom（../oidc-wecom）userinfo 实际返回（已实读源码核对，`Profile` 形状）：
 *   { sub: 'staff|<userid>', account_type: 'staff'|'parent'|'student'|'guest', name, preferred_username,
 *     picture, email, phone_number, position, department, ... }
 * sub 默认带身份类型前缀（oidc-wecom 的 subPrefix，缺省开启），id_token 的 sub 与之同源同值。
 */
export type WecomAccountType = 'staff' | 'parent' | 'student' | 'guest'

export interface WecomUserProfile {
  sub: string
  account_type?: WecomAccountType
  name?: string
  preferred_username?: string
  picture?: string
}

export interface WecomOidcOptions {
  /** oidc-wecom 组织标识（config.yml 里 orgs[].id，出现在 URL 路径中） */
  orgId: string
  /**
   * oidc-wecom 部署地址（如 https://wecom.auth.example.com）。
   * 无缺省：与钉钉预设不同，wecom IdP 目前按租户独立部署，没有可假定的现网域名——
   * 填错 issuer 会让所有 id_token 验签失败，宁可必填。
   */
  baseUrl: string
  /**
   * 允许登录的身份类型（userinfo.account_type 白名单），缺省 ['staff']。
   * 家长/学生（school 模式）与外部联系人不是企业内部系统的登录主体，默认拒绝；
   * 需要时显式放开，与 fail-closed 哲学一致。
   */
  accountTypes?: WecomAccountType[]
}

/**
 * oidc-wecom 预设：填 orgId + baseUrl 即用。
 * 返回结构化预设喂给 @homurajs/auth 的 OidcClient（鸭子类型互操作，零 import 依赖）。
 */
export function wecomOidc(opts: WecomOidcOptions): OidcPreset {
  const base = opts.baseUrl.replace(/\/+$/, '')
  const org = opts.orgId.replace(/^\/+|\/+$/g, '')
  const allowed = new Set<WecomAccountType>(opts.accountTypes ?? ['staff'])
  return {
    issuer: `${base}/${org}`,
    endpoints: {
      authorizeUrl: `${base}/${org}/authorize`,
      tokenUrl: `${base}/${org}/token`,
      userinfoUrl: `${base}/${org}/userinfo`,
    },
    mapUser: (raw) => {
      const u = (raw ?? {}) as WecomUserProfile
      if (!u?.sub) throw new Error('oidc-wecom userinfo 缺少 sub')
      // 缺 account_type 按 staff：oidc-wecom 的 minimalProfile 也带该字段，缺失只可能来自非 wecom 的 IdP
      const type: WecomAccountType = u.account_type ?? 'staff'
      if (!allowed.has(type)) {
        throw new Error(
          `企业微信身份类型「${type}」不允许登录（accountTypes=${[...allowed].join(',') || '空'}）`,
        )
      }
      const nickname = firstString(u.name, u.preferred_username)
      const avatarUrl = firstString(u.picture)
      return { sub: u.sub, nickname, avatarUrl }
    },
  }
}

function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v.length > 0) return v
  return undefined
}
