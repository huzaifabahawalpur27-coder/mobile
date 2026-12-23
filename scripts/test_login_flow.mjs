import assert from 'node:assert/strict'
import { requestSecureLogin, classifyLoginError, hasValidOnlineSession } from '../src/utils/loginFlow.js'

const params = { p_username: 'test', p_password_hash: 'fixture-only' }
const token = '11111111-2222-4333-8444-555555555555'
const valid = { success: true, session_token: token, user: { id: 1, role: 'admin', shop_id: 2 } }
let calls = 0
const fakeClient = result => ({
  rpc(name, args) {
    calls += 1
    assert.equal(name, 'secure_login')
    assert.deepEqual(args, params)
    return { abortSignal(signal) {
      assert.equal(signal.aborted, false)
      return Promise.resolve(result)
    } }
  }
})

assert.deepEqual(await requestSecureLogin(fakeClient({ data: valid, error: null }), params), { data: valid, error: null })
assert.equal(calls, 1)
assert.equal(hasValidOnlineSession(valid), true)
assert.equal(hasValidOnlineSession({ ...valid, session_token: undefined }), false)
assert.equal(hasValidOnlineSession({ ...valid, session_token: 'not-a-session' }), false)
assert.equal(hasValidOnlineSession({ ...valid, user: { id: 1, role: 'admin' } }), false)
assert.equal(hasValidOnlineSession({ ...valid, user: { id: 1, role: 'superadmin' } }), true)
assert.equal(hasValidOnlineSession({ success: false }), false)

const denied = { data: { success: false, error: 'Invalid username or password' }, error: null }
assert.deepEqual(await requestSecureLogin(fakeClient(denied), params), denied)
const poolError = { code: 'PGRST003', message: 'Timed out acquiring connection from connection pool.' }
assert.deepEqual(await requestSecureLogin(fakeClient({ data: null, error: poolError }), params), { data: null, error: poolError })
assert.equal(classifyLoginError(poolError).offline, false)
assert.match(classifyLoginError(poolError).message, /temporarily busy/)
assert.equal(classifyLoginError({ code: 'PGRST000' }).offline, false)
assert.equal(classifyLoginError({ status: 504 }).offline, false)
assert.equal(classifyLoginError({ message: 'Failed to fetch' }).offline, true)
assert.equal(classifyLoginError({ message: 'unexpected server response' }).offline, false)
assert.equal(classifyLoginError({ message: 'offline' }, false).offline, true)

let receivedSignal
let timeoutCalls = 0
const stalled = { rpc(name) {
  assert.equal(name, 'secure_login')
  timeoutCalls++
  return { abortSignal(signal) {
    receivedSignal = signal
    return new Promise(() => {})
  } }
} }
assert.deepEqual(await requestSecureLogin(stalled, params, 10), { data: null, error: { code: 'LOGIN_TIMEOUT' } })
assert.equal(receivedSignal.aborted, true)
assert.equal(timeoutCalls, 1)
assert.equal(classifyLoginError({ code: 'LOGIN_TIMEOUT' }).offline, false)

const thrown = { rpc() { throw new TypeError('Failed to fetch') } }
const failed = await requestSecureLogin(thrown, params)
assert.equal(classifyLoginError(failed.error).offline, true)
console.log('Login flow tests passed: server-only login, token validation, pool timeout, deadline and offline classification.')
