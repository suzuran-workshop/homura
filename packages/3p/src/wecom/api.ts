/**
 * 企业微信 API 统一请求器（qyapi.weixin.qq.com/cgi-bin/*）。
 *
 * ── 约定（与钉钉的差异决定实现形态；2026-12-02 据官方文档 + 真实凭证 live 测试核对）──
 *  1. 认证：**全部**接口只认 `?access_token=` 查询参数（与钉钉 topapi 同形，没有 v1.0 那种 header 分流）。
 *  2. 判错：HTTP 200 + `errcode !== 0` 即失败；成功数据直接在顶层（不像钉钉 topapi 包在 result 里）。
 *     例外：department/get 的数据包在 `department` 键、department/simplelist 在 `department_id` 数组、user/simplelist 在 `userlist`。
 *  3. token 失效精确信号：40014（不合法的 access_token）/ 42001（已过期）/ 40001（secret 或 token 非法）。
 *     若真是 secret 错，刷新本身会在 gettoken 处失败并抛出，不会无限重试。
 *  4. message/send 是**同步**接口：errcode:0 即受理，无效收件人（invaliduser/invalidparty/invalidtag）
 *     当场返回；没有异步任务、没有回执接口。已受理 ≈ 已投递到客户端（是否已读不可知）。
 *     为兼容轮询式调用方，发送结果按本地 taskId 缓存，getSendResult 直接返回该终态。
 *  5. 通讯录（2026-12-02 真实企业 live 逐接口实测，勿凭文档印象改）：
 *     - 部门：**只有** department/simplelist（无参数，返回全部部门）——数据在 `department_id` 数组；
 *       department/list 在此环境**不存在**（HTTP 404 空体，抛 JSON 解析错）。
 *     - 成员：**只有** user/simplelist?department_id=1&fetch_child=1（一次返回全部成员）——数据在 `userlist`；
 *       user/list **必须**带 department_id（只给 fetch_child=1 → 60003 department not found）。
 *     - user/simplelist 的成员字段是精简版（无 email/avatar/mobile/deptIdList；department 为单个 number），
 *       敏感字段需开通权限后由 user/list 补全——本轮不补。
 *     - department/get 的 id 为 **string**（"1"）。
 *     任一列表请求返回 0 条即视为失败：不存在的接口可能静默返空，绝不能把「0 条」当成真相。
 *  6. 家校通讯录是独立 API（school/*），与钉钉的 -7 保留子树同义：best-effort 探测，无权限降级不抛错。
 *  7. listAdmins：企微无开放接口（管理员只在管理后台可见），抛 WecomError(-3)。
 *  8. 服务器出口 IP 必须在应用「企业可信IP」内，否则 gettoken 返 60020。
 */
import { randomUUID } from 'node:crypto'
import type {
  AdminUser,
  ContactsSnapshot,
  FamilyContacts,
  FetchAllContactsOptions,
  PlatformDept,
  PlatformMessage,
  PlatformUserDetail,
  SendReceipt,
  SendResult,
  SendProgress,
  WorkMessageRequest,
} from '../index.js'
import type { WecomCorpTokenManager } from './corp-token.js'
import { WecomError } from './error.js'

const WECOM_API = 'https://qyapi.weixin.qq.com'

/** token 失效的精确信号（不用 errmsg 模糊匹配） */
const TOKEN_INVALID_ERRCODES = new Set([
  40014, // 不合法的 access_token
  42001, // access_token 已过期
  40001, // 不合法的 secret 或是 access_token 非法（secret 真错时 gettoken 先失败，不会无限重试）
])

/** 同步发送结果的本地缓存上限（为兼容轮询式调用方而保留；超出淘汰最旧） */
const RESULT_CACHE_MAX = 2000

export interface WecomClientOptions {
  fetchImpl?: typeof fetch
  /** 外呼超时（ms），缺省 15s */
  timeoutMs?: number
}

/** 企微成员原始形状（user/get 与 user/list 同形，list 可能缺敏感字段） */
interface RawWecomUser {
  userid: string
  name?: string
  position?: string
  avatar?: string
  mobile?: string
  email?: string
  biz_mail?: string
  department?: number[]
  open_userid?: string
}

