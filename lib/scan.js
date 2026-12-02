import fs from 'node:fs'
import path from 'node:path'
import { readJson } from './util.js'

const SKIP = new Set(['.bin', '.cache', '.nmodp', '.package-lock.json'])

/**
 * 扫描 node_modules，列出所有真实存在的包（递归含嵌套 node_modules）。
 * 兼容 npm（扁平 + 嵌套）、pnpm（.pnpm + 符号链接）、yarn classic。
 */
export function scanPackages(nodeModulesDir) {
  const result = []
  const seenReal = new Set()
  if (!fs.existsSync(nodeModulesDir)) return result

  const readPkg = (dir) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    } catch {
      return null
    }
  }

  const walk = (nmDir) => {
    let entries
    try {
      entries = fs.readdirSync(nmDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue
      if (e.name.startsWith('.') && e.name !== '.pnpm') continue
      const full = path.join(nmDir, e.name)
      if (e.name.startsWith('@') && (e.isDirectory() || e.isSymbolicLink())) {
        // scope 目录
        let subs = []
        try {
          subs = fs.readdirSync(full, { withFileTypes: true })
        } catch {
          continue
        }
        for (const s of subs) {
          if (s.name.startsWith('.')) continue
          handle(path.join(full, s.name), s)
        }
      } else if (e.isDirectory() || e.isSymbolicLink()) {
        handle(full, e)
      }
    }
  }

  const handle = (dir, dirent) => {
    let realDir
    try {
      realDir = fs.realpathSync(dir)
    } catch {
      return
    }
    if (seenReal.has(realDir)) {
      // 已记录过（pnpm 里同一包被多处引用），不再深入
      return
    }
    const pj = readPkg(realDir)
    if (!pj || !pj.name) {
      // 顶层是 .pnpm 这类容器目录，继续往里找
      if (dirent?.isDirectory() || !dirent) walk(dir)
      return
    }
    seenReal.add(realDir)
    result.push({
      name: pj.name,
      version: pj.version || '0.0.0',
      dir,
      realDir,
      linked: dirent?.isSymbolicLink() ?? false,
      hasInstallScript: Boolean(
        pj.scripts && (pj.scripts.install || pj.scripts.postinstall || pj.scripts.preinstall)
      ),
      bin: pj.bin,
    })
    const nested = path.join(realDir, 'node_modules')
    if (fs.existsSync(nested)) walk(nested)
  }

  walk(nodeModulesDir)
  return result
}

/** 统计整棵树里的 native 二进制（跨平台不可移植的强信号） */
export function findNativeArtifacts(nodeModulesDir, limit = 5) {
  const found = []
  const stack = [nodeModulesDir]
  while (stack.length && found.length < limit) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (e.name === '.bin' || e.name === '.cache') continue
        stack.push(full)
      } else if (e.name.endsWith('.node')) {
        found.push(path.relative(nodeModulesDir, full))
        if (found.length >= limit) break
      }
    }
  }
  return found
}

/** 汇总 lockfile 指纹，restore 时用来校验“这份快照是否匹配当前代码” */export function lockfileFingerprint(projectDir) {
  const names = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json']
  const parts = []
  for (const n of names) {
    const p = path.join(projectDir, n)
    if (fs.existsSync(p)) {
      const buf = fs.readFileSync(p)
      parts.push(`${n}:${buf.length}:${buf.subarray(0, 4096).toString('base64').slice(0, 64)}`)
    }
  }
  return parts.length ? parts.join('|') : null
}

/**
 * 从 lockfile 里建立 name@version -> integrity 的映射，用于校验“重新打包的 tgz
 * 是否还能通过 npm ci 的 integrity 校验”。
 */
export function buildIntegrityMap(projectDir) {
  const map = new Map()
  const files = ['node_modules/.package-lock.json', 'package-lock.json', 'npm-shrinkwrap.json']
  for (const f of files) {
    const j = readJson(path.join(projectDir, f))
    if (!j || !j.packages) continue
    for (const [p, info] of Object.entries(j.packages)) {
      if (!p || !info || !info.version || !info.integrity) continue
      const name = info.name || p.replace(/^.*node_modules\//, '')
      if (!name) continue
      map.set(`${name}@${info.version}`, info.integrity)
    }
  }
  return map
}

