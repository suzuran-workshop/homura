/**
 * 企业微信真实凭证集成测试（live）—— 纠正桩测试假绿灯的根本手段。
 *
 * 门控：仅当 WECOM_LIVE_CORP_ID + WECOM_LIVE_CORP_SECRET 存在时运行，否则整组 skip。
 * 凭证**只从 env 读，绝不落盘、绝不打印**（日志里 mobile 等敏感值打码）。
 * 只跑只读接口 + 一次发给自己可控收件人的消息（可选，需 WECOM_LIVE_AGENT_ID + WECOM_LIVE_SELF_USERID）。
 *
 * 运行：
 *   WECOM_LIVE_CORP_ID=... WECOM_LIVE_CORP_SECRET=... \
 *   WECOM_LIVE_AGENT_ID=... WECOM_LIVE_SELF_USERID=... \
 *   npx vitest run packages/3p/src/wecom/api.live.test.ts
 */
import { describe, expect, it } from 'vitest'
import { createWecomPlatform } from './index.js'
import { supports } from '../index.js'

const CORP_ID = process.env.WECOM_LIVE_CORP_ID
const CORP_SECRET = process.env.WECOM_LIVE_CORP_SECRET
const AGENT_ID = process.env.WECOM_LIVE_AGENT_ID
const SELF_USERID = process.env.WECOM_LIVE_SELF_USERID

const live = Boolean(CORP_ID && CORP_SECRET)
const d = live ? describe : describe.skip

function mask(s: string | undefined): string {
  if (!s) return '(无)'
  return s.length <= 4 ? '****' : `${s.slice(0, 3)}****${s.slice(-2)}`
}

