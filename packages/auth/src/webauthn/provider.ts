/**
 * WebAuthn Provider —— 封装 @simplewebauthn/server 的注册/认证 ceremony。
 *
 * @simplewebauthn/server 是 optional peer dep，通过动态 import 加载——
 * 不用 WebAuthn 的 App 不需要安装它。
 *
 * 流程：
 * 注册：generateRegistrationOptions → 客户端 attestation → verifyRegistrationResponse → store credential
 * 认证：generateAuthenticationOptions → 客户端 assertion → verifyAuthenticationResponse → 更新 counter/lastUsedAt
 *
 * challenge 存储复用 core 的 TtlKv（与 OIDC state 同一机制）。
 */
import { randomToken } from '@homurajs/core'
import type { TtlKv } from '@homurajs/core'
import type { LocalUser, UserStore, WebauthnCredentialRecord } from '../identity/types.js'
import type { WebauthnCredentialStore } from './credential-store.js'

/** WebAuthn transport 类型（从 @simplewebauthn/types 提取） */
type AuthenticatorTransportFuture =
  | 'ble'
  | 'cable'
  | 'hybrid'
  | 'internal'
  | 'nfc'
  | 'smart-card'
  | 'usb'

type UserVerification = 'required' | 'preferred' | 'discouraged'
type ResidentKey = 'required' | 'preferred' | 'discouraged'
type AttestationType = 'none' | 'indirect' | 'direct' | 'enterprise'
type AuthenticatorAttachment = 'platform' | 'cross-platform'

/**
 * ceremony 策略。默认值保持旧行为；无用户名（discoverable credential）登录
 * 要求 App 显式把 residentKey 设为 'required'。
 */
export interface WebAuthnPolicy {
  /** 默认 'none' */
  attestationType?: AttestationType
  /** 注册/认证的 UV 策略，默认 'preferred' */
  userVerification?: UserVerification
  /** 注册 resident key 策略，默认 'preferred'；passkey 无用户名登录需 'required' */
  residentKey?: ResidentKey
  authenticatorAttachment?: AuthenticatorAttachment
  /** ceremony 超时（毫秒），默认交给 @simplewebauthn/server */
  timeoutMs?: number
}

/**
 * WebAuthn RP 配置。
 * rpId 通常是域名（如 'app.example.com'），origin 是完整 origin（如 'https://app.example.com'）。
 */
export interface WebAuthProviderConfig {
  rpId: string
  rpName: string
  /** 允许的 origin（如 ['https://app.example.com']） */
  origin: string | string[]
  credentialStore: WebauthnCredentialStore
  userStore: UserStore
  /** challenge 存储（TtlKv），TTL 5min */
  challengeKv: TtlKv
  /** challenge TTL（默认 5min） */
  challengeTtlMs?: number
  /** ceremony 策略（默认向后兼容） */
  policy?: WebAuthnPolicy
  /** 时间注入口（lastUsedAt 等） */
  now?: () => number
}

const DEFAULT_CHALLENGE_TTL = 5 * 60_000
const DEFAULT_USER_VERIFICATION: UserVerification = 'preferred'
const DEFAULT_RESIDENT_KEY: ResidentKey = 'preferred'
const DEFAULT_ATTESTATION: AttestationType = 'none'

export type WebAuthnErrorCode =
  | 'user_not_found'
  | 'challenge_expired'
  | 'credential_not_found'
  | 'credential_not_owned'
  | 'registration_failed'
  | 'authentication_failed'
  | 'unsupported'

/** 类型化 ceremony 错误，路由据此映射 wire error。 */
export class WebAuthnError extends Error {
  constructor(
    public readonly code: WebAuthnErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'WebAuthnError'
  }
}

/** 注册 options（传给客户端 @simplewebauthn/browser 的 startRegistration） */
export interface RegistrationOptions {
  challenge: string
  rp: { name: string; id: string }
  user: { id: string; name: string; displayName: string }
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>
  timeout: number
  attestationType: string
  authenticatorSelection: {
    userVerification: string
    residentKey: string
    authenticatorAttachment?: string
  }
}

/** 注册 options 结果：额外携带 challengeKey，verify 时原样回传。 */
export type RegistrationOptionsResult = RegistrationOptions & { challengeKey: string }

