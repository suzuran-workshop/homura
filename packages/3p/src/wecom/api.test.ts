/**
 * WecomClient 单测 —— 桩解析**完整 URL**，精确断言 host / path / method / query / body，
 * 并按企微真实响应形状（HTTP 200 + errcode + 顶层/包裹键）校验解析与归一。
 * 桩只能证明「代码符合我以为的契约」；端点是否存在，由 api.live.test.ts 兜底。
 */
import { describe, expect, it, vi } from 'vitest'
import { WecomCorpTokenManager } from './corp-token.js'
import { WecomClient } from './api.js'
import { WecomError } from './error.js'
import { createWecomPlatform } from './index.js'
import { supports } from '../index.js'

interface ParsedReq {
  host: string
  path: string
  method: string
  query: URLSearchParams
  headers: Record<string, string>
  body?: Record<string, unknown>
}

type Responder = (req: ParsedReq) => { status: number; json: unknown }

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** 精确桩：gettoken 自动应答（可按序返回多个 token），其余交给 responder；calls 供断言端点与认证 */
function stubWecom(respond: Responder, opts?: { gettoken?: () => unknown }) {
  const calls: ParsedReq[] = []
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url))
    const parsed: ParsedReq = {
      host: u.host,
      path: u.pathname,
      method: init?.method ?? 'GET',
      query: u.searchParams,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    }
    calls.push(parsed)
    if (parsed.path === '/cgi-bin/gettoken') {
      return json(200, opts?.gettoken ? opts.gettoken() : { errcode: 0, errmsg: 'ok', access_token: 'corp-tok', expires_in: 7200 })
    }
    const r = respond(parsed)
    return json(r.status, r.json)
  })
  return { calls, mock: fetchImpl, fetchImpl: fetchImpl as unknown as typeof fetch }
}

function makeClient(stub: ReturnType<typeof stubWecom>, opts?: { timeoutMs?: number }) {
  const corp = new WecomCorpTokenManager({ corpId: 'wwcorp', corpSecret: 'sec', fetchImpl: stub.fetchImpl })
  return new WecomClient(corp, { fetchImpl: stub.fetchImpl, ...opts })
}

type TableEntry = { status?: number; json?: unknown; handler?: (req: ParsedReq) => { status: number; json: unknown } }
const byPath = (table: Record<string, TableEntry>): Responder => (req) => {
  const hit = table[req.path]
  if (!hit) return { status: 200, json: { errcode: 0, errmsg: 'ok' } }
  if (hit.handler) return hit.handler(req)
  return { status: hit.status ?? 200, json: hit.json }
}

const ok = (extra: Record<string, unknown> = {}) => ({ json: { errcode: 0, errmsg: 'ok', ...extra } })

// ── 认证传输 ──────────────────────────────────────────────
describe('认证传输', () => {
  it('所有 cgi-bin 请求：access_token 走 query 参数，无认证 header', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/user/get': ok({ userid: 'u1', name: '张三' }) }))
    const c = makeClient(stub)
    await c.getUserDetail('u1')
    const call = stub.calls.find((x) => x.path === '/cgi-bin/user/get')!
    expect(call.host).toBe('qyapi.weixin.qq.com')
    expect(call.query.get('access_token')).toBe('corp-tok')
    expect(call.query.get('userid')).toBe('u1')
    expect(Object.keys(call.headers).some((h) => /token|auth/i.test(h))).toBe(false)
  })

  it('gettoken：corpid/corpsecret 编码正确', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/user/get': ok({ userid: 'u1' }) }))
    const c = makeClient(stub)
    await c.getUserDetail('u1')
    const gt = stub.calls.find((x) => x.path === '/cgi-bin/gettoken')!
    expect(gt.query.get('corpid')).toBe('wwcorp')
    expect(gt.query.get('corpsecret')).toBe('sec')
  })
})

