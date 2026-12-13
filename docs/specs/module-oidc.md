# Spec — OIDC 客户端（@homurajs/auth + @homurajs/3p 预设）

## 要构建什么
- 目标：通用标准 OIDC Authorization Code Flow 客户端（id_token 验签 + sub 交叉核对）；
  钉钉登录经 ../oidc-dingtalk（v2.0.0，OIDC Provider：discovery + id_token HS256）
- 子路径：`@homurajs/auth`（OidcClient 从主入口导出）

## 行为
- `authorizeUrl(returnTo?)`：state（16B base64url）入 TtlKv（TTL 5min，value=returnTo），拼 authorize URL（client_id/redirect_uri/response_type=code/scope（缺省 openid）/extraParams）
- `callback({code, state})`：kv.take(state) 一次性消费（未命中拒绝；allowNoState=true 显式 dev 放行）→ POST tokenUrl（form: grant_type/code/redirect_uri + 客户端认证）→ **id_token 验签**（算法白名单；对称算法密钥=clientSecret，非对称算法用 jwksUri）→ GET userinfoUrl（Bearer）→ mapUser → **userinfo.sub 与 id_token.sub 交叉核对**（不一致即 sub_mismatch 拒绝）
- 错误：统一 `OidcError`（code：invalid_state/missing_code/token_failed/userinfo_failed/missing_id_token/id_token_invalid/sub_mismatch/map_failed），App 可按 code 渲染友好页；hono 路由映射 401 `{ error: 'oidc_failed', code }`
- **Identity Resolver**：callback 路由拿到 IdP 的 AuthUser 后，调用 identityResolver.resolve(provider, idpSub, profile) → local user。默认实现 createDefaultIdentityResolver 在 oidc_identity_links 查 link → 有则返回已有 user → 无则 JIT 建户+建 link（jit 默认 true，可配 false 拒绝未知身份）。目录白名单准入用 createDirectoryProvisioningResolver（见 ADR-026）。session 的 sub 是 local user.id
- 路径统一 /auth/oidc/*（authorize/callback）；requireAuth 缺省 loginPath 同步

## id_token 验签（ADR-030）

`OidcClientConfig` 新增可选字段，默认保持 ADR-027 的 HS256 严格行为：

| 字段 | 默认 | 说明 |
|---|---|---|
| `signingAlgs` | `['HS256']` | 算法白名单（必传 `algorithms`，防 `alg: none` 降级） |
| `jwksUri` | — | 非对称算法必需；通常来自 discovery 的 `jwks_uri` |
| `jwksResolver` | `createRemoteJWKSet` | 测试注入口（可换 `createLocalJWKSet`） |
| `requireIdToken` | `true` | false 时允许无 id_token、仅靠 userinfo 解析身份 |
| `requireUserinfo` | `true` | false 且无 userinfo 端点时回退 id_token claims |
| `tokenEndpointAuthMethod` | `'post'` | `'basic'` 时用 `Authorization: Basic`，body 不再重复 client_id/secret |

- 含对称算法（HS256/384/512）→ key = `clientSecret`，算法白名单取对称子集；
- 仅非对称（RS256/ES256…）→ key = JWKS（缺 `jwksUri` 构造即失败）；
- 同时存在 id_token 与 userinfo 时仍做 sub 交叉核对；
- `requireIdToken:false` 时必须能拿到 userinfo（否则 `userinfo_failed`）；
- 非标准 provider 的兼容开关由 App 显式开启（momoi 即如此），库默认严格。

## 上游契约快照（oidc-dingtalk v2.0.0，3p/dingtalk/oauth.ts 消费）
> ⚠ 已实读 ../oidc-dingtalk/src/index.ts 核对。

- `GET /:orgId/.well-known/openid-configuration` → discovery（issuer/端点/HS256）
- `GET /:orgId/authorize` → 302 钉钉授权页（透传 state）
- `POST /:orgId/token`（form `code=...`）→ `{ access_token, token_type: 'bearer', expires_in, id_token }`
  （id_token：HS256，iss=`<base>/<orgId>`，sub=钉钉企业 userid，aud=clientId，name/picture）
- `GET /:orgId/userinfo`（Bearer）→ `{ sub, name, email, picture }`（sub 与 id_token 同源同值）
- 默认 baseUrl https://dingtalk.auth.xrl.im；仅 code flow、无 refresh、无 nonce（ADR-005 @oidc-dingtalk）
- **映射责任在 3p 预设的 mapUser**：`sub←sub / nickname←name / avatarUrl←picture`（picture 空串归一 undefined）

## 输入 / 输出
- 输入：OidcClientConfig（issuer+endpoints 来自 3p 预设或 App discovery；stateKv 由 core 注入）
- 输出：`callback()` → `{ user: AuthUser, returnTo, claims }`；claims 为验签后的 id_token payload
  （无 id_token 的宽松路径合成最小 claims，保持返回形状稳定）

## 验收标准
- [x] fetchImpl 桩全流程测试（authorize→token→验签→userinfo→交叉核对→mapUser，form 编码 + Bearer 头断言）
- [x] id_token 篡改/错 issuer/错 aud/过期 拒绝；缺 id_token 拒绝；sub 交叉核对拒绝
- [x] HS256 默认路径不变；`signingAlgs` 白名单显式传给 `jwtVerify`
- [x] RS256 + 本地 JWKS 验签成功；错误签名/缺 jwksUri 拒绝
- [x] `requireIdToken:false` 的 userinfo 回退；`requireUserinfo:false` 的 claims 回退
- [x] `client_secret_basic` token 请求（Authorization 头、body 不重复凭据）
- [x] state 过期/重放/伪造/缺失拒绝；allowNoState 显式 opt-in
- [x] 实读 oidc-dingtalk 源码核对 token/id_token/userinfo 字段，3p 预设快照测试固化
