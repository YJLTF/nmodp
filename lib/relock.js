import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ensureDir, log, green, yellow, red, readJson, tempFile } from './util.js'
import { buildNpmrc } from './npmrc.js'

const run = promisify(execFile)

function collectVersions(lockFile) {
  const j = readJson(lockFile)
  const map = new Map()
  if (!j || !j.packages) return map
  for (const [p, info] of Object.entries(j.packages)) {
    if (!p || !info || !info.version) continue
    const name = info.name || p.replace(/^.*node_modules\//, '')
    if (!name) continue
    map.set(name, info.version)
  }
  return map
}

/**
 * 用私服重新解析依赖，生成一份“适配私服”的 package-lock.json。
 *
 * 为什么必须这么做：离线机器上没有 npm cache，包是从 node_modules 重新打包发布的，
 * 老包的 tarball 字节与公网原版不同 → integrity 变了。团队拿原来的 lockfile
 * 执行 npm ci 会报 EINTEGRITY。重新解析一次，lockfile 里的 resolved/integrity
 * 就全部对准私服，npm ci 可通过。
 *
 * 由于私服上只有工程实际用到的版本，重新解析出的版本基本不会漂移。
 */
export async function relock(opts) {
  const projectDir = path.resolve(opts.dir || opts.project || '.')
  const pkgFile = path.join(projectDir, 'package.json')
  if (!fs.existsSync(pkgFile)) throw new Error(`未找到 ${pkgFile}`)

  const registry = opts.registry
  if (!registry) throw new Error('缺少 --registry（私服 registry 地址）')

  const work = path.dirname(tempFile('relock'))
  ensureDir(work)
  const tmp = fs.mkdtempSync(path.join(work, 'relock-'))
  const tmpCache = path.join(tmp, '_cache')
  fs.copyFileSync(pkgFile, path.join(tmp, 'package.json'))
  for (const extra of ['.npmrc', 'npm-shrinkwrap.json'].filter((f) => fs.existsSync(path.join(projectDir, f)))) {
    // .npmrc 不拷：避免把公网 registry 带进来
    if (extra === '.npmrc') continue
    fs.copyFileSync(path.join(projectDir, extra), path.join(tmp, extra))
  }

  const npmrcFile = path.join(tmp, '.npmrc')
  fs.writeFileSync(
    npmrcFile,
    buildNpmrc({
      registry,
      user: opts.user || process.env.NEXUS_USER,
      pass: opts.pass || process.env.NEXUS_PASS,
      token: opts.token || process.env.NEXUS_TOKEN,
      insecure: Boolean(opts.insecure),
    })
  )

  log.step(`在临时目录用私服解析依赖：${registry}`)
  log.info('只读私服，不访问公网；私服缺包会立刻报错')
  try {
    await run(
      'npm',
      ['install', '--package-lock-only', '--userconfig', npmrcFile, '--cache', tmpCache, '--no-audit', '--no-fund'],
      { cwd: tmp, maxBuffer: 1024 * 1024 * 32, timeout: Number(opts.timeout || 600000) }
    )
  } catch (e) {
    const out = `${e.stderr || ''}${e.stdout || ''}`
    const missing = [...out.matchAll(/404[^\n]*?'?([@\w./-]+)'? is not in this registry/gi)].map((m) => m[1])
    if (missing.length) {
      throw new Error(`私服缺少这些包，先执行 nmodp mirror 补齐：\n  ${[...new Set(missing)].join('\n  ')}`)
    }
    throw new Error(`重新解析失败：\n${out.split('\n').filter(Boolean).slice(-12).join('\n')}`)
  }

  const newLock = path.join(tmp, 'package-lock.json')
  if (!fs.existsSync(newLock)) throw new Error('解析未生成 package-lock.json')

  const oldLock = path.join(projectDir, 'package-lock.json')
  const before = collectVersions(oldLock)
  const after = collectVersions(newLock)

  const added = [...after.keys()].filter((k) => !before.has(k))
  const removed = [...before.keys()].filter((k) => !after.has(k))
  const changed = [...after.entries()].filter(([k, v]) => before.has(k) && before.get(k) !== v)

  const backup = path.join(projectDir, 'package-lock.json.bak')
  if (fs.existsSync(oldLock)) fs.copyFileSync(oldLock, backup)

  const outFile = path.resolve(opts.out || oldLock)
  fs.copyFileSync(newLock, outFile)
  fs.rmSync(tmp, { recursive: true, force: true })

  log.ok(`已生成 ${outFile}`)
  if (fs.existsSync(backup)) log.info(`原文件备份为 ${backup}`)
  log.info(`包总数 ${before.size} → ${after.size}`)

  if (!added.length && !changed.length && !removed.length) {
    log.ok('版本与原来完全一致，只是 resolved / integrity 重新指向了私服')
  } else {
    if (changed.length) {
      log.warn(`${changed.length} 个包版本发生变化：`)
      for (const [name, v] of changed.slice(0, 15)) {
        console.log(`  · ${name}  ${before.get(name)} → ${green(v)}`)
      }
      if (changed.length > 15) log.info(`…… 其余 ${changed.length - 15} 个略`)
    }
    if (added.length) log.warn(`新增 ${added.length} 个包（私服上版本更多导致解析结果变化）`)
    if (removed.length) log.warn(`减少 ${removed.length} 个包`)
  }

  // 校验新 lockfile 是否真的全部指向私服
  const lock = readJson(outFile)
  if (lock?.packages) {
    const hosts = new Set()
    for (const info of Object.values(lock.packages)) {
      if (info && info.resolved) {
        try {
          hosts.add(new URL(info.resolved).host)
        } catch {}
      }
    }
    const foreign = [...hosts].filter((h) => !registry.includes(h))
    if (foreign.length) {
      log.warn(`lockfile 中仍有指向其他源的记录：${foreign.join(', ')}（可能是 peer 依赖未解析）`)
    } else {
      log.ok(`lockfile 已全部指向 ${[...hosts].join(', ') || '私服'}`)
    }
  }

  return { outFile, added, removed, changed: changed.map(([n, v]) => [n, before.get(n), v]) }
}