// ── 应用消息（同步）────────────────────────────────────────
describe('应用消息 message/send（同步，final 即终态）', () => {
  it('端点/touser 竖线拼接/agentid/markdown 体拼装 + 返回 taskId 与 final', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/message/send': ok() }))
    const c = makeClient(stub)
    const r = await c.sendWorkMessage({
      agentId: '1000002',
      userIds: ['u1', 'u2'],
      msg: { type: 'markdown', content: { title: '值周扣分', text: '# 三(2)班 -1' } },
    })
    expect(r.taskId).toMatch(/^wecom-/)
    expect(r.final).toEqual({
      failedUserIds: [], forbiddenUserIds: [], invalidUserIds: [], invalidDeptIds: [],
      readUserIds: [], unreadUserIds: ['u1', 'u2'],
    })
    const call = stub.calls.find((x) => x.path === '/cgi-bin/message/send')!
    expect(call.method).toBe('POST')
    expect(call.headers['content-type']).toBe('application/json')
    expect(call.body).toMatchObject({ touser: 'u1|u2', agentid: 1000002, msgtype: 'markdown', markdown: { content: '值周扣分\n# 三(2)班 -1' } })
    expect(call.body!['enable_duplicate_check']).toBe(0)
  })

  it('text / link→textcard 形状映射正确', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/message/send': ok() }))
    const c = makeClient(stub)
    await c.sendWorkMessage({ agentId: '1', userIds: ['u1'], msg: { type: 'text', content: { text: '你好' } } })
    await c.sendWorkMessage({
      agentId: '1', userIds: ['u1'],
      msg: { type: 'link', content: { title: '扣分通知', text: '三(2)班 -1', messageUrl: 'https://x/appeal' } },
    })
    const sends = stub.calls.filter((x) => x.path === '/cgi-bin/message/send')
    expect(sends[0]!.body).toMatchObject({ msgtype: 'text', text: { content: '你好' } })
    expect(sends[1]!.body).toMatchObject({
      msgtype: 'textcard',
      textcard: { title: '扣分通知', description: '三(2)班 -1', url: 'https://x/appeal', btntxt: '详情' },
    })
  })

  it('markdown 无 title 时不加首行', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/message/send': ok() }))
    await makeClient(stub).sendWorkMessage({ agentId: '1', userIds: ['u1'], msg: { type: 'markdown', content: { title: '', text: '# 标题' } } })
    expect(stub.calls.find((x) => x.path === '/cgi-bin/message/send')!.body).toMatchObject({ markdown: { content: '# 标题' } })
  })

  it('oa（钉钉专属）→ WecomError(-3)，不发请求', async () => {
    const stub = stubWecom(byPath({}))
    await expect(
      makeClient(stub).sendWorkMessage({ agentId: '1', userIds: ['u1'], msg: { type: 'oa', content: {} } }),
    ).rejects.toMatchObject({ errcode: -3 })
    expect(stub.calls.some((x) => x.path === '/cgi-bin/message/send')).toBe(false)
  })

  it('空 userIds / 空 agentId → WecomError(-1)，不吞信息不吞错误', async () => {
    const stub = stubWecom(byPath({}))
    const c = makeClient(stub)
    await expect(c.sendWorkMessage({ agentId: '1', userIds: [], msg: { type: 'text', content: { text: 'x' } } })).rejects.toMatchObject({ errcode: -1 })
    await expect(c.sendWorkMessage({ agentId: '', userIds: ['u1'], msg: { type: 'text', content: { text: 'x' } } })).rejects.toMatchObject({ errcode: -1 })
    expect(stub.calls.some((x) => x.path === '/cgi-bin/message/send')).toBe(false)
  })

  it('invaliduser / invalidparty 竖线拆分 → final.invalidUserIds / invalidDeptIds，受理者归 unread', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/message/send': ok({ invaliduser: 'bad1|bad2', invalidparty: '3|4' }) }))
    const r = await makeClient(stub).sendWorkMessage({
      agentId: '1', userIds: ['ok1', 'bad1', 'bad2'], msg: { type: 'text', content: { text: 'x' } },
    })
    expect(r.final!.invalidUserIds).toEqual(['bad1', 'bad2'])
    expect(r.final!.invalidDeptIds).toEqual([3, 4])
    expect(r.final!.unreadUserIds).toEqual(['ok1'])
  })

  it('getSendResult / getSendProgress：返回发送时记下的终态；未知 taskId → -2', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/message/send': ok({ invaliduser: 'bad1' }) }))
    const c = makeClient(stub)
    const { taskId } = await c.sendWorkMessage({ agentId: '1', userIds: ['ok1', 'bad1'], msg: { type: 'text', content: { text: 'x' } } })
    expect(await c.getSendResult('1', taskId)).toMatchObject({ invalidUserIds: ['bad1'], unreadUserIds: ['ok1'] })
    expect(await c.getSendProgress('1', taskId)).toEqual({ percent: 100, status: 2 })
    await expect(c.getSendResult('1', 'wecom-unknown')).rejects.toMatchObject({ errcode: -2 })
    // 回执查询不产生网络请求（本地缓存）
    expect(stub.calls.filter((x) => x.path !== '/cgi-bin/gettoken')).toHaveLength(1)
  })
})

