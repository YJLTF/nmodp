import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR
const c = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s))

export const bold = c('1')
export const dim = c('2')
export const red = c('31')
export const green = c('32')
export const yellow = c('33')
export const blue = c('36')

export const log = {
  step: (msg) => console.log(`${blue('›')} ${msg}`),
  ok: (msg) => console.log(`${green('✓')} ${msg}`),
  warn: (msg) => console.log(`${yellow('!')} ${msg}`),
  err: (msg) => console.error(`${red('✗')} ${msg}`),
  info: (msg) => console.log(`  ${dim(msg)}`),
}

export function die(msg, code = 1) {
  log.err(msg)
  process.exit(code)
}

/** 极简参数解析：--key value / --key=value / --flag / -y */
export function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      out._.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq !== -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('-')) {
          out[a.slice(2)] = next
          i++
        } else {
          out[a.slice(2)] = true
        }
      }
    } else if (a.startsWith('-') && a.length > 1 && a !== '-') {
      const key = a.slice(1)
      out[key] = true
    } else {
      out._.push(a)
    }
  }
  return out
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

export function humanSize(bytes) {
  if (!Number.isFinite(bytes)) return '?'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`
}

export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true })
}

export function exists(p) {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** 把仓库内路径做 URL 编码，保留 / 分隔 */
export function encodePath(p) {
  return p
    .split('/')
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join('/')
}

export function tempFile(name) {
  const dir = path.join(process.env.TMPDIR || '/tmp', 'nmodp')
  ensureDir(dir)
  return path.join(dir, `${crypto.randomBytes(4).toString('hex')}-${name}`)
}
