import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  bold,
  dim,
  ensureDir,
  exists,
  green,
  humanSize,
  log,
  readJson,
  sha256File,
  stamp,
  tempFile,
} from './util.js'
import { findNativeArtifacts, lockfileFingerprint, scanPackages } from './scan.js'
import { createBundle, extractBundle } from './bundle.js'
import { NexusClient } from './nexus.js'

const run = promisify(execFile)

const GENERATOR = 'nmodp/0.1.0'

async function npmVersion() {
  try {
    const { stdout } = await run('npm', ['-v'], { maxBuffer: 1024 * 1024 })
    return stdout.trim()
  } catch {
    return 'unknown'
  }
}

function safeName(name) {
  return String(name).replace(/^@/, '').replace(/[\/\\]/g, '-').replace(/\s+/g, '-')
}

function resolveClient(opts) {
  return new NexusClient({
    baseUrl: opts.nexus,
    repo: opts.repo || process.env.NEXUS_REPO || 'node-bundles',
    user: opts.user || process.env.NEXUS_USER,
    pass: opts.pass || process.env.NEXUS_PASS,
    token: opts.token || process.env.NEXUS_TOKEN,
    insecure: Boolean(opts.insecure),
  })
}

async function gitRev(projectDir) {
  try {
    const { stdout } = await run('git', ['rev-parse', '--short', 'HEAD'], { cwd: projectDir })
    const dirty = await run('git', ['status', '--porcelain'], { cwd: projectDir })
      .then((r) => r.stdout.trim().length > 0)
      .catch(() => false)
    return stdout.trim() + (dirty ? '-dirty' : '')
  } catch {
    return null
  }
}

/**
 * 方案 A：把 node_modules 整树打包发布到 Nexus raw 仓库。
 */