// ── 通讯录 ─────────────────────────────────────────────────
describe('通讯录', () => {
  it('getUserDetail：/cgi-bin/user/get，position→title、avatar→avatarUrl、biz_mail 兜底 email、department→deptIdList', async () => {
    const stub = stubWecom(byPath({
      '/cgi-bin/user/get': ok({ userid: 'zhangsan', name: '张三', position: '班主任', avatar: 'http://a/v.png', mobile: '13800000000', biz_mail: 'z@corp.com', department: [1, 2], open_userid: 'oX' }),
    }))
    const u = await makeClient(stub).getUserDetail('zhangsan')
    expect(u).toEqual({
      userid: 'zhangsan', name: '张三', title: '班主任', avatarUrl: 'http://a/v.png', mobile: '13800000000', email: 'z@corp.com', deptIdList: [1, 2],
    })
    expect(stub.calls.find((x) => x.path === '/cgi-bin/user/get')!.query.get('userid')).toBe('zhangsan')
  })

  it('getUserDetail：响应无 userid（企微对不存在的 userid 可能返 errcode 0 空体）→ 60111', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/user/get': ok({}) }))
    await expect(makeClient(stub).getUserDetail('nobody')).rejects.toMatchObject({ errcode: 60111 })
  })

  it('❌ live 实测回归：listDeptUsers 走 user/simplelist（user/list 用数字 department_id 实测返空）', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/user/simplelist': ok({ userlist: [{ userid: 'u1', name: 'A', department: 1 }, { userid: 'u2', name: 'B', department: 1 }] }) }))
    const r = await makeClient(stub).listDeptUsers(1, { cursor: 0, size: 100 })
    expect(r.users.map((u) => u.userid)).toEqual(['u1', 'u2'])
    expect(r.hasMore).toBe(false)
    expect(r.nextCursor).toBeUndefined()
    const call = stub.calls.find((x) => x.path === '/cgi-bin/user/simplelist')!
    expect(call.query.get('department_id')).toBe('1')
    expect(call.query.get('fetch_child')).toBe('0')
  })

  it('❌ live 实测回归：simplelist 部门只有 name_en 没有 name → 回退 name_en，不得渲染 undefined', async () => {
    const stub = stubWecom(byPath({
      '/cgi-bin/department/simplelist': ok({ department_id: [{ id: 1, name_en: '党政办公室' }, { id: 2, name_en: '德育管理中心', parentid: 1 }] }),
    }))
    expect(await makeClient(stub).listSubDepts(1)).toEqual([{ deptId: 2, name: '德育管理中心', parentDeptId: 1 }])
    const snap = await makeClient(stub).fetchAllContacts()
    expect(snap.depts.map((d) => d.name)).toContain('党政办公室')
    expect(snap.depts.every((d) => typeof d.name === 'string' && d.name.length > 0)).toBe(true)
  })

  it('listSubDepts：department/simplelist（数据在 department_id）返回全量部门，只回直接下级', async () => {
    const stub = stubWecom(byPath({
      '/cgi-bin/department/simplelist': ok({ department_id: [{ id: 1, name: '根' }, { id: 2, name: '一年级', parentid: 1 }, { id: 3, name: '一(1)班', parentid: 2 }] }),
    }))
    const subs = await makeClient(stub).listSubDepts(1)
    expect(subs).toEqual([{ deptId: 2, name: '一年级', parentDeptId: 1 }])
    const call = stub.calls.find((x) => x.path === '/cgi-bin/department/simplelist')!
    expect(call.query.get('access_token')).toBe('corp-tok')
    expect([...call.query.keys()].sort()).toEqual(['access_token'])
  })

  it('getDeptDetail：数据在 department 键，id 为 string 归一 number，根部门 parentid=0 归一 undefined；缺失 → 60003', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/department/get': ok({ department: { id: '2', name: '一年级', parentid: 1 } }) }))
    expect(await makeClient(stub).getDeptDetail(2)).toEqual({ deptId: 2, name: '一年级', parentDeptId: 1 })
    const stubRoot = stubWecom(byPath({ '/cgi-bin/department/get': { handler: deptDetail } }))
    expect(await makeClient(stubRoot).getDeptDetail(1)).toEqual({ deptId: 1, name: '锦绣小学', parentDeptId: undefined })
    // live 实测：department/get 返回 department_leader（年级部门即年级组长）
    const stubLeader = stubWecom(byPath({ '/cgi-bin/department/get': { json: { errcode: 0, errmsg: 'ok', department: { id: '9', name: '一年级', parentid: 22, department_leader: ['13865921241'] } } } }))
    expect(await makeClient(stubLeader).getDeptDetail(9)).toEqual({ deptId: 9, name: '一年级', parentDeptId: 22, leaderUserIds: ['13865921241'] })
    const stub2 = stubWecom(byPath({ '/cgi-bin/department/get': ok({}) }))
    await expect(makeClient(stub2).getDeptDetail(99)).rejects.toMatchObject({ errcode: 60003 })
  })

  it('getUserByMobile：/cgi-bin/user/getuserid?mobile，取顶层 userid；无 → 60111', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/user/getuserid': ok({ userid: 'zhangsan' }) }))
    expect(await makeClient(stub).getUserByMobile('13800000000')).toBe('zhangsan')
    expect(stub.calls.find((x) => x.path === '/cgi-bin/user/getuserid')!.query.get('mobile')).toBe('13800000000')
    const stub2 = stubWecom(byPath({ '/cgi-bin/user/getuserid': ok({}) }))
    await expect(makeClient(stub2).getUserByMobile('0')).rejects.toMatchObject({ errcode: 60111 })
  })

  it('listAdmins：企微无开放接口 → WecomError(-3)', async () => {
    await expect(makeClient(stubWecom(byPath({}))).listAdmins()).rejects.toMatchObject({ errcode: -3 })
  })
})

