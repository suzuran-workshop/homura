import { describe, expect, it } from 'vitest'
import { wecomOidc } from './oauth.js'

describe('wecomOidc 预设', () => {
  it('端点与 issuer 按 baseUrl + orgId 拼装（去尾斜杠 / 去首尾斜杠）', () => {
    const p = wecomOidc({ orgId: '/jpsy/', baseUrl: 'https://wecom.auth.example.com/' })
    expect(p.issuer).toBe('https://wecom.auth.example.com/jpsy')
    expect(p.endpoints.authorizeUrl).toBe('https://wecom.auth.example.com/jpsy/authorize')
    expect(p.endpoints.tokenUrl).toBe('https://wecom.auth.example.com/jpsy/token')
    expect(p.endpoints.userinfoUrl).toBe('https://wecom.auth.example.com/jpsy/userinfo')
  })

  it('mapUser：oidc-wecom Profile（实读源码核对）→ sub / name→nickname / picture→avatarUrl', () => {
    const p = wecomOidc({ orgId: 'o', baseUrl: 'https://x' })
    expect(
      p.mapUser({ sub: 'staff|zhangsan', account_type: 'staff', name: '张三', preferred_username: 'zhangsan', picture: 'http://a/p.png' }),
    ).toEqual({ sub: 'staff|zhangsan', nickname: '张三', avatarUrl: 'http://a/p.png' })
  })

  it('mapUser：缺 name 退化 preferred_username；picture 空串归一 undefined', () => {
    const p = wecomOidc({ orgId: 'o', baseUrl: 'https://x' })
    expect(p.mapUser({ sub: 'staff|u1', account_type: 'staff', preferred_username: 'u1', picture: '' })).toEqual({
      sub: 'staff|u1', nickname: 'u1', avatarUrl: undefined,
    })
  })

  it('mapUser：缺 sub → 抛错；缺 account_type 按 staff 放行', () => {
    const p = wecomOidc({ orgId: 'o', baseUrl: 'https://x' })
    expect(() => p.mapUser({ name: 'x' })).toThrow(/sub/)
    expect(p.mapUser({ sub: 'staff|u2' })).toEqual({ sub: 'staff|u2', nickname: undefined, avatarUrl: undefined })
  })

  it('account_type 白名单：缺省仅 staff，parent/student/guest 拒绝；显式放开后放行', () => {
    const strict = wecomOidc({ orgId: 'o', baseUrl: 'https://x' })
    expect(() => strict.mapUser({ sub: 'parent|p1', account_type: 'parent' })).toThrow(/不允许登录/)
    expect(() => strict.mapUser({ sub: 'student|s1', account_type: 'student' })).toThrow(/accountTypes=staff/)
    expect(() => strict.mapUser({ sub: 'guest|g1', account_type: 'guest' })).toThrow(/不允许登录/)

    const open = wecomOidc({ orgId: 'o', baseUrl: 'https://x', accountTypes: ['staff', 'parent'] })
    expect(open.mapUser({ sub: 'parent|p1', account_type: 'parent', name: '家长' })).toEqual({ sub: 'parent|p1', nickname: '家长', avatarUrl: undefined })
    expect(() => open.mapUser({ sub: 'student|s1', account_type: 'student' })).toThrow(/accountTypes=staff,parent/)
  })
})
