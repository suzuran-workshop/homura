# Spec — WebAuthn / FIDO2 认证（@homurajs/auth/webauthn）

## 要构建什么

- 目标：基于 WebAuthn/FIDO2/Passkey 的无密码认证，作为 OIDC/TextPassword 的补充；支持
  同一用户绑定多把密钥、passkey 无用户名登录、密钥全生命周期管理。
- 依赖：`@simplewebauthn/server` ^11 作为 **optional peer dep**，动态 import
- 子路径：`@homurajs/auth/webauthn`（独立入口，不用 WebAuthn 的 App 零依赖零负担）

## 行为

### 策略

```ts
new WebAuthProvider({
  rpId, rpName, origin, credentialStore, userStore, challengeKv,
  policy: {
    attestationType: 'none',        // 默认
    userVerification: 'preferred',  // 默认；'required' 时强制 UV
    residentKey: 'preferred',       // 默认；无用户名登录要求 'required'
    authenticatorAttachment?: 'platform' | 'cross-platform',
    timeoutMs?: number,
  },
})
```

> ⚠ `@simplewebauthn/server` 的 `verify*Response` 缺省 `requireUserVerification: true`；
> homura 显式传 `requireUserVerification = policy.userVerification === 'required'`，
> 否则 `'preferred'` 会被误当成强制 UV。

### 注册 ceremony（已登录用户添加凭证）

1. `POST /auth/webauthn/register/options` → 需已登录
   - 调用 `generateRegistrationOptions`（rpName/rpID/userID/userName/excludeCredentials + policy）
   - challenge 存入 TtlKv：随机 key `reg:${random}`，同时兼容旧 key `${userId}:register`
   - 返回 options JSON **附带 `challengeKey`**（客户端传给 `startRegistration`，verify 时回传）
2. `POST /auth/webauthn/register/verify` → 需已登录
   - body `{ response, displayName?, challengeKey? }`
   - challenge 一次性消费（有 key 用 key，否则回退旧 key）
   - 调用 `verifyRegistrationResponse` 验证 attestation
   - 提取 credential（id/publicKey/counter/deviceType/backedUp）→ 存入 webauthn_credentials 表

### 认证 ceremony（未登录用户登录）

1. `POST /auth/webauthn/auth/options`
   - 可选传入 userId（缩小 allowCredentials 范围）
   - 调用 `generateAuthenticationOptions`，返回 `{ options, challengeKey }`
   - challenge 存入 TtlKv：随机 key `auth:${random}`（已知用户）或 `anon:${random}`（无用户名）；
     已知用户额外写旧 `${userId}:auth` 兼容
   - **稳定 binding cookie**：首次下发随机 `homura_wa_bind`（HttpOnly/SameSite=Lax/30d），
     challenge 记录存为 `{ challenge, binding }`；多标签页共享同一 binding、各自 challengeKey 不冲突
2. `POST /auth/webauthn/auth/verify`
   - body `{ response, challengeKey?, userId? }`
   - `challengeBinding: 'cookie'`（默认）时要求 bind cookie 存在且与记录匹配
   - 按 credentialId（response.id）查凭证 → 找 user
   - 已知用户流程传 `userId` 时校验 `cred.userId === userId`（防“A 的 options + B 的凭证”绕过）
   - 调用 `verifyAuthenticationResponse` 验证 assertion → 更新 counter + lastUsedAt → 创建 session → cookies + 200 JSON

> ⚠ **challengeKey 必须回传（匿名流程）**：匿名 options 阶段还不知道是哪个用户/凭证，
> challenge 只能存在随机 key 下；verify 阶段按 response.id 反查凭证，两条腿必须靠回传的 key 对齐。
> 历史 bug：旧实现匿名 challenge 存 `anon:xxx` 但 verify 只按 `${cred.userId}:auth` 取、
> 且 API 不接受 key 回传 → discoverable credential 登录永远失败（provider.test.ts 已锁）。

### 凭证管理

