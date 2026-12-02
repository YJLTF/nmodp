import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { log, red, green, yellow, humanSize } from './util.js'
import { cacheRoot, findCachedTarball } from './cache.js'

const run = promisify(execFile)

/**
 * 方案 B：逐包 npm pack + npm publish 到 Nexus 的 npm hosted 仓库。
 * 发布后，离线环境把 registry 指向 Nexus（或 group 仓库）即可 npm ci。
 */
export async function mirrorToRegistry({
  packages,
  registry,
  user,
  pass,
  token,
  insecure = false,
  dryRun = false,
  concurrency = 4,
  ignoreScripts = true,
  expectedIntegrity = null,
  npmCache = null,
}) {
  const cacheDir = cacheRoot(npmCache)
  const reg = registry.endsWith('/') ? registry : `${registry}/`
  const hostPath = reg.replace(/^https?:\/\//, '').replace(/\/$/, '/')
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'nmodp-mirror-'))
  const npmrc = path.join(tmp, '.npmrc')
  const lines = [`registry=${reg}`, 'always-auth=true', 'fund=false', 'audit=false']
  if (token) {
    lines.push(`//${hostPath}:_authToken=${token}`)
  } else if (user) {
    const b = Buffer.from(`${user}:${pass ?? ''}`).toString('base64')
    lines.push(`//${hostPath}:_auth=${b}`)
  }
  if (insecure) lines.push('strict-ssl=false')
  // 带 scope 的包（@types/node 等）要走同一条 registry
  const scopes = new Set(packages.filter((p) => p.name.startsWith('@')).map((p) => p.name.split('/')[0]))
  for (const s of scopes) lines.push(`${s}:registry=${reg}`)
  fs.writeFileSync(npmrc, lines.join('\n') + '\n', { mode: 0o600 })

  const stats = {
    published: 0,
    skipped: 0,
    failed: 0,
    bytes: 0,
    fromCache: 0,
    fromPack: 0,
    failures: [],
    integrityMismatch: [],
  }
  const queue = [...packages]
  const total = queue.length
  let done = 0

  const npmEnv = { ...process.env, npm_config_userconfig: npmrc }

  async function handleOne(pkg) {
    const label = `${pkg.name}@${pkg.version}`
    try {
      if (dryRun) {
        stats.skipped++
        return
      }
      // 1) 优先从 npm cache 里取“原始 tarball”（内容与公网完全一致）
      const expect = expectedIntegrity?.get(label) || null
      let tgz = null
      let size = 0
      if (expect) {
        const cached = findCachedTarball(expect, cacheDir)
        if (cached) {
          const name = `${label.replace(/[@/]/g, '-')}.tgz`
          tgz = path.join(tmp, name)
          fs.copyFileSync(cached, tgz)
          size = fs.statSync(tgz).size
          stats.fromCache++
        }
      }

      // 2) 缓存未命中才重新打包（--ignore-scripts：绝不重跑依赖的安装脚本）
      if (!tgz) {
        const packArgs = ['pack', pkg.realDir, '--pack-destination', tmp, '--json']
        if (ignoreScripts) packArgs.push('--ignore-scripts')
        const { stdout } = await run('npm', packArgs, {
          env: npmEnv,
          maxBuffer: 1024 * 1024 * 16,
          cwd: tmp,
        })
        const info = JSON.parse(stdout.trim())
        const entry = Array.isArray(info) ? info[0] : info
        tgz = path.join(tmp, entry.filename)
        size = entry.size || fs.statSync(tgz).size
        stats.fromPack++
      }

      // 3) 校验：repack 会改变字节（老包由旧版 npm 生成），与 lockfile 的 integrity
      //    不一致时离线端 npm ci 会报 EINTEGRITY —— 提前告警比事后排查划算
      if (expect) {
        const algo = /^sha1-/.test(expect) ? 'sha1' : 'sha512'
        const actual =
          `${algo}-` + crypto.createHash(algo).update(fs.readFileSync(tgz)).digest('base64')
        if (actual !== expect) stats.integrityMismatch.push(label)
      }

      // 4) 发布
      const pubArgs = ['publish', tgz, '--registry', reg, '--access', 'public']
      if (ignoreScripts) pubArgs.push('--ignore-scripts')
      await run('npm', pubArgs, {
        env: npmEnv,
        maxBuffer: 1024 * 1024 * 16,
        cwd: tmp,
      })
      stats.published++
      stats.bytes += size
      fs.rmSync(tgz, { force: true })
    } catch (e) {
      const msg = `${e.stderr || ''}${e.stdout || ''}${e.message || ''}`
      if (/EPUBLISHCONFLICT|cannot publish over|already exists|403 Forbidden .*over/i.test(msg)) {
        stats.skipped++
      } else {
        stats.failed++
        stats.failures.push({ pkg: label, error: msg.split('\n').filter(Boolean).slice(0, 3).join(' ') })
      }
    } finally {
      done++
      if (process.stdout.isTTY) {
        process.stdout.write(`\r  ${yellow('…')} ${done}/${total} 已处理，成功 ${stats.published} 跳过 ${stats.skipped} 失败 ${stats.failed}`)
      }
    }
  }

  async function worker() {
    while (queue.length) {
      const pkg = queue.shift()
      await handleOne(pkg)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, total || 1) }, worker))
  if (process.stdout.isTTY && total) process.stdout.write('\n')
  fs.rmSync(tmp, { recursive: true, force: true })
  return stats
}

export function printMirrorResult(stats) {
  log.ok(`发布完成：新增 ${green(stats.published)} 个，已存在跳过 ${stats.skipped} 个，失败 ${stats.failed} 个`)
  log.info(`新增体积约 ${humanSize(stats.bytes)}`)
  log.info(`来源：npm cache 命中 ${stats.fromCache} 个（tarball 与原站一致），重新打包 ${stats.fromPack} 个`)
  if (stats.integrityMismatch?.length) {
    log.warn(
      `${stats.integrityMismatch.length} 个包与当前 lockfile 的 integrity 不一致。` +
        `离线机器上没有 npm 缓存，包是从 node_modules 重新打包的，老包的字节与公网原版不同。`
    )
    log.info('团队直接拿原 lockfile 跑 npm ci 会报 EINTEGRITY。解决：执行 nmodp relock 生成一份适配私服的 lockfile 再分发。')
    for (const m of stats.integrityMismatch.slice(0, 10)) console.log(`  ${red('·')} ${m}`)
    if (stats.integrityMismatch.length > 10) log.info(`…… 其余 ${stats.integrityMismatch.length - 10} 条略`)
  }
  if (stats.failures.length) {
    log.warn('以下包发布失败（通常是私服策略限制或包损坏）：')
    for (const f of stats.failures.slice(0, 20)) {
      console.log(`  ${red('·')} ${f.pkg} — ${f.error.slice(0, 180)}`)
    }
    if (stats.failures.length > 20) log.info(`…… 其余 ${stats.failures.length - 20} 条略`)
  }
}