// ── fetchAllContacts ───────────────────────────────────────
// live 实测形状：simplelist 的 id 为 number、数据键为 department_id；department/get 的 id 为 string、根 parentid=0
const TREE = {
  errcode: 0, errmsg: 'ok',
  department_id: [{ id: 1, name: '锦绣小学' }, { id: 2, name: '一年级组', parentid: 1 }, { id: 3, name: '二年级组', parentid: 1 }],
}
const ROOT_DETAIL = { errcode: 0, errmsg: 'ok', department: { id: '1', name: '锦绣小学', parentid: 0 } }
/** simplelist 只给 name_en，真实名/负责人来自 department/get（按 id 返回） */
const DEPT_DETAILS = {
  '1': ROOT_DETAIL,
  '2': { errcode: 0, errmsg: 'ok', department: { id: '2', name: '一年级组', parentid: 1, department_leader: ['t1'] } },
  '3': { errcode: 0, errmsg: 'ok', department: { id: '3', name: '二年级组', parentid: 1 } },
}
const deptDetail = (req) => ({ status: 200, json: DEPT_DETAILS[req.query.get('id') ?? ''] ?? { errcode: 0, errmsg: 'ok' } })
const USERS = {
  errcode: 0, errmsg: 'ok',
  userlist: [
    { userid: 't1', name: '李老师', department: [2], position: '班主任', mobile: '13800000001' },
    { userid: 't2', name: '王老师', department: [3] },
    { userid: 's1', name: '值周生', department: [2, 3] },
  ],
}