- `GET /auth/webauthn/credentials` → 列表（id/displayName/deviceType/backedUp/createdAt/lastUsedAt）
- `POST /auth/webauthn/credentials/rename` → body `{ credentialId, displayName }`（只能改自己的）
- `POST /auth/webauthn/credentials/delete` → body `{ credentialId }`（只能删自己的）
  - `allowDeleteLastCredential(userId)` 钩子返回 false 时，删最后一把 → 409 `{ error: 'last_credential' }`
  - App 可在此检查是否还有密码/OIDC 等其它登录方式

### 安全

- 所有 POST route 校验 `Origin` 头（存在时必须命中 `webauthn.allowedOrigins`）
- `challengeBinding: 'cookie'` 防登录 CSRF：跨站 POST 因 SameSite=Lax 不带 binding cookie
- 已知用户流程强制凭证归属校验
- 类型化 `WebAuthnError`（user_not_found/challenge_expired/credential_not_found/credential_not_owned/registration_failed/authentication_failed/unsupported），路由返回 `{ error, code?, message? }`

## 存储

- `webauthn_credentials` 表（PK = credentialId base64url，1:N users）
- 列名显式 snake_case：id / user_id / public_key / counter / device_type / backed_up / transports / display_name / created_at / last_used_at
- 索引 `webauthn_creds_user_idx (user_id)`
- `last_used_at` 为可空 epoch 毫秒，认证成功时写入

## 配置

- `AUTH_WEBAUTHN_ENABLED`（默认 false）
- `AUTH_WEBAUTHN_RP_ID`（域名，如 app.example.com）
- `AUTH_WEBAUTHN_RP_NAME`（显示名，如 "My App"）
- `AUTH_WEBAUTHN_ORIGIN`（允许的 origin，如 https://app.example.com；多 origin 逗号分隔）

> 模板接线（templates/hono-react `buildAuth`）：`AUTH_WEBAUTHN_ENABLED=true` 且配齐
> `RP_ID`/`ORIGIN` 时，构造 `WebAuthProvider`（challenge 复用 OIDC state 的 TtlKv，
> policy.residentKey = 'required'）并把 `createWebAuthnRoutes` 挂进 authRoutes；
> 缺 RP_ID/ORIGIN 则告警且不挂载。

## 依赖策略

- `@simplewebauthn/server` ^11 是 optional peer dep（测试时用 devDependency 安装）
- 动态 import 在 `provider.ts` 内部（`await import('@simplewebauthn/server')`）
- `@simplewebauthn/browser` 由 App 前端直接安装（SDK 不管客户端）
- `AuthenticatorTransportFuture` 类型本地定义（避免类型包依赖）

## 测试

- `provider.test.ts`：mock 库，锁 challengeKey 契约、多密钥、rename、归属、binding
- `provider.real.test.ts`：`test-authenticator.ts` 用 Node crypto + 最小 CBOR 构造真实
  `none` attestation/assertion，走真实 `@simplewebauthn/server` 验签（注册、两把 key、
  无用户名登录、counter/lastUsedAt、expectedUserId、binding、防重放）
- `routes.test.ts`：真实 Hono 路由，bind cookie 缺失/Origin 不匹配/注册/列表/rename/删除/
  最后一把凭证 409/无用户名登录签发双 cookie

## 验收标准

- [x] 注册 ceremony 全流程（真实 attestation 验签）→ 凭证入库
- [x] 认证 challengeKey 契约：匿名随机 key、verify 回传命中；不回传则失败；已知用户旧 key 兼容
- [x] counter 更新 + lastUsedAt 写入；counter 未前进拒绝
- [x] challenge 一次性消费：同 key 二次 verify 失败
- [x] 多凭证：同一用户注册/列出多把 key
- [x] 凭证隔离：用户只能改名/删除自己的凭证
- [x] 无用户名（discoverable credential）登录
- [x] 已知用户流程凭证归属校验（expectedUserId）
- [x] challenge binding cookie 匹配/缺失拒绝；Origin 不匹配拒绝
- [x] 最后一个凭证删除守卫（钩子）
- [x] 不装 @simplewebauthn/server 时主包不受影响（动态 import）
