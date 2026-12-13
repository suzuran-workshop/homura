/**
 * 测试用 WebAuthn authenticator —— 不依赖浏览器/真实硬件。
 *
 * 用 Node crypto 生成 P-256 密钥，手工构造 CBOR attestationObject 与 assertion，
 * 让 @simplewebauthn/server 走真实验签路径（而不是 vi.mock）。
 *
 * 仅测试使用；不是包入口，不会进入 dist。
 */
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import type { AuthenticationResponse, RegistrationResponse } from './provider.js'

const b64url = (b: Buffer): string => b.toString('base64url')

// ── 最小 CBOR 编码（只覆盖 COSE key / attestationObject 需要的类型）──

function cborHead(major: number, len: number): Buffer {
  if (len < 24) return Buffer.from([(major << 5) | len])
  if (len < 0x100) return Buffer.from([(major << 5) | 24, len])
  if (len < 0x10000) {
    const b = Buffer.alloc(3)
    b[0] = (major << 5) | 25
    b.writeUInt16BE(len, 1)
    return b
  }
  const b = Buffer.alloc(5)
  b[0] = (major << 5) | 26
  b.writeUInt32BE(len, 1)
  return b
}

function cborInt(n: number): Buffer {
  return n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n)
}

function cborBytes(bytes: Buffer): Buffer {
  return Buffer.concat([cborHead(2, bytes.length), bytes])
}

function cborText(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8')
  return Buffer.concat([cborHead(3, bytes.length), bytes])
}

function cborMap(entries: Array<[number | string, Buffer]>): Buffer {
  const parts: Buffer[] = [cborHead(5, entries.length)]
  for (const [key, value] of entries) {
    parts.push(typeof key === 'number' ? cborInt(key) : cborText(key))
    parts.push(value)
  }
  return Buffer.concat(parts)
}

function coseEc2PublicKey(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  return cborMap([
    [1, cborInt(2)], // kty: EC2
    [3, cborInt(-7)], // alg: ES256
    [-1, cborInt(1)], // crv: P-256
    [-2, cborBytes(Buffer.from(jwk.x, 'base64url'))],
    [-3, cborBytes(Buffer.from(jwk.y, 'base64url'))],
  ])
}

function sha256(...parts: Buffer[]): Buffer {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest()
}

export interface TestAuthenticatorOptions {
  rpId: string
  origin: string
  /** 自定义 credentialId（默认随机 16 字节） */
  credentialId?: Buffer
}

export interface TestAuthenticator {
  credentialId: string
  /** 生成 attestation response；challenge 来自 registration options */
  register(challenge: string): RegistrationResponse
  /** 生成 assertion response；counter 必须 > 注册时的 counter */
  authenticate(challenge: string, counter?: number): AuthenticationResponse
}

export function createTestAuthenticator(opts: TestAuthenticatorOptions): TestAuthenticator {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const credentialId = opts.credentialId ?? randomBytes(16)
  const credentialIdB64 = b64url(credentialId)
  const rpIdHash = sha256(Buffer.from(opts.rpId, 'utf8'))
  const coseKey = coseEc2PublicKey(publicKey)
  const aaguid = Buffer.alloc(16)
  let registerCounter = 1
  let authCounter = 1

  const clientData = (type: 'webauthn.create' | 'webauthn.get', challenge: string): Buffer =>
    Buffer.from(
      JSON.stringify({ type, challenge, origin: opts.origin, crossOrigin: false }),
      'utf8',
    )

  return {
    credentialId: credentialIdB64,

    register(challenge: string) {
      const clientDataJSON = clientData('webauthn.create', challenge)
      const credIdLen = Buffer.alloc(2)
      credIdLen.writeUInt16BE(credentialId.length, 0)
      const signCount = Buffer.alloc(4)
      signCount.writeUInt32BE(registerCounter++, 0)
      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([0x41]), // UP + AT
        signCount,
        aaguid,
        credIdLen,
        credentialId,
        coseKey,
      ])
      const attestationObject = cborMap([
        ['fmt', cborText('none')],
        ['attStmt', cborHead(5, 0)],
        ['authData', cborBytes(authData)],
      ])
      return {
        id: credentialIdB64,
        rawId: credentialIdB64,
        response: {
          clientDataJSON: b64url(clientDataJSON),
          attestationObject: b64url(attestationObject),
          transports: ['usb'],
        },
        type: 'public-key',
      }
    },

    authenticate(challenge: string, counter = ++authCounter) {
      authCounter = Math.max(authCounter, counter)
      const clientDataJSON = clientData('webauthn.get', challenge)
      const signCount = Buffer.alloc(4)
      signCount.writeUInt32BE(counter, 0)
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x01]), signCount]) // UP
      const signature = cryptoSign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), {
        key: privateKey,
        dsaEncoding: 'der',
      })
      return {
        id: credentialIdB64,
        rawId: credentialIdB64,
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authData),
          signature: b64url(signature),
          userHandle: null,
        },
        type: 'public-key',
      }
    },
  }
}