interface RawWecomDept {
  /** simplelist 返回 number，department/get 返回 string——按 number 归一 */
  id?: number | string
  /** department/get 返回 name；department/simplelist 实测返回 name_en 且无 name（2026-12-02 live），两者都接 */
  name?: string
  name_en?: string
  /** 根部门的 parentid 为 0（不是缺省） */
  parentid?: number | string
  /** department/get 实测返回 department_leader（userid 数组） */
  department_leader?: string[]
}

function normalizeUser(u: RawWecomUser): PlatformUserDetail {
  return {
    userid: u.userid,
    name: u.name,
    title: u.position,
    avatarUrl: u.avatar,
    mobile: u.mobile,
    email: u.email || u.biz_mail,
    deptIdList: u.department,
  }
}

/** 企微用 `a|b|c` 竖线拼接返回无效 id 列表 */
function splitIds(s: unknown): string[] {
  return typeof s === 'string' && s.length > 0 ? s.split('|').filter(Boolean) : []
}

export class WecomClient {
  private fetchImpl: typeof fetch
  private timeoutMs: number
  /** 本地 taskId → 发送终态（企微无异步任务，此缓存只为让 getSendResult 对轮询式调用方可用） */
  private results = new Map<string, SendResult>()

  constructor(
    private corp: WecomCorpTokenManager,
    opts?: WecomClientOptions,
  ) {
    this.fetchImpl = opts?.fetchImpl ?? fetch
    this.timeoutMs = opts?.timeoutMs ?? 15_000
  }

  // ── 应用消息（同步）───────────────────────────────────────
  /**
   * POST /cgi-bin/message/send。返回 SendReceipt：final 已是终态（企微同步）。
   * invaliduser 为不存在的 userid；已受理者归入 unreadUserIds（企微普通消息无已读回执）。
   * touser 上限 1000（企微限制），超出由调用方分批。
   */
  async sendWorkMessage(req: WorkMessageRequest): Promise<SendReceipt> {
    // 绝不过滤空应发人 / 空 agentId（企微返 invalid参数，不吞信息不吞错误）
    if (!req.userIds || req.userIds.length === 0) {
      throw new WecomError(-1, 'userIds 不能为空')
    }
    if (!req.agentId) {
      throw new WecomError(-1, 'agentId 不能为空（企微 message/send 必需 agentid）')
    }
    const data = await this.post<{ invaliduser?: string; invalidparty?: string; invalidtag?: string }>(
      '/cgi-bin/message/send',
      {},
      { ...buildMsgBody(req.msg), touser: req.userIds.join('|'), agentid: Number(req.agentId), enable_duplicate_check: 0 },
    )
    const invalidUserIds = splitIds(data.invaliduser)
    const final: SendResult = {
      failedUserIds: [],
      forbiddenUserIds: [],
      invalidUserIds,
      invalidDeptIds: splitIds(data.invalidparty)
        .map((s) => Number(s))
        .filter((n) => Number.isFinite(n)),
      readUserIds: [],
      unreadUserIds: req.userIds.filter((id) => !invalidUserIds.includes(id)),
    }
    const taskId = `wecom-${randomUUID()}`
    this.remember(taskId, final)
    return { taskId, final }
  }

  /** 企微无异步任务：返回发送时记下的终态；进程重启后不可查 */
  async getSendResult(_agentId: string, taskId: string): Promise<SendResult> {
    const r = this.results.get(taskId)
    if (!r) {
      throw new WecomError(-2, '企微消息结果在发送时即已确定（见 SendReceipt.final），该 taskId 不可查（可能进程已重启）')
    }
    return r
  }

  /** 企微无异步任务：能查到结果即为已完成 */
  async getSendProgress(agentId: string, taskId: string): Promise<SendProgress> {
    await this.getSendResult(agentId, taskId)
    return { percent: 100, status: 2 }
  }

  private remember(taskId: string, r: SendResult): void {
    if (this.results.size >= RESULT_CACHE_MAX) {
      const oldest = this.results.keys().next().value
      if (oldest !== undefined) this.results.delete(oldest)
    }
    this.results.set(taskId, r)
  }