/** 认证 options（传给客户端 @simplewebauthn/browser 的 startAuthentication） */
export interface AuthenticationOptions {
  challenge: string
  timeout: number
  rpId: string
  allowCredentials: Array<{ type: 'public-key'; id: string; transports?: string[] }>
  userVerification: string
}

/** 注册验证输入（客户端 attestation 响应） */
export interface RegistrationResponse {
  id: string
  rawId: string
  response: {
    clientDataJSON: string
    attestationObject: string
    transports?: string[]
  }
  type: string
  clientExtensionResults?: Record<string, unknown>
}

/** 认证验证输入（客户端 assertion 响应） */
export interface AuthenticationResponse {
  id: string
  rawId: string
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
    userHandle?: string | null
  }
  type: string
  clientExtensionResults?: Record<string, unknown>
}

// ── challenge 记录编解码 ──────────────────────────────
//
// 兼容两种形态：
//   旧：纯 challenge 字符串
//   新：JSON { challenge, binding }（binding = 浏览器稳定 cookie 值）
// binding 用于防登录 CSRF：跨站 POST 不会携带 SameSite=Lax 的 binding cookie。

function serializeChallenge(challenge: string, binding?: string): string {
  return binding ? JSON.stringify({ challenge, binding }) : challenge
}

function parseChallengeRecord(raw: string): { challenge: string; binding?: string } {
  if (!raw.startsWith('{')) return { challenge: raw }
  try {
    const parsed = JSON.parse(raw) as { challenge?: unknown; binding?: unknown }
    if (typeof parsed.challenge === 'string') {
      return {
        challenge: parsed.challenge,
        binding: typeof parsed.binding === 'string' ? parsed.binding : undefined,
      }
    }
  } catch {
    // 不是 JSON，按旧格式处理
  }
  return { challenge: raw }
}

function parseTransports(json: string | null): AuthenticatorTransportFuture[] | undefined {
  if (!json) return undefined
  try {
    return JSON.parse(json) as AuthenticatorTransportFuture[]
  } catch {
    return undefined
  }
}

export class WebAuthProvider {
  private readonly config: WebAuthProviderConfig
  private readonly challengeTtl: number
  private readonly nowFn: () => number
  private readonly policy: Required<
    Pick<WebAuthnPolicy, 'attestationType' | 'userVerification' | 'residentKey'>
  > & Pick<WebAuthnPolicy, 'authenticatorAttachment' | 'timeoutMs'>

  constructor(config: WebAuthProviderConfig) {
    this.config = config
    this.challengeTtl = config.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL
    this.nowFn = config.now ?? (() => Date.now())
    this.policy = {
      attestationType: config.policy?.attestationType ?? DEFAULT_ATTESTATION,
      userVerification: config.policy?.userVerification ?? DEFAULT_USER_VERIFICATION,
      residentKey: config.policy?.residentKey ?? DEFAULT_RESIDENT_KEY,
      authenticatorAttachment: config.policy?.authenticatorAttachment,
      timeoutMs: config.policy?.timeoutMs,
    }
  }

  /** 允许的 origin 列表（路由层做 Origin 校验用） */
  get allowedOrigins(): string[] {
    return Array.isArray(this.config.origin) ? this.config.origin : [this.config.origin]
  }

  /**
   * 生成注册 options（已登录用户发起）。
   * challenge 存入 TtlKv（随机 key + 旧 userId key 兼容），TTL 5min。
   */
  async generateRegistrationOptions(userId: string): Promise<RegistrationOptionsResult> {
    const { generateRegistrationOptions } = await import('@simplewebauthn/server')
    const user = await this.config.userStore.findById(userId)
    if (!user) throw new WebAuthnError('user_not_found', 'user 不存在: ' + userId)
    const existingCreds = await this.config.credentialStore.findByUserId(userId)
    const options = await generateRegistrationOptions({
      rpName: this.config.rpName,
      rpID: this.config.rpId,
      userID: new TextEncoder().encode(userId),
      userName: user.username ?? user.nickname ?? user.id,
      userDisplayName: user.nickname ?? user.username ?? user.id,
      attestationType: this.policy.attestationType,
      excludeCredentials: existingCreds.map((c) => ({
        id: c.id,
        transports: parseTransports(c.transports),
      })),
      authenticatorSelection: {
        userVerification: this.policy.userVerification,
        residentKey: this.policy.residentKey,
        ...(this.policy.authenticatorAttachment
          ? { authenticatorAttachment: this.policy.authenticatorAttachment }
          : {}),
      },
      ...(this.policy.timeoutMs ? { timeout: this.policy.timeoutMs } : {}),
    })
    const challengeKey = `reg:${randomToken(16)}`
    await this.config.challengeKv.set(challengeKey, options.challenge, this.challengeTtl)
    // 兼容旧客户端：verify 未回传 challengeKey 时仍按 `${userId}:register` 取。
    await this.config.challengeKv.set(`${userId}:register`, options.challenge, this.challengeTtl)
    return { ...(options as unknown as RegistrationOptions), challengeKey }
  }

