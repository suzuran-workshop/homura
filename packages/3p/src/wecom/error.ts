/**
 * 企业微信开放平台错误。
 *
 * 企微所有 cgi-bin 接口约定：HTTP 200 + `{ errcode, errmsg }`，errcode !== 0 即失败
 * （与钉钉 topapi 同形）。errcode 取值：
 *  - 企微官方错误码原样透传（如 40014 不合法的 access_token、42001 access_token 已过期、
 *    60011 没有通讯录权限、60111 userid 找不到）
 *  - `-1` 本地约定：网络错误 / 超时（不触发 token 重试）
 *  - `-2` 本地约定：同步平台的本地任务 id 不可查（进程重启后）
 *  - `-3` 本地约定：该能力企微无对应开放接口（如 listAdmins）
 */
export class WecomError extends Error {
  constructor(
    public readonly errcode: number,
    public readonly errmsg: string,
    public readonly url?: string,
  ) {
    super(`wecom ${errcode}: ${errmsg}`)
    this.name = 'WecomError'
  }
}