  // ── 通讯录 ────────────────────────────────────────────────
  /** GET /cgi-bin/user/get（按 userid）。实测 errcode:60111=userid 不存在。 */
  async getUserDetail(userid: string): Promise<PlatformUserDetail> {
    const data = await this.get<RawWecomUser>('/cgi-bin/user/get', { userid })
    if (!data.userid) throw new WecomError(60111, '找不到该用户')
    return normalizeUser(data)
  }

  /**
   * 部门成员，**无游标翻页**（企微一次返回该部门全部成员）。
   * 2026-12-02 live：user/list 用数字 department_id 返回空列表，user/simplelist + fetch_child=0 才给出直属成员，
   * 故此处走 simplelist（字段为精简版，无 email/avatar/mobile/deptIdList——需要这些字段用 getUserDetail）。
   * 契约里的 cursor/size 对企微无意义，恒返回 hasMore=false。
   */
  async listDeptUsers(
    deptId: number,
    _opts?: { cursor?: number; size?: number },
  ): Promise<{ users: PlatformUserDetail[]; nextCursor?: number; hasMore?: boolean }> {
    const data = await this.get<{ userlist?: RawWecomUser[] }>('/cgi-bin/user/simplelist', {
      department_id: String(deptId),
      fetch_child: '0',
    })
    return { users: (data.userlist ?? []).map(normalizeUser), hasMore: false }
  }

  /** 直属子部门：department/simplelist 返回全部部门，此处按 parentid 过滤出直接下级（与钉钉 listsub 语义一致） */
  async listSubDepts(deptId: number): Promise<PlatformDept[]> {
    const tree = await this.listAllDepts()
    return tree.filter((d) => d.parentDeptId === deptId)
  }

  /** GET /cgi-bin/department/get（数据包在 department 键）。企微不返回部门人数，memberCount 不填。 */
  async getDeptDetail(deptId: number): Promise<PlatformDept> {
    const data = await this.get<{ department?: RawWecomDept }>('/cgi-bin/department/get', { id: String(deptId) })
    const d = data.department
    if (!d) throw new WecomError(60003, '部门不存在')
    const id = Number(d.id)
    // 根部门 parentid=0，归一为 undefined（与钉钉契约一致：根无父）
    const parent = d.parentid !== undefined && Number(d.parentid) !== 0 ? Number(d.parentid) : undefined
    return {
      deptId: id,
      name: d.name ?? d.name_en ?? `部门 ${id}`,
      parentDeptId: parent,
      leaderUserIds: Array.isArray(d.department_leader) && d.department_leader.length > 0 ? d.department_leader : undefined,
    }
  }

  /** GET /cgi-bin/user/getuserid（按手机号反查；需「通过手机号获取 userid」权限）。 */
  async getUserByMobile(mobile: string): Promise<string> {
    const data = await this.get<{ userid?: string }>('/cgi-bin/user/getuserid', { mobile })
    if (!data.userid) throw new WecomError(60111, '手机号未匹配到用户')
    return data.userid
  }

  /** 企微无管理员列表开放接口（管理员只在管理后台可见） */
  async listAdmins(): Promise<AdminUser[]> {
    throw new WecomError(-3, '企业微信无管理员列表开放接口')
  }

