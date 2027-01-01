import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from './config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MAX_LOGS = Number(process.env.LOG_BUFFER_SIZE || 5000)
const logs = []
const listeners = new Set()
let seq = 0
let fileStream = null

function getFileStream() {
  if (fileStream !== null) return fileStream
  if (!config.logFile) return null

  try {
    const file = path.isAbsolute(config.logFile)
      ? config.logFile
      : path.resolve(__dirname, '..', config.logFile)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fileStream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' })
    fileStream.on('error', () => {})
    return fileStream
  } catch {
    fileStream = false
    return null
  }
}

function redact(value) {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string') return value

  return value
    .replace(/(password|passwd|token|cookie|authorization|api[_-]?key)\s*[=:]\s*[^\s&]+/gi, '$1=***')
    .replace(/([?&](?:p|t|s|token|cookie|authorization|api_key|apiKey|password|passwd)=)[^&\s]+/gi, '$1***')
}

function safeStringify(value) {
  if (typeof value === 'string') return redact(value)
  try {
    return redact(JSON.stringify(value, (_key, item) => {
      if (item instanceof Error) {
        return { name: item.name, message: item.message, stack: item.stack }
      }
      if (item instanceof URL) return item.toString()
      return item
    }, 2))
  } catch {
    return String(value)
  }
}

function push(level, args) {
  const entry = {
    seq: ++seq,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    time: new Date().toISOString(),
    level,
    message: args.map(safeStringify).join(' '),
    pid: process.pid
  }

  logs.push(entry)
  if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS)

  const stream = getFileStream()
  if (stream) {
    stream.write(`${JSON.stringify(entry)}\n`)
  }

  for (const listener of listeners) {
    try {
      listener(entry)
    } catch {
      // 单个 SSE 客户端异常不影响日志广播。
    }
  }

  return entry
}

const original = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug?.bind(console) || console.log.bind(console)
}

console.log = (...args) => {
  push('info', args)
  original.log(...args)
}
console.info = (...args) => {
  push('info', args)
  original.info(...args)
}
console.warn = (...args) => {
  push('warn', args)
  original.warn(...args)
}
console.error = (...args) => {
  push('error', args)
  original.error(...args)
}
console.debug = (...args) => {
  push('debug', args)
  original.debug(...args)
}

process.on('uncaughtException', err => {
  push('error', ['uncaughtException:', err])
})
process.on('unhandledRejection', reason => {
  push('error', ['unhandledRejection:', reason])
})

export const logger = {
  info: (...args) => {
    push('info', args)
    original.info(...args)
  },
  warn: (...args) => {
    push('warn', args)
    original.warn(...args)
  },
  error: (...args) => {
    push('error', args)
    original.error(...args)
  },
  debug: (...args) => {
    push('debug', args)
    original.debug(...args)
  },
  cursor() {
    return seq
  },
  getLogs({ level = '', limit = 300, after = '', afterSeq = 0 } = {}) {
    const minLevel = { debug: 0, info: 1, warn: 2, error: 3 }[level] ?? 0
    return logs
      .filter(item => minLevel <= ({ debug: 0, info: 1, warn: 2, error: 3 }[item.level] ?? 0))
      .filter(item => !after || item.id > after)
      .filter(item => !afterSeq || item.seq > afterSeq)
      .slice(-Math.min(5000, Math.max(1, Number(limit) || 300)))
  },
  clear() {
    logs.length = 0
  },
  subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  count() {
    return logs.length
  }
}

export function isDebugEnabled() {
  return config.debugPanel !== false
}