describe('fetchAllContacts 一口气拉全（根详情 + simplelist 部门 + simplelist 成员）', () => {
  it('department/get(root) + department/simplelist + user/simplelist(department_id=root&fetch_child=1)，去重、不重复部门、部门人数按成员统计、truncated=false', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/department/get': { handler: deptDetail }, '/cgi-bin/department/simplelist': { json: TREE }, '/cgi-bin/user/simplelist': { json: USERS } }))
    const progress: unknown[] = []
    const snap = await makeClient(stub).fetchAllContacts({ onProgress: (p) => progress.push(p) })
    expect(snap.depts.map((d) => d.deptId)).toEqual([1, 2, 3])
    expect(snap.depts.find((d) => d.deptId === 2)!.memberCount).toBe(2)
    expect(snap.depts.find((d) => d.deptId === 3)!.memberCount).toBe(2)
    expect(snap.users.map((u) => u.userid).sort()).toEqual(['s1', 't1', 't2'])
    expect(snap.truncated).toBe(false)
    expect(progress).toEqual([{ depts: 3, users: 3 }])
    const paths = stub.calls.filter((x) => x.path !== '/cgi-bin/gettoken').map((x) => x.path)
    // 根详情 + simplelist + 每个部门一次 department/get（补真实名/负责人）+ 成员
    expect(paths[0]).toBe('/cgi-bin/department/get')
    expect(paths.filter((x) => x === '/cgi-bin/department/get')).toHaveLength(4)
    expect(paths).toContain('/cgi-bin/department/simplelist')
    expect(paths).toContain('/cgi-bin/user/simplelist')
    // live 实测：simplelist 只有 name_en，真实名称来自 department/get；负责人 department_leader 一并带回
    expect(snap.depts.find((d) => d.deptId === 2)).toMatchObject({ name: '一年级组', leaderUserIds: ['t1'] })
    expect(snap.depts.find((d) => d.deptId === 3)).toMatchObject({ name: '二年级组' })
    expect(snap.depts.find((d) => d.deptId === 3)!.leaderUserIds).toBeUndefined()
    const ul = stub.calls.find((x) => x.path === '/cgi-bin/user/simplelist')!
    expect(ul.query.get('fetch_child')).toBe('1')
    expect(ul.query.get('department_id')).toBe('1')
  })

  it('成员列表失败（60011 无权限）→ 记入 errors 且 truncated=true，部门照常返回', async () => {
    const stub = stubWecom(byPath({
      '/cgi-bin/department/get': { handler: deptDetail },
      '/cgi-bin/department/simplelist': { json: TREE },
      '/cgi-bin/user/simplelist': { json: { errcode: 60011, errmsg: 'no privilege' } },
    }))
    const snap = await makeClient(stub).fetchAllContacts()
    expect(snap.depts).toHaveLength(3)
    expect(snap.users).toEqual([])
    expect(snap.truncated).toBe(true)
    expect(snap.errors[0]).toMatchObject({ deptId: 1 })
    expect(snap.errors[0]!.message).toMatch(/60011/)
  })

  it('❌ live 实测回归：不存在的部门接口静默返空 → 0 条必须记为失败，不得静默当成成功', async () => {
    const stub = stubWecom(byPath({
      '/cgi-bin/department/get': { handler: deptDetail },
      '/cgi-bin/department/simplelist': { json: { errcode: 0, errmsg: 'ok' } },
      '/cgi-bin/user/simplelist': { json: { errcode: 0, errmsg: 'ok' } },
    }))
    const snap = await makeClient(stub).fetchAllContacts()
    expect(snap.truncated).toBe(true)
    expect(snap.errors).toHaveLength(2)
    expect(snap.errors.map((e) => e.message).join(' ')).toMatch(/0 个部门[\s\S]*0 个成员/)
  })

  it('不含 includeFamily 时不触碰 school/* 端点', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/department/get': { handler: deptDetail }, '/cgi-bin/department/simplelist': { json: TREE }, '/cgi-bin/user/simplelist': { json: USERS } }))
    const snap = await makeClient(stub).fetchAllContacts()
    expect(snap.family).toBeUndefined()
    expect(stub.calls.some((x) => x.path.startsWith('/cgi-bin/school/'))).toBe(false)
  })

  it('家校：school/department/list 报错（无权限）→ 降级 available=false，企业部分不受影响', async () => {
    const stub = stubWecom(byPath({
      '/cgi-bin/department/get': { handler: deptDetail },
      '/cgi-bin/department/simplelist': { json: TREE },
      '/cgi-bin/user/simplelist': { json: USERS },
      '/cgi-bin/school/department/list': { json: { errcode: 60011, errmsg: 'no privilege' } },
    }))
    const snap = await makeClient(stub).fetchAllContacts({ includeFamily: true })
    expect(snap.family?.available).toBe(false)
    expect(snap.family?.reason).toMatch(/家校沟通/)
    expect(snap.users).toHaveLength(3)
  })

  it('家校：best-effort 解析 departments(partyid) 与学生/家长 userid，next_offset 翻页', async () => {
    const stub = stubWecom(byPath({
      '/cgi-bin/department/get': { handler: deptDetail },
      '/cgi-bin/department/simplelist': { json: TREE },
      '/cgi-bin/user/simplelist': { json: USERS },
      '/cgi-bin/school/department/list': { json: { errcode: 0, departments: [{ partyid: 10, name: '本部', parent_partyid: 1 }] } },
    }))
    // 学生两页、家长一页：按 user_type + offset 区分；其余路径（gettoken/simplelist/user/list/school department）走原桩
    const originalImpl = stub.mock.getMockImplementation()!
    stub.mock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url))
      if (u.pathname === '/cgi-bin/school/user/list') {
        const type = u.searchParams.get('user_type')
        const offset = u.searchParams.get('offset')
        if (type === '1' && offset === '0') return json(200, { errcode: 0, next_offset: 100, users: [{ user_type: 1, student: { student_userid: 'stu1', name: '学生甲' } }] })
        if (type === '1') return json(200, { errcode: 0, next_offset: 200, users: [] })
        return json(200, { errcode: 0, users: [{ user_type: 2, parent: { parent_userid: 'par1', mobile: '13900000000' } }] })
      }
      return originalImpl(url, init)
    })
    const snap = await makeClient(stub).fetchAllContacts({ includeFamily: true })
    expect(snap.family?.available).toBe(true)
    expect(snap.family?.depts).toEqual([{ deptId: 10, name: '本部', parentDeptId: 1 }])
    expect(snap.family?.users?.map((u) => u.userid)).toEqual(['stu1', 'par1'])
  })
})