  // ── 全量通讯录（高层编排）─────────────────────────────────
  /**
   * 一口气拉完整个企业通讯录：department/simplelist（全量部门）+ user/simplelist?department_id=root&fetch_child=1（企业全部成员）。
   * 按 userid 去重；部门人数按成员 department 字段统计（企微接口不返回）。
   * userPageSize / concurrency 对企微无意义（无翻页、无 BFS），接受但忽略。
   * 任一请求失败记入 errors（truncated=true），另一部分照常返回（尽力而为）。
   */
  async fetchAllContacts(opts: FetchAllContactsOptions = {}): Promise<ContactsSnapshot> {
    const root = opts.rootDeptId ?? 1
    const depts: PlatformDept[] = []
    const users = new Map<string, PlatformUserDetail>()
    const errors: Array<{ deptId: number; message: string }> = []

    // 根部门不存在时 department/get 仍返根，故先确认根可读
    try {
      depts.push(await this.getDeptDetail(root))
    } catch (e) {
      errors.push({ deptId: root, message: errMessage(e) })
    }
    try {
      const tree = await this.listAllDepts()
      if (tree.length === 0) throw new WecomError(-1, 'department/simplelist 返回 0 个部门（异常）')
      // simplelist 只给 name_en（中文企业为空），真实名称与负责人须逐部门 department/get（live 实测）。
      // 个别部门失败不中断：回退 simplelist 的占位名，记入 errors。
      const detailed = await Promise.all(tree.map(async (d) => {
        try {
          const full = await this.getDeptDetail(d.deptId)
          return { ...d, name: full.name, leaderUserIds: full.leaderUserIds }
        } catch (e) {
          errors.push({ deptId: d.deptId, message: errMessage(e) })
          return d
        }
      }))
      for (const d of detailed) if (!depts.some((x) => x.deptId === d.deptId)) depts.push(d)
    } catch (e) {
      errors.push({ deptId: root, message: errMessage(e) })
    }
    try {
      // user/simplelist + 根部门 + fetch_child=1 = 企业全部成员（user/list 必须带 department_id，见文件头）
      const data = await this.get<{ userlist?: RawWecomUser[] }>('/cgi-bin/user/simplelist', {
        department_id: String(root),
        fetch_child: '1',
      })
      if ((data.userlist ?? []).length === 0) throw new WecomError(-1, 'user/simplelist 返回 0 个成员（异常）')
      for (const u of data.userlist ?? []) users.set(u.userid, normalizeUser(u))
    } catch (e) {
      errors.push({ deptId: root, message: errMessage(e) })
    }

    const memberCount = new Map<number, number>()
    for (const u of users.values()) {
      for (const d of u.deptIdList ?? []) memberCount.set(d, (memberCount.get(d) ?? 0) + 1)
    }
    for (const d of depts) d.memberCount = memberCount.get(d.deptId) ?? 0
    opts.onProgress?.({ depts: depts.length, users: users.size })

    const snapshot: ContactsSnapshot = {
      depts,
      users: [...users.values()],
      truncated: errors.length > 0,
      errors,
    }
    if (opts.includeFamily) snapshot.family = await this.probeFamilyContacts()
    return snapshot
  }

  /** GET /cgi-bin/department/simplelist（无参数，返回全部部门；数据在 department_id 数组） */
  private async listAllDepts(): Promise<PlatformDept[]> {
    const data = await this.get<{ department_id?: RawWecomDept[] }>('/cgi-bin/department/simplelist', {})
    return (data.department_id ?? [])
      .filter((d) => d.id !== undefined)
      .map((d) => ({
        deptId: Number(d.id),
        name: d.name ?? d.name_en ?? `部门 ${d.id}`,
        parentDeptId: d.parentid !== undefined ? Number(d.parentid) : undefined,
      }))
  }

  /**
   * 家校通讯录探测（best-effort + 降级）。
   * 家校是独立 API：GET school/department/list（不传 id 返回全部校区/部门，键 partyid/parent_partyid）、
   * GET school/user/list?department_id=&user_type=&offset=&limit=（user_type 1=学生 2=家长 3=教职工，
   * 学生身份在 student.student_userid、家长在 parent.parent_userid）。
   * 需应用被配置进「家校沟通 - 读取家校通讯录的应用」；无权限时 errcode≠0 → 降级 available=false 不抛错。
   * ⚠ 成功路径的响应形状以官方文档为准、未经真实家校企业实测，解析为 best-effort（live 测试会打印键名校准）。
   */
  private async probeFamilyContacts(): Promise<FamilyContacts> {
    try {
      const deptData = await this.get<{
        departments?: Array<{ partyid: number; name: string; parent_partyid?: number }>
      }>('/cgi-bin/school/department/list', {})
      const depts: PlatformDept[] = (deptData.departments ?? []).map((d) => ({
        deptId: d.partyid,
        name: d.name,
        parentDeptId: d.parent_partyid,
      }))
      const users: PlatformUserDetail[] = []
      const rootParty = depts[0]?.deptId ?? 1
      for (const [userType, pick] of [
        [1, (x: Record<string, unknown>) => pickUserId(x['student'], 'student_userid')],
        [2, (x: Record<string, unknown>) => pickUserId(x['parent'], 'parent_userid')],
      ] as const) {
        let offset = 0
        for (;;) {
          const page = await this.get<{ next_offset?: number; users?: Array<Record<string, unknown>> }>(
            '/cgi-bin/school/user/list',
            { department_id: String(rootParty), user_type: String(userType), offset: String(offset), limit: '100' },
          )
          for (const x of page.users ?? []) {
            const id = pick(x)
            if (id) users.push({ userid: id, deptIdList: [rootParty] })
          }
          if (page.next_offset === undefined || (page.users ?? []).length === 0) break
          offset = page.next_offset
        }
      }
      return { available: true, depts, users }
    } catch (e) {
      const msg = errMessage(e)
      return {
        available: false,
        reason: `家校通讯录不可用（企微返回：${msg}）。最常见原因是应用未被加入「家校沟通 - 读取家校通讯录的应用」，请在企业微信管理后台配置后重试。`,
      }
    }
  }

