// Online credentials are verified by the server-issued secure_login session only.
// This deadline is client-side; it does not change the database pool or retry the RPC.
const LOGIN_DEADLINE_MS = 15000
const SESSION_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function requestSecureLogin(client, params, deadlineMs = LOGIN_DEADLINE_MS) {
  const controller = new AbortController()
  let timer
  try {
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        resolve({ data: null, error: { code: 'LOGIN_TIMEOUT' } })
        controller.abort()
      }, deadlineMs)
    })
    const request = client.rpc('secure_login', params).abortSignal(controller.signal)
    return await Promise.race([request, deadline])
  } catch (error) {
    return { data: null, error }
  } finally {
    clearTimeout(timer)
  }
}

export function classifyLoginError(error, online = true) {
  const code = String(error?.code || '').toUpperCase()
  const msg = String(error?.message || '').toLowerCase()
  // An overloaded backend is not the same as a disconnected device.
  if (['PGRST003', 'LOGIN_TIMEOUT', 'PGRST000', 'PGRST001', 'PGRST002'].includes(code) ||
      msg.includes('connection pool') || msg.includes('timed out') ||
      [503, 504].includes(Number(error?.status))) {
    return { offline: false, message: 'The sign-in service is temporarily busy or unavailable. Please try again shortly.' }
  }
  if (!online || code === 'NETWORK_ERROR' || msg.includes('fetch') ||
      msg.includes('network') || msg.includes('load failed')) {
    return { offline: true }
  }
  return { offline: false, message: 'Unable to sign in right now. Please try again or contact support.' }
}

export function hasValidOnlineSession(result) {
  const user = result?.user
  return Boolean(result?.success === true && user?.id && user?.role &&
    (user.role === 'superadmin' || user.shop_id) &&
    typeof result.session_token === 'string' && SESSION_TOKEN.test(result.session_token))
}