// ── 错误约定与 token 重试 ──────────────────────────────────
describe('错误约定与 token 重试', () => {
  it('errcode≠0（HTTP 200）→ 归一为 WecomError（含 errmsg）', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/user/get': { json: { errcode: 60111, errmsg: 'userid not found' } } }))
    const err = (await makeClient(stub).getUserDetail('x').catch((e: unknown) => e)) as WecomError
    expect(err).toBeInstanceOf(WecomError)
    expect(err.errcode).toBe(60111)
    expect(err.errmsg).toBe('userid not found')
    expect(err.message).toContain('wecom 60111')
  })

  it('token 失效（42001）→ invalidate + 重试一次成功；gettoken 共两次', async () => {
    let n = 0
    const stub = stubWecom(
      (req) => (req.query.get('access_token') === 'tok-1' ? { status: 200, json: { errcode: 42001, errmsg: 'access_token expired' } } : { status: 200, json: ok({ userid: 'u1' }).json }),
      { gettoken: () => ({ errcode: 0, errmsg: 'ok', access_token: n++ === 0 ? 'tok-1' : 'tok-2', expires_in: 7200 }) },
    )
    const u = await makeClient(stub).getUserDetail('u1')
    expect(u.userid).toBe('u1')
    expect(stub.calls.filter((x) => x.path === '/cgi-bin/gettoken')).toHaveLength(2)
    expect(stub.calls.filter((x) => x.path === '/cgi-bin/user/get').map((x) => x.query.get('access_token'))).toEqual(['tok-1', 'tok-2'])
  })

  it('权限错误（60011）不触发 token 重试', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/user/get': { json: { errcode: 60011, errmsg: 'no privilege' } } }))
    await expect(makeClient(stub).getUserDetail('u1')).rejects.toMatchObject({ errcode: 60011 })
    expect(stub.calls.filter((x) => x.path === '/cgi-bin/gettoken')).toHaveLength(1)
  })

  it('网络错误/超时 → WecomError(-1)，不误触发 token 重试', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/cgi-bin/gettoken')) return json(200, { errcode: 0, access_token: 'corp-tok' })
      throw new Error('fetch failed')
    })
    const corp = new WecomCorpTokenManager({ corpId: 'wwcorp', corpSecret: 'sec', fetchImpl: fetchImpl as unknown as typeof fetch })
    const c = new WecomClient(corp, { fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(c.getUserDetail('u1')).rejects.toMatchObject({ errcode: -1 })
    expect(fetchImpl).toHaveBeenCalledTimes(2) // gettoken + 一次失败的业务请求，无重试
  })

  it('非 2xx 且非 JSON → 按 HTTP 状态归一', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/cgi-bin/gettoken')) return json(200, { errcode: 0, access_token: 'corp-tok' })
      return new Response('<html>502 Bad Gateway</html>', { status: 502 })
    })
    const corp = new WecomCorpTokenManager({ corpId: 'wwcorp', corpSecret: 'sec', fetchImpl: fetchImpl as unknown as typeof fetch })
    const c = new WecomClient(corp, { fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(c.getUserDetail('u1')).rejects.toMatchObject({ errcode: 502 })
  })
})