d('企业微信 live 集成（真实凭证）', () => {
  const platform = createWecomPlatform({
    corpId: CORP_ID!,
    corpSecret: CORP_SECRET!,
    agentId: AGENT_ID,
  })

  it('capabilities 含 message/contacts（不含 approval/apps）', () => {
    expect(platform.capabilities).toEqual(expect.arrayContaining(['message', 'contacts']))
    expect(platform.capabilities).not.toContain('approval')
    expect(platform.capabilities).not.toContain('apps')
  })

  it('fetchAllContacts：simplelist + user/list 两次请求拉全，按 userid 去重，部门人数统计', async () => {
    if (!supports(platform, 'contacts')) throw new Error('contacts 能力未声明')
    const snap = await platform.fetchAllContacts({ includeFamily: true })
    // 组织数据会变，故只断言结构性不变量，具体数字打印出来人工核对
    expect(snap.depts.length, '应拉到部门').toBeGreaterThan(0)
    expect(snap.users.length, '应拉到用户').toBeGreaterThan(0)
    const ids = snap.users.map((u) => u.userid)
    expect(new Set(ids).size, 'userid 应去重').toBe(ids.length)
    expect(snap.truncated, `不应有拉取失败：${JSON.stringify(snap.errors)}`).toBe(false)
    expect(snap.depts[0]!.deptId, '根部门应为 1').toBe(1)
    const total = snap.depts.reduce((n, dpt) => n + (dpt.memberCount ?? 0), 0)
    console.log(`  [live] fetchAllContacts → ${snap.depts.length} 部门 / ${snap.users.length} 用户（去重后）；部门人数合计 ${total}（含多部门重复计数）`)
    console.log(`  [live] 部门样例：`, snap.depts.slice(0, 6).map((x) => `${x.name}(${x.deptId}, ${x.memberCount}人)`).join(', '))
    const withMobile = snap.users.filter((u) => u.mobile).length
    console.log(`  [live] 带 mobile 的用户 ${withMobile} / ${snap.users.length}（为 0 说明应用无敏感信息权限，getUserByMobile 预期不可用）`)

    expect(snap.family, 'includeFamily 应返回 family 字段').toBeDefined()
    console.log(`  [live] 家校通讯录 → available=${snap.family?.available}${snap.family?.reason ? ` reason=${snap.family.reason}` : ` depts=${snap.family?.depts?.length ?? 0} users=${snap.family?.users?.length ?? 0}`}`)
  })

  it('getUserDetail（user/get 顶层形状）+ getUserByMobile 闭环（有 mobile 权限时）', async () => {
    if (!supports(platform, 'contacts')) throw new Error('contacts 能力未声明')
    const snap = await platform.fetchAllContacts()
    const any = snap.users[0]!
    const detail = await platform.getUserDetail(any.userid)
    expect(detail.userid).toBe(any.userid)
    console.log(`  [live] getUserDetail(${any.userid}) → name=${detail.name ?? '?'} title=${detail.title ?? '-'} mobile=${mask(detail.mobile)} deptIdList=${JSON.stringify(detail.deptIdList)}`)
    const withMobile = snap.users.find((u) => u.mobile) ?? (detail.mobile ? detail : undefined)
    if (!withMobile?.mobile) {
      console.log('  [live] 无带 mobile 的用户（无敏感信息权限），跳过 getUserByMobile 闭环')
      return
    }
    const back = await platform.getUserByMobile(withMobile.mobile)
    expect(back, '手机号反查应命中同一 userid').toBe(withMobile.userid)
    console.log(`  [live] getUserByMobile(${mask(withMobile.mobile)}) → ${back} ✓ 闭环`)
  })

  it('listSubDepts（直接下级）+ getDeptDetail（department 键）可达', async () => {
    if (!supports(platform, 'contacts')) throw new Error('contacts 能力未声明')
    const subs = await platform.listSubDepts(1)
    expect(Array.isArray(subs)).toBe(true)
    expect(subs.every((s) => s.parentDeptId === 1), 'listSubDepts 只应返回直接下级').toBe(true)
    console.log(`  [live] listSubDepts(1) → ${subs.length} 个子部门：`, subs.map((s) => `${s.name}(${s.deptId})`).join(', '))
    const dd = await platform.getDeptDetail(1)
    expect(dd.deptId).toBe(1)
    console.log(`  [live] getDeptDetail(1) → name=${dd.name} parentDeptId=${dd.parentDeptId ?? '-'}`)
  })

  it('listAdmins → 企微无此接口，应抛 WecomError(-3)', async () => {
    if (!supports(platform, 'contacts')) throw new Error('contacts 能力未声明')
    await expect(platform.listAdmins()).rejects.toMatchObject({ errcode: -3 })
  })

  // 发消息有副作用，仅当显式提供 AGENT_ID + SELF_USERID 时跑，且只发给自己
  const canSend = Boolean(AGENT_ID && SELF_USERID && supports(platform, 'message'))
  const sendD = canSend ? it : it.skip

  sendD('sendWorkMessage：真发一条给自己，final 即终态（同步，无需轮询）', async () => {
    const m = platform
    if (!supports(m, 'message')) throw new Error('message 能力未声明')
    const receipt = await m.sendWorkMessage({
      agentId: AGENT_ID!,
      userIds: [SELF_USERID!],
      msg: { type: 'text', content: { text: '【@homurajs/3p live 验证】这是一条来自 live 测试的企业微信应用消息，可忽略。' } },
    })
    expect(receipt.taskId).toBeTruthy()
    expect(receipt.final, '企微为同步平台，final 必须存在').toBeDefined()
    console.log(`  [live] sendWorkMessage → taskId=${receipt.taskId.slice(0, 14)}… invalid=${JSON.stringify(receipt.final!.invalidUserIds)} unread=${receipt.final!.unreadUserIds.length}`)
    expect(receipt.final!.invalidUserIds, '自己的 userid 不应无效').not.toContain(SELF_USERID!)
    expect(receipt.final!.unreadUserIds, '自己应在已受理列表').toContain(SELF_USERID!)
    // 兼容轮询式调用方：getSendResult 应返回同一终态
    expect(await m.getSendResult(AGENT_ID!, receipt.taskId)).toEqual(receipt.final)
  })
})