export async function snapshot(opts) {
  const projectDir = path.resolve(opts.dir || opts.project || '.')
  const nmDir = path.join(projectDir, 'node_modules')
  if (!exists(nmDir)) {
    throw new Error(`未找到 ${nmDir}，请先在联网环境执行 npm install`)
  }
  const pkgJson = readJson(path.join(projectDir, 'package.json'), {})
  const name = opts.name || pkgJson.name || path.basename(projectDir)
  const prefix = (opts.prefix || process.env.NMODP_PREFIX || 'offline-node').replace(/^\/+|\/+$/g, '')
  const rev = await gitRev(projectDir)
  const version = opts.version || `${stamp()}${rev ? '-' + rev : ''}`
  const fileName = `${safeName(name)}-${version}.tar.gz`
  const remotePath = `${prefix}/${safeName(name)}/${fileName}`

  log.step(`扫描 ${nmDir}`)
  const pkgs = scanPackages(nmDir)
  const natives = findNativeArtifacts(nmDir)
  const topLevel = pkgs
    .filter((p) => !p.realDir.includes(`${path.sep}.pnpm${path.sep}`) || p.linked)
    .slice(0, 200)
    .map((p) => `${p.name}@${p.version}`)

  log.info(`共 ${bold(pkgs.length)} 个包`)
  if (natives.length) {
    log.warn(
      `检测到 native 二进制（${natives.length} 个），该快照只能在 ${process.platform}/${process.arch} + Node ${process.version} ABI 相同的机器上直接使用`
    )
    for (const n of natives) log.info(`· ${n}`)
  }

  const manifest = {
    schema: 1,
    generator: GENERATOR,
    name,
    version,
    createdAt: new Date().toISOString(),
    createdBy: `${os.userInfo().username}@${os.hostname()}`,
    node: process.version,
    npm: await npmVersion(),
    platform: process.platform,
    arch: process.arch,
    libc: process.platform === 'linux' ? detectLibc() : null,
    git: rev,
    lockfile: lockfileFingerprint(projectDir),
    packageCount: pkgs.length,
    topLevel,
    nativeArtifacts: natives,
  }

  const tmpBundle = tempFile(fileName)
  log.step(`打包 node_modules（这一过程可能较久，取决于体积）`)
  const t0 = Date.now()
  await createBundle(nmDir, tmpBundle, { manifest })
  const size = fs.statSync(tmpBundle).size
  const sha = await sha256File(tmpBundle)
  log.ok(`打包完成 ${humanSize(size)}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  log.info(`sha256 ${sha}`)

  if (opts.out) {
    const outPath = path.resolve(opts.out)
    ensureDir(path.dirname(outPath))
    fs.copyFileSync(tmpBundle, outPath)
    log.ok(`已保存到 ${outPath}`)
    if (!opts.nexus) {
      fs.rmSync(tmpBundle, { force: true })
      return { name, version, file: path.resolve(opts.out), size, sha256: sha, manifest }
    }
  }

  if (!opts.nexus) {
    throw new Error('缺少 --nexus（Nexus 地址）；若只想本地打包，请加上 --out <文件路径>')
  }

  const client = resolveClient(opts)
  log.step(`上传到 ${client.url(remotePath)}`)
  if (opts['dry-run']) {
    log.warn('dry-run：跳过上传')
    fs.rmSync(tmpBundle, { force: true })
    return { name, version, size, sha256: sha, manifest, dryRun: true }
  }

  const up = await client.upload(tmpBundle, remotePath, { overwrite: Boolean(opts.overwrite) })
  if (up.status === 412) {
    throw new Error('远端已存在同名版本（如需覆盖请加 --overwrite）')
  }
  if (up.status < 200 || up.status >= 300) {
    throw new Error(`上传失败 HTTP ${up.status}：${up.body.slice(0, 300)}`)
  }
  log.ok('上传成功')

  // 维护 index.json，供 restore 解析 latest 与列出历史
  const indexPath = `${prefix}/${safeName(name)}/index.json`
  const index =
    (await client.getJson(indexPath, null)) || { schema: 1, name, latest: null, versions: {} }
  index.name = name
  index.latest = version
  index.versions = index.versions || {}
  index.versions[version] = {
    file: remotePath,
    sha256: sha,
    size,
    createdAt: manifest.createdAt,
    node: manifest.node,
    platform: manifest.platform,
    arch: manifest.arch,
    git: manifest.git,
    packageCount: manifest.packageCount,
    lockfile: manifest.lockfile,
  }
  await client.putJson(indexPath, index)
  fs.rmSync(tmpBundle, { force: true })

  log.ok(`发布完成：${bold(`${name}@${version}`)}`)
  log.info(`路径  ${remotePath}`)
  printRestoreHint({ name: name, version, nexus: opts.nexus, repo: client.repo })
  return { name, version, size, sha256: sha, manifest, remotePath }
}

function detectLibc() {
  try {
    const report = process.report?.getReport?.()
    if (report && report.header) return report.header.glibcVersionRuntime ? 'glibc' : 'musl'
  } catch {}
  return null
}

function printRestoreHint({ name, version, nexus, repo }) {
  console.log('')
  log.step('离线环境执行：')
  console.log(
    dim(
      `  nmodp restore --nexus ${nexus} --repo ${repo} --name ${JSON.stringify(name)} --version latest`
    )
  )
}

/**
 * 从 Nexus 拉取快照并解压到 node_modules。
 */
export async function restore(opts) {
  const projectDir = path.resolve(opts.dir || opts.project || '.')
  const dest = opts.dest ? path.resolve(opts.dest) : path.join(projectDir, 'node_modules')
  const name = opts.name || readJson(path.join(projectDir, 'package.json'), {})?.name
  if (!name && !opts.url) throw new Error('缺少 --name（项目名）或 --url（完整包地址）')

  const client = opts.nexus ? resolveClient(opts) : null
  const prefix = (opts.prefix || process.env.NMODP_PREFIX || 'offline-node').replace(/^\/+|\/+$/g, '')
  const safe = safeName(name)
  const indexPath = `${prefix}/${safe}/index.json`

  let version = opts.version || 'latest'
  let entry = null
  let remotePath = null

  if (opts.url) {
    remotePath = opts.url
  } else {
    if (!client) throw new Error('缺少 --nexus（Nexus 地址）')
    log.step(`读取索引 ${indexPath}`)
    const index = await client.getJson(indexPath, null)
    if (!index) throw new Error(`未找到索引，确认项目 ${name} 是否已发布`)
    if (version === 'latest') version = index.latest
    entry = index.versions?.[version]
    if (!entry) {
      throw new Error(
        `版本 ${version} 不存在。可用版本：${Object.keys(index.versions || {}).join(', ') || '(无)'}`
      )
    }
    remotePath = entry.file
  }

  const workDir = path.dirname(dest)
  ensureDir(workDir)
  if (!opts.keep && exists(dest) && fs.readdirSync(dest).length > 0) {
    log.warn(`${dest} 已存在内容，将直接覆盖（加 --clean 可先清空）`)
  }

  const tmp = tempFile(remotePath.split('/').pop() || 'bundle.tar.gz')
  log.step(`下载 ${remotePath}`)
  if (entry?.size) log.info(`大小 ${humanSize(entry.size)}`)
  await client.download(remotePath, tmp)

  const sha = await sha256File(tmp)
  const expect = entry?.sha256 || opts.sha256
  if (expect && sha !== expect) {
    fs.rmSync(tmp, { force: true })
    throw new Error(`校验失败：期望 ${expect.slice(0, 16)}…，实际 ${sha.slice(0, 16)}…`)
  }
  log.ok('校验通过')

  log.step(`解压到 ${dest}`)
  const t0 = Date.now()
  await extractBundle(tmp, dest, { clean: Boolean(opts.clean) })
  fs.rmSync(tmp, { force: true })

  const manifest = readJson(path.join(dest, '.nmodp', 'manifest.json'), null)
  if (manifest) {
    log.ok(`已恢复 ${bold(`${manifest.name}@${manifest.version}`)}（${manifest.packageCount} 个包）`)
    log.info(`打包机器：${manifest.platform}/${manifest.arch} · Node ${manifest.node} · npm ${manifest.npm}`)
    const localLock = lockfileFingerprint(projectDir)
    if (manifest.lockfile && localLock && manifest.lockfile !== localLock) {
      log.warn('当前项目的 lockfile 与快照不一致，依赖可能不是这套代码对应的版本')
    }
    if (manifest.platform !== process.platform || manifest.arch !== process.arch) {
      log.warn(`平台不一致（快照 ${manifest.platform}/${manifest.arch}，本机 ${process.platform}/${process.arch}），native 模块可能不可用`)
    }
    if (manifest.node !== process.version) {
      log.info(`Node 版本不同（快照 ${manifest.node}，本机 ${process.version}），native 模块需同 ABI 才可复用`)
    }
    if (manifest.nativeArtifacts?.length) {
      log.warn(`包含 ${manifest.nativeArtifacts.length} 个 native 二进制，若本机 ABI/平台不同请执行 npm rebuild`)
    }
  }
  log.ok(`完成，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  return { dest, manifest }
}

/**
 * 列出某个项目已发布的快照。
 */
export async function list(opts) {
  const client = resolveClient(opts)
  const prefix = (opts.prefix || process.env.NMODP_PREFIX || 'offline-node').replace(/^\/+|\/+$/g, '')
  const name = opts.name || readJson(path.join(path.resolve(opts.dir || '.'), 'package.json'), {})?.name
  if (!name) throw new Error('缺少 --name')
  const index = await client.getJson(`${prefix}/${safeName(name)}/index.json`, null)
  if (!index) {
    log.warn(`没有找到 ${name} 的发布记录`)
    return []
  }
  const rows = Object.entries(index.versions || {}).sort((a, b) =>
    a[1].createdAt < b[1].createdAt ? 1 : -1
  )
  console.log('')
  console.log(`  ${bold(name)}  latest = ${green(index.latest)}`)
  console.log('')
  const pad = (s, n) => String(s).padEnd(n)
  console.log(`  ${dim(pad('版本', 34))}${dim(pad('大小', 10))}${dim(pad('平台', 14))}${dim('创建时间')}`)
  for (const [v, e] of rows) {
    console.log(
      `  ${pad(v, 34)}${pad(humanSize(e.size), 10)}${pad(`${e.platform}/${e.arch}`, 14)}${e.createdAt}`
    )
  }
  console.log('')
  return rows
}