// ── createWecomPlatform ────────────────────────────────────
describe('createWecomPlatform — 能力声明 + supports', () => {
  it('无 oauth 配置 → capabilities = [message, contacts]（不含 approval/apps/oauth）', () => {
    const p = createWecomPlatform({ corpId: 'ww', corpSecret: 's' })
    expect(p.name).toBe('wecom')
    expect(p.capabilities).toEqual(['message', 'contacts'])
    expect(supports(p, 'approval')).toBe(false)
    expect(supports(p, 'apps')).toBe(false)
    expect(supports(p, 'oauth')).toBe(false)
  })

  it('oauthOrgId + oauthBaseUrl → 追加 oauth 能力，预设按 orgId/baseUrl 拼装', () => {
    const p = createWecomPlatform({ corpId: 'ww', corpSecret: 's', oauthOrgId: 'jpsy', oauthBaseUrl: 'https://wecom.auth.example.com/' })
    expect(p.capabilities).toContain('oauth')
    if (!supports(p, 'oauth')) throw new Error('oauth 未声明')
    expect(p.oauth().issuer).toBe('https://wecom.auth.example.com/jpsy')
    expect(p.oauth().endpoints.tokenUrl).toBe('https://wecom.auth.example.com/jpsy/token')
  })

  it('只给 oauthOrgId 不给 oauthBaseUrl → 构造期抛错（半配置 fail-fast）', () => {
    expect(() => createWecomPlatform({ corpId: 'ww', corpSecret: 's', oauthOrgId: 'jpsy' })).toThrow(/oauthBaseUrl/)
  })

  it('config.agentId 兜底：sendWorkMessage 未传 agentId 时用之', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/message/send': ok() }))
    const p = createWecomPlatform({ corpId: 'ww', corpSecret: 's', agentId: '1000078', fetchImpl: stub.fetchImpl })
    if (!supports(p, 'message')) throw new Error('message 未声明')
    await p.sendWorkMessage({ agentId: '', userIds: ['u1'], msg: { type: 'text', content: { text: 'x' } } })
    expect(stub.calls.find((x) => x.path === '/cgi-bin/message/send')!.body!.agentid).toBe(1000078)
  })

  it('supports 收窄后可安全调用能力方法；final 可用于同步判定', async () => {
    const stub = stubWecom(byPath({ '/cgi-bin/message/send': ok({ invaliduser: 'ghost' }) }))
    const p = createWecomPlatform({ corpId: 'ww', corpSecret: 's', agentId: '1', fetchImpl: stub.fetchImpl })
    if (!supports(p, 'message')) throw new Error('message 未声明')
    const r = await p.sendWorkMessage({ agentId: '1', userIds: ['u1', 'ghost'], msg: { type: 'text', content: { text: 'x' } } })
    expect(r.final?.invalidUserIds).toEqual(['ghost'])
  })
})
