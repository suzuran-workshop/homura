import { describe, expect, it, vi } from 'vitest'
import { WecomCorpTokenManager } from './corp-token.js'
import { WecomError } from './error.js'

/** 桩：按序返回 token，记录调用次数与 URL */
function tokenServer(tokens: Array<{ access_token?: string; errcode?: number; errmsg?: string; expires_in?: number }>) {
  const calls: string[] = []
  let i = 0
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    calls.push(String(url))
    const t = tokens[Math.min(i, tokens.length - 1)]!
    i++
    return new Response(JSON.stringify({ expires_in: 7200, ...t }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch }
}

describe('WecomCorpTokenManager', () => {
  it('gettoken 端点与参数正确（corpid/corpsecret 编码）', async () => {
    const s = tokenServer([{ access_token: 'tok1' }])
    const m = new WecomCorpTokenManager({ corpId: 'ww&x', corpSecret: 'se c', fetchImpl: s.fetchImpl })
    await m.getAccessToken()
    expect(s.calls[0]).toContain('https://qyapi.weixin.qq.com/cgi-bin/gettoken?')
    expect(s.calls[0]).toContain('corpid=ww%26x')
    expect(s.calls[0]).toContain('corpsecret=se%20c')
  })

  it('TTL 内多次调用只请求一次（缓存）', async () => {
    const s = tokenServer([{ access_token: 'tok1' }])
    let now = 1_000_000
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 's', fetchImpl: s.fetchImpl, now: () => now })
    const a = await m.getAccessToken()
    const b = await m.getAccessToken()
    expect(a).toBe('tok1')
    expect(b).toBe('tok1')
    expect(s.calls).toHaveLength(1)
  })

  it('提前 300s 刷新：距过期不足 5 分钟即重取', async () => {
    let now = 1_000_000
    const s = tokenServer([{ access_token: 'tok1' }, { access_token: 'tok2' }])
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 's', fetchImpl: s.fetchImpl, now: () => now })
    expect(await m.getAccessToken()).toBe('tok1')
    now += 7200_000 - 200_000 // 距过期 200s < 300s 余量
    expect(await m.getAccessToken()).toBe('tok2')
    expect(s.calls).toHaveLength(2)
  })

  it('expires_in 按响应计算（不写死 7200）', async () => {
    let now = 0
    const s = tokenServer([{ access_token: 'tok1', expires_in: 100 }])
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 's', fetchImpl: s.fetchImpl, now: () => now })
    await m.getAccessToken()
    now = 100_000 - 299_000 + 1000 // 100s 有效期早已过
    await m.getAccessToken()
    expect(s.calls).toHaveLength(2)
  })

  it('single-flight：并发多次调用共享同一个 pending 请求', async () => {
    const s = tokenServer([{ access_token: 'tok1' }])
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 's', fetchImpl: s.fetchImpl })
    const rs = await Promise.all([m.getAccessToken(), m.getAccessToken(), m.getAccessToken()])
    expect(rs).toEqual(['tok1', 'tok1', 'tok1'])
    expect(s.calls).toHaveLength(1)
  })

  it('invalidate 后下次调用强制刷新', async () => {
    const s = tokenServer([{ access_token: 'tok1' }, { access_token: 'tok2' }])
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 's', fetchImpl: s.fetchImpl })
    expect(await m.getAccessToken()).toBe('tok1')
    m.invalidate()
    expect(await m.getAccessToken()).toBe('tok2')
    expect(s.calls).toHaveLength(2)
  })

  it('gettoken errcode≠0（40001 secret 错 / 60020 非可信 IP）→ WecomError 透传', async () => {
    const s = tokenServer([{ errcode: 40001, errmsg: 'invalid credential' }])
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 'bad', fetchImpl: s.fetchImpl })
    await expect(m.getAccessToken()).rejects.toBeInstanceOf(WecomError)
    await expect(m.getAccessToken()).rejects.toMatchObject({ errcode: 40001 })
  })

  it('网络错误/超时 → WecomError(-1)', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('boom')
    })
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 's', fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(m.getAccessToken()).rejects.toMatchObject({ errcode: -1 })
  })

  it('刷新失败但旧 token 仍在有效期内 → 返回旧 token（韧性兜底）', async () => {
    let now = 1_000_000
    const s = tokenServer([{ access_token: 'tok1' }, { errcode: 40001, errmsg: 'busy' }])
    const m = new WecomCorpTokenManager({ corpId: 'ww', corpSecret: 's', fetchImpl: s.fetchImpl, now: () => now })
    expect(await m.getAccessToken()).toBe('tok1')
    now += 7200_000 - 200_000 // 进入提前刷新窗口，但旧 token 还有 200s 有效
    expect(await m.getAccessToken()).toBe('tok1')
    expect(s.calls).toHaveLength(2)
  })
})
