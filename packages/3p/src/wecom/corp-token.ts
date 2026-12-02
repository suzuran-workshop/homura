/**
 * 企业微信企业级 access_token 管理（与 dingtalk/corp-token.ts 同构；两个平台模块互不依赖是刻意的，
 * 平台实现自包含，改一处不牵连另一处）。
 *
 * 端点：GET https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=&corpsecret=
 * 响应：{ errcode: 0, errmsg: 'ok', access_token, expires_in: 7200 }（2026-12-02 实测）
 *
 * 7200s 有效期缓存 + 提前 300s 刷新 + 并发 single-flight + 主动失效。
 * ⚠ 企微对 gettoken 有频率限制（同一应用频繁获取会被限流，且新 token 会使旧 token 失效），
 * 故必须缓存，不可每次调用重取。
 */
import { WecomError } from './error.js'

export interface WecomCorpTokenConfig {
  corpId: string
  corpSecret: string
  fetchImpl?: typeof fetch
  /** 时间注入口（测试；ms epoch，缺省 Date.now） */
  now?: () => number
  /** 外呼超时（ms），缺省 15s */
  timeoutMs?: number
}

interface TokenCache {
  accessToken: string
  expiresAt: number // ms epoch
}

const REFRESH_MARGIN_MS = 300_000 // 提前 5 分钟刷新

export class WecomCorpTokenManager {
  private cache: TokenCache | null = null
  /** single-flight：同时刻多次调用共享同一个 pending promise */
  private pending: Promise<string> | null = null

  constructor(private cfg: WecomCorpTokenConfig) {}

  /** 缓存命中直接返回（含提前刷新逻辑）；临期/失效时 single-flight 刷新 */
  async getAccessToken(): Promise<string> {
    const now = this.cfg.now?.() ?? Date.now()
    if (this.cache && this.cache.expiresAt - REFRESH_MARGIN_MS > now) {
      return this.cache.accessToken
    }
    if (this.pending) return this.pending
    this.pending = this.refresh().then(
      (t) => {
        this.pending = null
        return t
      },
      (e: unknown) => {
        this.pending = null
        // 刷新失败但旧 token 仍在有效期内 → 返回旧 token（韧性兜底）
        if (this.cache && this.cache.expiresAt > now) return this.cache.accessToken
        throw e
      },
    )
    return this.pending
  }

  private async refresh(): Promise<string> {
    const fetchImpl = this.cfg.fetchImpl ?? fetch
    const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(this.cfg.corpId)}&corpsecret=${encodeURIComponent(this.cfg.corpSecret)}`
    let res: Response
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 15_000),
      })
    } catch (e: unknown) {
      throw new WecomError(-1, e instanceof Error ? e.message : String(e), url)
    }
    const body = (await res.json().catch(() => ({}))) as {
      errcode?: number
      errmsg?: string
      access_token?: string
      expires_in?: number
    }
    // 40001 = 不合法的 secret（corpid/corpsecret 错配）；60020 = 不是企业的可信 IP（需在后台配「企业可信IP」）
    if (body.errcode !== undefined && body.errcode !== 0) {
      throw new WecomError(Number(body.errcode), body.errmsg ?? '', url)
    }
    if (!body.access_token) {
      throw new WecomError(-1, 'gettoken 响应缺少 access_token', url)
    }
    const expiresInSec = body.expires_in ?? 7200
    this.cache = {
      accessToken: body.access_token,
      expiresAt: (this.cfg.now?.() ?? Date.now()) + expiresInSec * 1000,
    }
    return body.access_token
  }

  /** 收到 token 失效 errcode 后主动作废（下次调用强制刷新） */
  invalidate(): void {
    this.cache = null
  }
}