  // ── 内部：统一请求（query 认证 + errcode 判错 + token 失效重试一次）──
  private async get<T>(path: string, query: Record<string, string>): Promise<T> {
    return this.request<T>('GET', path, query)
  }

  private async post<T>(path: string, query: Record<string, string>, body: Record<string, unknown>): Promise<T> {
    return this.request<T>('POST', path, query, body)
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    query: Record<string, string>,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const accessToken = await this.corp.getAccessToken()
    try {
      return await this.doRequest<T>(method, path, accessToken, query, body)
    } catch (e: unknown) {
      // 仅精确的 token 失效信号才 invalidate + 重试一次（权限类错误不在此列，避免无谓重试）
      if (e instanceof WecomError && TOKEN_INVALID_ERRCODES.has(e.errcode)) {
        this.corp.invalidate()
        const newToken = await this.corp.getAccessToken()
        return this.doRequest<T>(method, path, newToken, query, body)
      }
      throw e
    }
  }

  private async doRequest<T>(
    method: 'GET' | 'POST',
    path: string,
    accessToken: string,
    query: Record<string, string>,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const q = new URLSearchParams(query)
    q.set('access_token', accessToken)
    const url = `${WECOM_API}${path}?${q.toString()}`

    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (e: unknown) {
      // 超时（AbortSignal.timeout）或网络错误 → 归一为 WecomError(-1，不触发 token 重试)
      throw new WecomError(-1, e instanceof Error ? e.message : String(e), url)
    }

    // 非 2xx 且非 JSON（网关/限流页面）→ 按 HTTP 状态归一；企微正常业务错误仍走下面的 errcode
    const j = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (j === null) {
      if (!res.ok) throw new WecomError(res.status, res.statusText || 'non-JSON response', url)
      throw new WecomError(-1, '响应不是 JSON', url)
    }
    const errcode = j['errcode']
    if (errcode !== undefined && errcode !== 0) {
      throw new WecomError(Number(errcode), String(j['errmsg'] ?? ''), url)
    }
    return j as T
  }
}

function pickUserId(raw: unknown, key: string): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const id = (raw as Record<string, unknown>)[key]
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 企微应用消息体拼装：text / markdown（企微只有 content，title 作为首行并入）/ link→textcard。
 * oa 为钉钉专属，企微不支持。
 */
function buildMsgBody(msg: PlatformMessage): Record<string, unknown> {
  switch (msg.type) {
    case 'text':
      return { msgtype: 'text', text: { content: msg.content.text } }
    case 'markdown':
      return {
        msgtype: 'markdown',
        markdown: { content: msg.content.title ? `${msg.content.title}\n${msg.content.text}` : msg.content.text },
      }
    case 'link':
      return {
        msgtype: 'textcard',
        textcard: {
          title: msg.content.title,
          description: msg.content.text,
          url: msg.content.messageUrl,
          btntxt: '详情',
        },
      }
    case 'oa':
      throw new WecomError(-3, '企微不支持 oa 消息类型（钉钉专属）')
    default:
      throw new WecomError(-3, `不支持的消息类型: ${(msg as { type: string }).type}`)
  }
}
