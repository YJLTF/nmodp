import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

/**
 * npm 的 cache 是 cacache（content-addressable）结构：
 *   _cacache/content-v2/sha512/<h[0:2]>/<h[2:4]>/<h[4:]>
 * 其中 h 是 integrity 的 base64 解码后的 hex。
 *
 * 直接命中原始 tarball 的好处：字节与 registry 上完全一致，
 * 发布到私服后 lockfile 里的 integrity 依然成立，npm ci 不会 EINTEGRITY。
 */
export function cacheRoot(explicit) {
  if (explicit) return path.resolve(explicit)
  if (process.env.NPM_CONFIG_CACHE) return process.env.NPM_CONFIG_CACHE
  try {
    const out = execFileSync('npm', ['config', 'get', 'cache'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (out) return out
  } catch {
    // 忽略
  }
  return path.join(os.homedir(), '.npm')
}

export function integrityToCachePath(integrity, root) {
  const m = /^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/.exec(String(integrity).trim())
  if (!m) return null
  const [, algo, b64] = m
  const hex = Buffer.from(b64, 'base64').toString('hex')
  if (!hex) return null
  return path.join(root, '_cacache', 'content-v2', algo, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4))
}

export function findCachedTarball(integrity, root) {
  const p = integrityToCachePath(integrity, root)
  if (!p) return null
  try {
    const st = fs.statSync(p)
    return st.isFile() ? p : null
  } catch {
    return null
  }
}
