/**
 * WebAuthn 真实 ceremony 闭环 —— 不 mock @simplewebauthn/server。
 *
 * test-authenticator 用 Node crypto 生成 P-256 密钥并构造 CBOR attestation/assertion，
 * 覆盖：注册入库 → 多密钥 → 无用户名登录 → counter/lastUsedAt → 归属校验 → binding。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createSqliteDb } from '@homurajs/db'
import { createMemoryTtlKv } from '@homurajs/core'
import { createDrizzleUserStore } from '../identity/user-store.js'
import { createDrizzleWebauthnCredentialStore } from './credential-drizzle-store.js'
import { WebAuthProvider } from './provider.js'
import { createTestAuthenticator } from './test-authenticator.js'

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

let db: Awaited<ReturnType<typeof makeDb>>
let provider: WebAuthProvider
let userId: string

beforeEach(async () => {
  db = await makeDb()
  const userStore = createDrizzleUserStore(db)
  const user = await userStore.create({ username: 'real-user', nickname: '真实用户' })
  userId = user.id
  provider = new WebAuthProvider({
    rpId: RP_ID,
    rpName: 'Real Test',
    origin: ORIGIN,
    credentialStore: createDrizzleWebauthnCredentialStore(db),
    userStore,
    challengeKv: createMemoryTtlKv(),
    // 无用户名登录要求 discoverable credential
    policy: { residentKey: 'required', userVerification: 'preferred' },
  })
})

async function register(displayName: string) {
  const authenticator = createTestAuthenticator({ rpId: RP_ID, origin: ORIGIN })
  const options = await provider.generateRegistrationOptions(userId)
  const response = authenticator.register(options.challenge)
  await provider.verifyRegistration(userId, response, displayName, options.challengeKey)
  return authenticator
}

describe('WebAuthn 真实 ceremony 闭环', () => {
  it('注册 → 凭证入库（publicKey/counter/deviceType 均为真实值）', async () => {
    const authenticator = await register('主钥匙')
    const list = await provider.listCredentials(userId)
    expect(list).toHaveLength(1)
    expect(list[0]?.id).toBe(authenticator.credentialId)
    expect(list[0]?.publicKey.length).toBeGreaterThan(20)
    expect(list[0]?.counter).toBe(1)
    expect(list[0]?.displayName).toBe('主钥匙')
    expect(list[0]?.lastUsedAt).toBeNull()
  })

  it('同一用户注册两把 key，列表返回两条', async () => {
    const first = await register('第一把')
    const second = await register('第二把')
    const list = await provider.listCredentials(userId)
    expect(list.map((c) => c.id).sort()).toEqual([first.credentialId, second.credentialId].sort())
  })

  it('无用户名（discoverable）登录成功并更新 counter/lastUsedAt', async () => {
    const authenticator = await register('主钥匙')
    const { options, challengeKey } = await provider.generateAuthenticationOptions()
    const assertion = authenticator.authenticate(options.challenge)
    const user = await provider.verifyAuthentication(assertion, challengeKey)
    expect(user.id).toBe(userId)
    const list = await provider.listCredentials(userId)
    expect(list[0]?.counter).toBe(2)
    expect(typeof list[0]?.lastUsedAt).toBe('number')
  })

  it('已知用户 + expectedUserId：本人凭证成功', async () => {
    const authenticator = await register('主钥匙')
    const { options, challengeKey } = await provider.generateAuthenticationOptions(userId)
    const assertion = authenticator.authenticate(options.challenge)
    const user = await provider.verifyAuthentication(assertion, challengeKey, {
      expectedUserId: userId,
    })
    expect(user.id).toBe(userId)
  })

  it('binding 匹配成功、不匹配失败', async () => {
    const authenticator = await register('主钥匙')
    const ok = await provider.generateAuthenticationOptions(userId, { binding: 'bind-ok' })
    const okAssertion = authenticator.authenticate(ok.options.challenge, 2)
    await expect(
      provider.verifyAuthentication(okAssertion, ok.challengeKey, { binding: 'bind-ok' }),
    ).resolves.toMatchObject({ id: userId })

    const bad = await provider.generateAuthenticationOptions(userId, { binding: 'bind-ok' })
    const badAssertion = authenticator.authenticate(bad.options.challenge, 3)
    await expect(
      provider.verifyAuthentication(badAssertion, bad.challengeKey, { binding: 'bind-bad' }),
    ).rejects.toThrow(/浏览器绑定不匹配/)
  })

  it('counter 未前进的 assertion 被 simplewebauthn 拒绝（防重放）', async () => {
    const authenticator = await register('主钥匙')
    const { options, challengeKey } = await provider.generateAuthenticationOptions()
    // 用与注册相同的 counter=1 断言 → 库应拒绝
    const assertion = authenticator.authenticate(options.challenge, 1)
    await expect(provider.verifyAuthentication(assertion, challengeKey)).rejects.toThrow(
      /认证验证失败/,
    )
  })
})
