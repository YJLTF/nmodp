#!/usr/bin/env node
import path from 'node:path'
import fs from 'node:fs'
import { parseArgs, log, bold, dim, green, die } from '../lib/util.js'
import { list, restore, snapshot } from '../lib/commands.js'
import { buildIntegrityMap, scanPackages } from '../lib/scan.js'
import { mirrorToRegistry, printMirrorResult } from '../lib/registry.js'
import { relock } from '../lib/relock.js'
import { buildNpmrc, scopesFromPackages } from '../lib/npmrc.js'

const HELP = `
${bold('nmodp')} — 把联网装好的 node_modules 搬进 Nexus，供离线环境拉取

${bold('工作流 1：整树快照（推荐，最稳）')}
  nmodp snapshot --nexus https://nexus.corp.com --repo node-bundles
      --dir .                 项目目录（默认当前目录）
      --nexus <url>           Nexus 地址，可带 /repository/<repo>
      --repo <name>           raw 仓库名（默认 node-bundles，或 NEXUS_REPO）
      --prefix <path>         仓库内前缀（默认 offline-node）
      --name <name>           项目名（默认 package.json 的 name）
      --version <ver>         版本号（默认 时间戳-git短hash）
      --user / --pass         Nexus 账号，或 NEXUS_USER / NEXUS_PASS
      --token <token>         用 Bearer token 代替账号密码
      --insecure              跳过 TLS 证书校验（自签证书内网）
      --overwrite             允许覆盖同名版本
      --out <file>            同时另存一份到本地（只打包不上传时配合使用）
      --dry-run               只打包不推送

  nmodp restore --nexus https://nexus.corp.com --repo node-bundles --name my-app --version latest
      --dest <dir>            解压目标（默认 <项目>/node_modules）
      --clean                 解压前清空目标目录
      --url <url>             不走索引，直接给 bundle 完整地址
      --sha256 <hash>         手动指定校验值

  nmodp list --nexus ... --repo ... --name my-app

${bold('工作流 2：逐包镜像到 npm hosted 仓库（在离线机上把依赖发到私服，供团队 npm install）')}
  nmodp mirror --registry https://nexus.corp.com/repository/npm-hosted/ --dir .
      --registry <url>        npm hosted 仓库地址（以 / 结尾更保险）
      --user / --pass         同上；也可 --token
      --concurrency <n>       并发发布数（默认 4）
      --npm-cache <dir>       npm 缓存目录（默认自动探测，用于取原始 tarball）
      --dry-run               只打印将发布哪些包

  nmodp relock --registry <私服 registry> [--dir .]
      # 用私服重新解析依赖，产出适配私服的 package-lock.json
      # 离线机无 npm 缓存时，包是重新打包的，integrity 会变；不 relock 的话团队 npm ci 会报 EINTEGRITY
      --out <file>            输出路径（默认覆盖 package-lock.json，原文件备份为 .bak）

  nmodp npmrc --registry <私服 registry> [--dir .] [--write .npmrc]
      # 打印/写入团队成员要用的 .npmrc；带 --dir 时自动补上工程里的 @scope:registry

${bold('通用')}
  --no-color                  关闭颜色
  -h, --help                  显示帮助

${dim('环境变量：NEXUS_URL / NEXUS_REPO / NEXUS_USER / NEXUS_PASS / NEXUS_TOKEN / NMODP_PREFIX')}
`

async function main() {
  const argv = process.argv.slice(2)
  const opts = parseArgs(argv)
  if (opts['no-color']) process.env.NO_COLOR = '1'

  let cmd = opts._[0]
  if (!cmd || opts.h || opts.help || cmd === 'help') {
    console.log(HELP)
    return
  }
  if (cmd === '--version' || cmd === 'version') {
    console.log('nmodp 0.1.0')
    return
  }

  const aliases = {
    push: 'snapshot',
    publish: 'snapshot',
    pack: 'snapshot',
    pull: 'restore',
    install: 'restore',
    ls: 'list',
  }
  cmd = aliases[cmd] || cmd
  if (!opts.nexus && process.env.NEXUS_URL) opts.nexus = process.env.NEXUS_URL

  try {
    if (cmd === 'snapshot') {
      await snapshot(opts)
    } else if (cmd === 'restore') {
      await restore(opts)
    } else if (cmd === 'list') {
      await list(opts)
    } else if (cmd === 'mirror') {
      if (!opts.registry) die('缺少 --registry（Nexus npm hosted 仓库地址）')
      const projectDir = path.resolve(opts.dir || opts.project || '.')
      const nmDir = path.join(projectDir, 'node_modules')
      log.step(`扫描 ${nmDir}`)
      const pkgs = scanPackages(nmDir)
      log.info(`共 ${pkgs.length} 个包待发布到 ${opts.registry}`)
      if (opts['dry-run']) {
        for (const p of pkgs) console.log(`  ${p.name}@${p.version}`)
        return
      }
      const stats = await mirrorToRegistry({
        packages: pkgs,
        registry: opts.registry,
        user: opts.user || process.env.NEXUS_USER,
        pass: opts.pass || process.env.NEXUS_PASS,
        token: opts.token || process.env.NEXUS_TOKEN,
        insecure: Boolean(opts.insecure),
        dryRun: Boolean(opts['dry-run']),
        concurrency: Number(opts.concurrency || 4),
        expectedIntegrity: buildIntegrityMap(projectDir),
        npmCache: opts['npm-cache'] || opts.cache,
      })
      printMirrorResult(stats)
      console.log('')
      if (stats.integrityMismatch?.length) {
        log.step('下一步（重要）：')
        console.log(
          dim(
            `  nmodp relock --registry ${opts.registry}\n` +
              `  # 重新解析出适配私服的 package-lock.json，团队成员用它 npm ci 才不会报 EINTEGRITY`
          )
        )
      } else {
        log.step('开发者机器：')
        console.log(dim(`  npm config set registry ${opts.registry}\n  npm ci`))
      }
    } else if (cmd === 'relock') {
      if (!opts.registry) die('缺少 --registry（私服 registry 地址）')
      await relock(opts)
    } else if (cmd === 'npmrc') {
      if (!opts.registry) die('缺少 --registry（私服 registry 地址）')
      let scopes = []
      const nm = path.join(path.resolve(opts.dir || '.'), 'node_modules')
      if (fs.existsSync(nm)) {
        scopes = scopesFromPackages(scanPackages(nm))
        if (scopes.length) log.step(`自动带上 ${scopes.length} 个 scope 的 registry 配置：${scopes.join(', ')}`)
      }
      const content = buildNpmrc({
        registry: opts.registry,
        user: opts.user || process.env.NEXUS_USER,
        pass: opts.pass || process.env.NEXUS_PASS,
        token: opts.token || process.env.NEXUS_TOKEN,
        insecure: Boolean(opts.insecure),
        scopes,
      })
      if (opts.write) {
        const f = path.resolve(opts.write)
        fs.writeFileSync(f, content, { mode: 0o600 })
        log.ok(`已写入 ${f}`)
      } else {
        process.stdout.write(content)
      }
    } else {
      die(`未知命令：${cmd}\n运行 nmodp --help 查看用法`)
    }
  } catch (e) {
    console.error('')
    log.err(e.message || String(e))
    if (process.env.NMODP_DEBUG) console.error(e.stack)
    process.exit(1)
  }
}

main()
