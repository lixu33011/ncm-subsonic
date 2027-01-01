import crypto from 'node:crypto'
import { config } from './config.js'

export function md5(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex')
}

export function timingSafeEqualString(a, b) {
  const ab = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}

export function checkAuth(params = {}) {
  if (!params.u || !timingSafeEqualString(params.u, config.username)) return false

  if (params.p) {
    let password = params.p
    if (password.startsWith('enc:')) {
      try {
        password = Buffer.from(password.slice(4), 'hex').toString('utf8')
      } catch {
        return false
      }
    }
    return timingSafeEqualString(password, config.password)
  }

  if (params.t && params.s) {
    const expected = md5(config.password + params.s)
    return timingSafeEqualString(expected, params.t)
  }

  return false
}