  /**
   * 验证注册响应并存储凭证。
   * challenge 一次性消费（take 语义）。
   */
  async verifyRegistration(
    userId: string,
    response: RegistrationResponse,
    displayName?: string,
    challengeKey?: string,
  ): Promise<{ id: string }> {
    const { verifyRegistrationResponse } = await import('@simplewebauthn/server')
    const key = challengeKey ?? `${userId}:register`
    const raw = await this.config.challengeKv.take(key)
    if (!raw) throw new WebAuthnError('challenge_expired', 'challenge 无效或已过期')
    const { challenge } = parseChallengeRecord(raw)
    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>
    try {
      verification = await verifyRegistrationResponse({
        response: response as never,
        expectedChallenge: challenge,
        expectedOrigin: this.config.origin,
        expectedRPID: this.config.rpId,
        // 与 policy 对齐：simplewebauthn 缺省强制 UV；preferred/discouraged 不应强制。
        requireUserVerification: this.policy.userVerification === 'required',
      })
    } catch (e) {
      throw new WebAuthnError(
        'registration_failed',
        `注册验证失败: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
    if (!verification.verified || !verification.registrationInfo) {
      throw new WebAuthnError('registration_failed', '注册验证失败')
    }
    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo
    const credId = typeof credential.id === 'string'
      ? credential.id
      : Buffer.from(credential.id).toString('base64url')
    const publicKey = typeof credential.publicKey === 'string'
      ? credential.publicKey
      : Buffer.from(credential.publicKey).toString('base64url')
    await this.config.credentialStore.create({
      id: credId,
      userId,
      publicKey,
      counter: credential.counter,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp ? 1 : 0,
      transports: response.response.transports ? JSON.stringify(response.response.transports) : null,
      displayName: displayName ?? null,
    })
    return { id: credId }
  }

  /**
   * 生成认证 options（未登录用户发起）。
   * challenge 存入 TtlKv，返回 { options, challengeKey }——challengeKey 必须由调用方
   * 在 verifyAuthentication 时回传，否则匿名（discoverable credential）流程无法定位 challenge：
   * 匿名场景下 options 阶段还不知道是哪个用户/凭证，key 只能是随机值，
   * 而 verify 阶段是按 response.id 反查凭证的，两条腿对不上同一个 key。
   *
   * @param opts.binding 浏览器稳定 binding cookie 值；传入时 challenge 记录会绑定它，
   *   verify 必须回传同一值（防登录 CSRF）。
   */
  async generateAuthenticationOptions(
    userId?: string,
    opts?: { binding?: string },
  ): Promise<{ options: AuthenticationOptions; challengeKey: string }> {
    const { generateAuthenticationOptions } = await import('@simplewebauthn/server')
    let allowCredentials: Array<{ id: string; transports?: AuthenticatorTransportFuture[] }> = []
    if (userId) {
      const creds = await this.config.credentialStore.findByUserId(userId)
      allowCredentials = creds.map((c) => ({
        id: c.id,
        transports: parseTransports(c.transports),
      }))
    }
    // 随机 key 避免多标签页互相覆盖；已知用户额外写旧 `${userId}:auth` 兼容。
    const challengeKey = userId ? `auth:${randomToken(16)}` : `anon:${randomToken(16)}`
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId,
      allowCredentials,
      userVerification: this.policy.userVerification,
      ...(this.policy.timeoutMs ? { timeout: this.policy.timeoutMs } : {}),
    })
    const record = serializeChallenge(options.challenge, opts?.binding)
    await this.config.challengeKv.set(challengeKey, record, this.challengeTtl)
    if (userId) {
      await this.config.challengeKv.set(`${userId}:auth`, record, this.challengeTtl)
    }
    return { options: options as unknown as AuthenticationOptions, challengeKey }
  }

  /**
   * 验证认证响应，返回已验证的用户（供 session 创建）。
   * challenge 一次性消费。
   *
   * @param challengeKey generateAuthenticationOptions 返回的 key。匿名流程**必须**回传；
   *   已知 userId 的流程可省略（缺省按 `${cred.userId}:auth` 取）。
   * @param opts.expectedUserId 已知用户流程必须传：断言凭证必须属于该用户。
   * @param opts.binding generateAuthenticationOptions 时的 binding cookie 值。
   */
  async verifyAuthentication(
    response: AuthenticationResponse,
    challengeKey?: string,
    opts?: { expectedUserId?: string; binding?: string },
  ): Promise<LocalUser> {
    const { verifyAuthenticationResponse } = await import('@simplewebauthn/server')
    // 按 credentialId 找凭证 → 找 user → 验 challenge
    const cred = await this.config.credentialStore.findById(response.id)
    if (!cred) throw new WebAuthnError('credential_not_found', '凭证不存在: ' + response.id)
    if (opts?.expectedUserId && cred.userId !== opts.expectedUserId) {
      throw new WebAuthnError('credential_not_owned', '凭证不属于该用户')
    }
    // challengeKey 缺省 = 已知 userId 的 `${cred.userId}:auth`；匿名流程由调用方回传 options 阶段的 key
    const key = challengeKey ?? `${cred.userId}:auth`
    const raw = await this.config.challengeKv.take(key)
    if (!raw) {
      throw new WebAuthnError('challenge_expired', 'challenge 无效或已过期')
    }
    const record = parseChallengeRecord(raw)
    if (opts?.binding !== undefined && record.binding !== opts.binding) {
      throw new WebAuthnError('authentication_failed', 'challenge 与浏览器绑定不匹配')
    }
    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>
    try {
      verification = await verifyAuthenticationResponse({
        response: response as never,
        expectedChallenge: record.challenge,
        expectedOrigin: this.config.origin,
        expectedRPID: this.config.rpId,
        // 与 policy 对齐：simplewebauthn 缺省强制 UV；preferred/discouraged 不应强制。
        requireUserVerification: this.policy.userVerification === 'required',
        credential: {
          id: cred.id,
          publicKey: Buffer.from(cred.publicKey, 'base64url'),
          counter: cred.counter,
          transports: parseTransports(cred.transports),
        },
      })
    } catch (e) {
      throw new WebAuthnError(
        'authentication_failed',
        `认证验证失败: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
    if (!verification.verified) {
      throw new WebAuthnError('authentication_failed', '认证验证失败')
    }
    // 更新 counter（防重放）与 lastUsedAt（管理页展示）
    await this.config.credentialStore.updateCounter(
      cred.id,
      verification.authenticationInfo.newCounter,
      this.nowFn(),
    )
    const user = await this.config.userStore.findById(cred.userId)
    if (!user) throw new WebAuthnError('user_not_found', 'user 不存在: ' + cred.userId)
    return user
  }

  /** 列出用户的所有凭证（管理用） */
  async listCredentials(userId: string): Promise<WebauthnCredentialRecord[]> {
    return this.config.credentialStore.findByUserId(userId)
  }

  /** 重命名凭证 */
  async renameCredential(userId: string, credentialId: string, displayName: string): Promise<void> {
    const cred = await this.config.credentialStore.findById(credentialId)
    if (!cred) throw new WebAuthnError('credential_not_found', '凭证不存在')
    if (cred.userId !== userId) throw new WebAuthnError('credential_not_owned', '凭证不属于该用户')
    const name = displayName.trim()
    if (!name) throw new WebAuthnError('unsupported', 'displayName 不能为空')
    if (!this.config.credentialStore.updateDisplayName) {
      throw new WebAuthnError('unsupported', '当前 credentialStore 不支持重命名')
    }
    await this.config.credentialStore.updateDisplayName(credentialId, name)
  }

  /** 删除凭证 */
  async deleteCredential(userId: string, credentialId: string): Promise<void> {
    const cred = await this.config.credentialStore.findById(credentialId)
    if (!cred) throw new WebAuthnError('credential_not_found', '凭证不存在')
    if (cred.userId !== userId) throw new WebAuthnError('credential_not_owned', '凭证不属于该用户')
    await this.config.credentialStore.delete(credentialId)
  }
}
