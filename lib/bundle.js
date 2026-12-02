import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ensureDir } from './util.js'

const run = promisify(execFile)

/**
 * 用系统 tar 打包 node_modules（保留权限位与符号链接，这对 .bin 和 pnpm 很关键）。
 * bundle 根目录 == node_modules 目录内容，解压时 -C <目标 node_modules> 即可。
 *
 * 只用 tar 的通用选项（GNU tar 与 macOS bsdtar 都支持），保证跨平台。
 */
export async function createBundle(nodeModulesDir, outFile, { manifest } = {}) {
  ensureDir(path.dirname(outFile))

  // 把清单写进包内，方便离线端核对来源
  const nmodpDir = path.join(nodeModulesDir, '.nmodp')
  ensureDir(nmodpDir)
  fs.writeFileSync(path.join(nmodpDir, 'manifest.json'), JSON.stringify(manifest, null, 2))

  await run('tar', ['-czf', outFile, '-C', nodeModulesDir, '.'], {
    maxBuffer: 1024 * 1024 * 64,
  })
  return outFile
}

export async function extractBundle(file, destDir, { clean = false } = {}) {
  if (clean) fs.rmSync(destDir, { recursive: true, force: true })
  ensureDir(destDir)
  await run('tar', ['-xzf', file, '-C', destDir], { maxBuffer: 1024 * 1024 * 64 })
  return destDir
}

export function fileSize(file) {
  return fs.statSync(file).size
}
