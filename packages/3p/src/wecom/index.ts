/**
 * @homurajs/3p/wecom：企业微信平台实现。
 *
 * 能力按配置动态声明：
 *  - message/contacts：配了 corpId/corpSecret 即声明（2026-12-02 真实凭证 live 验证：
 *    gettoken / message/send（同步，final 即终态）/ user·department 读 / 手机号反查全部可达）。
 *  - oauth：仅在 oauthOrgId + oauthBaseUrl（oidc-wecom 组织与部署地址）都配置时声明。
 *  - 不声明 approval（企微审批为另一套 OA 接口，本轮不做）、apps（无「列出应用」接口，
 *    agentid 在后台直接可见，也无需发现）。
 */
import type { Capability, ThirdPartyPlatform } from '../index.js'
import { WecomCorpTokenManager } from './corp-token.js'
import { WecomClient } from './api.js'
import { wecomOidc, type WecomAccountType } from './oauth.js'

export { WecomCorpTokenManager } from './corp-token.js'
export { WecomClient } from './api.js'
export { WecomError } from './error.js'
export type { WecomClientOptions } from './api.js'
export { wecomOidc } from './oauth.js'
export type { WecomAccountType, WecomOidcOptions } from './oauth.js'

export interface WecomPlatformConfig {
  /** 企业 CorpID（企业微信管理后台 → 我的企业 → 企业信息） */
  corpId: string
  /** 自建应用 Secret（管理后台 → 应用管理 → 该应用） */
  corpSecret: string
  /** 自建应用 agentid（message/send 必需；sendWorkMessage 未显式传时用之兜底） */
  agentId?: string
  /** oidc-wecom（../oidc-wecom）的组织标识；与 oauthBaseUrl 同时配置才声明 oauth 能力 */
  oauthOrgId?: string
  /** oidc-wecom 部署地址（如 https://wecom.auth.example.com）；按租户独立部署，无可假定的缺省，故无默认值 */
  oauthBaseUrl?: string
  /** 允许登录的企业微信身份类型（oidc-wecom userinfo.account_type 白名单），缺省 ['staff'] */
  oauthAccountTypes?: WecomAccountType[]
  fetchImpl?: typeof fetch
  /** 外呼超时（ms），缺省 15s；经 AbortSignal.timeout 施加 */
  timeoutMs?: number
}

export function createWecomPlatform(config: WecomPlatformConfig): ThirdPartyPlatform & {
  readonly client: WecomClient
} {
  // 半配置 fail-fast：只给 orgId 不给 baseUrl 会拼出错误 issuer，所有 id_token 验签静默失败，不如当场报错
  if (config.oauthOrgId && !config.oauthBaseUrl) {
    throw new Error('createWecomPlatform：配置了 oauthOrgId 就必须配置 oauthBaseUrl（oidc-wecom 部署地址，无缺省）')
  }
  const capabilities: Capability[] = ['message', 'contacts']
  if (config.oauthOrgId && config.oauthBaseUrl) capabilities.push('oauth')

  const corp = new WecomCorpTokenManager({
    corpId: config.corpId,
    corpSecret: config.corpSecret,
    fetchImpl: config.fetchImpl,
    timeoutMs: config.timeoutMs,
  })
  const client = new WecomClient(corp, { fetchImpl: config.fetchImpl, timeoutMs: config.timeoutMs })
  const defaultAgentId = config.agentId
  return {
    name: 'wecom',
    capabilities,
    client,
    ...(config.oauthOrgId && config.oauthBaseUrl
      ? {
          oauth: () =>
            wecomOidc({
              orgId: config.oauthOrgId!,
              baseUrl: config.oauthBaseUrl!,
              accountTypes: config.oauthAccountTypes,
            }),
        }
      : {}),
    // message：req 未带 agentId 时用 config.agentId 兜底（企微 message/send 必需 agentid）
    sendWorkMessage: (req) =>
      client.sendWorkMessage({ ...req, agentId: req.agentId || defaultAgentId || '' }),
    getSendResult: (agentId, taskId) => client.getSendResult(agentId || defaultAgentId || '', taskId),
    getSendProgress: (agentId, taskId) => client.getSendProgress(agentId || defaultAgentId || '', taskId),
    // contacts
    getUserDetail: (id) => client.getUserDetail(id),
    listDeptUsers: (deptId, opts) => client.listDeptUsers(deptId, opts),
    listSubDepts: (deptId) => client.listSubDepts(deptId),
    getDeptDetail: (deptId) => client.getDeptDetail(deptId),
    getUserByMobile: (mobile) => client.getUserByMobile(mobile),
    listAdmins: () => client.listAdmins(),
    fetchAllContacts: (opts) => client.fetchAllContacts(opts),
  }
}
