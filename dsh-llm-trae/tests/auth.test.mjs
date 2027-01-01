import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  generateDeviceId,
  generateMachineId,
  generatePkce,
  parseCallbackUrl,
  TraeAuthManager,
  TraeCredentialStore,
} from '../lib/auth.js'

test('PKCE and identity helpers produce valid formats', () => {
  const mid = generateMachineId()
  assert.match(mid, /^[0-9a-f]{64}$/)
  const did = generateDeviceId()
  assert.match(did, /^[1-9]\d{14}$/)
  const { verifier, challenge } = generatePkce()
  assert.ok(verifier.length >= 43)
  assert.ok(challenge.length >= 43)
})

test('parseCallbackUrl supports refreshToken, userJwt, and authCodeInfo', () => {
  const a = parseCallbackUrl('http://127.0.0.1:9001/authorize?refreshToken=rt-1&host=https://api.trae.cn')
  assert.equal(a.refreshToken, 'rt-1')
  assert.equal(a.host, 'https://api.trae.cn')

  const b = parseCallbackUrl(`http://127.0.0.1:9001/authorize?userJwt=${encodeURIComponent(JSON.stringify({ Token: 'at-2', RefreshToken: 'rt-2' }))}`)
  assert.equal(b.refreshToken, 'rt-2')

  const c = parseCallbackUrl(`http://127.0.0.1:9001/authorize?authCodeInfo=${encodeURIComponent(JSON.stringify({ AuthCode: 'ac-3' }))}`)
  assert.equal(c.authCode, 'ac-3')
})

test('TraeAuthManager browser PKCE callback + ExchangeAuthCode + GetUserInfo + 0600 store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-auth-test-'))
  try {
    let exchangeCalls = 0
    const fetchImpl = async (url, init) => {
      if (String(url).includes('/trae/api/v3/oauth/ExchangeToken')) {
        exchangeCalls += 1
        const body = JSON.parse(init.body)
        assert.equal(body.AuthCode, 'ac-live')
        assert.ok(body.CodeVerifier.length > 10)
        assert.ok(body.DeviceInfo.DevicePublicKey.includes('BEGIN PUBLIC KEY'))
        return new Response(JSON.stringify({
          Result: { Token: 'at-new', RefreshToken: 'rt-new', TokenExpireAt: Date.now() + 3_600_000 },
        }), { status: 200 })
      }
      if (String(url).includes('/cloudide/api/v3/trae/GetUserInfo')) {
        return new Response(JSON.stringify({
          Result: { UserID: 'uid-100', ScreenName: 'Tester', EnterpriseID: '' },
        }), { status: 200 })
      }
      throw new Error(`Unexpected fetch ${url}`)
    }

    const store = new TraeCredentialStore(dir)
    const auth = new TraeAuthManager({ store, fetchImpl })
    try {
      const ticket = await auth.beginLogin('acc-1')
      const authUrl = new URL(ticket.url)
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
      const cb = authUrl.searchParams.get('auth_callback_url')
      assert.ok(cb.startsWith(`http://127.0.0.1:${String(ticket.callbackPort)}/authorize`))

      // Simulate browser GET callback.
      const cbRes = await fetch(`${cb}?authCodeInfo=${encodeURIComponent(JSON.stringify({ AuthCode: 'ac-live' }))}`)
      assert.equal(cbRes.status, 200)

      // Concurrent polls must exchange single-use AuthCode only once.
      const [p1, p2] = await Promise.all([auth.pollLogin('acc-1'), auth.pollLogin('acc-1')])
      assert.equal(p1.state, 'ok')
      assert.equal(p2.state, 'ok')
      assert.equal(exchangeCalls, 1)

      const saved = store.get('acc-1')
      assert.equal(saved.uid, 'uid-100')
      assert.equal(saved.accessToken, 'at-new')
      assert.equal(saved.refreshToken, 'rt-new')
      assert.equal(statSync(join(dir, 'accounts.json')).mode & 0o777, 0o600)
    } finally {
      auth.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeAuthManager manual submitCallbackUrl validates port and handles 20401 device limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-cb-test-'))
  try {
    const fetchImpl = async () => new Response('{"code":20401,"message":"device limit reached"}', { status: 403 })
    const store = new TraeCredentialStore(dir)
    const auth = new TraeAuthManager({ store, fetchImpl })
    try {
      const ticket = await auth.beginLogin('acc-2')
      const wrongPort = await auth.submitCallbackUrl('acc-2', 'http://127.0.0.1:1/authorize?authCodeInfo=%7B%22AuthCode%22%3A%22x%22%7D')
      assert.equal(wrongPort.state, 'error')
      assert.match(wrongPort.error, /端口不匹配/)

      const limitErr = await auth.submitCallbackUrl(
        'acc-2',
        `http://127.0.0.1:${String(ticket.callbackPort)}/authorize?authCodeInfo=${encodeURIComponent(JSON.stringify({ AuthCode: 'ac-x' }))}`,
      )
      assert.equal(limitErr.state, 'error')
      assert.match(limitErr.error, /20401/)
    } finally {
      auth.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeAuthManager serializes concurrent token refreshes and supports importToken', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-refresh-test-'))
  try {
    let refreshCount = 0
    const fetchImpl = async (url) => {
      if (String(url).includes('/cloudide/api/v3/trae/GetUserInfo')) {
        return new Response(JSON.stringify({ Result: { UserID: 'u-imp', ScreenName: 'ImpUser' } }), { status: 200 })
      }
      if (String(url).includes('/cloudide/api/v3/trae/oauth/ExchangeToken')) {
        refreshCount += 1
        await new Promise(r => setTimeout(r, 20))
        return new Response(JSON.stringify({
          Result: { Token: `at-rot-${String(refreshCount)}`, RefreshToken: 'rt-rot', TokenExpireAt: Date.now() + 7_200_000 },
        }), { status: 200 })
      }
      throw new Error(`Unexpected ${url}`)
    }
    const store = new TraeCredentialStore(dir)
    const auth = new TraeAuthManager({ store, fetchImpl })
    const cred = await auth.importToken('acc-imp', JSON.stringify({
      accessToken: 'at-init',
      refreshToken: 'rt-init',
    }))
    assert.equal(cred.uid, 'u-imp')
    // Force near expiry and trigger parallel ensureFreshCredential calls.
    store.set({ ...cred, expiresAt: Date.now() + 60_000 })
    const [r1, r2, r3] = await Promise.all([
      auth.ensureFreshCredential('acc-imp'),
      auth.ensureFreshCredential('acc-imp'),
      auth.ensureFreshCredential('acc-imp'),
    ])
    assert.equal(refreshCount, 1)
    assert.equal(r1.accessToken, 'at-rot-1')
    assert.equal(r2.accessToken, 'at-rot-1')
    assert.equal(r3.accessToken, 'at-rot-1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
