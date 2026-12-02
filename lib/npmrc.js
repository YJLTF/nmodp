import fs from 'node:fs'

/**
 * 生成一份指向私服的 .npmrc 内容（团队其他人直接拿去用）。
 */
export function buildNpmrc({ registry, user, pass, token, insecure = false, scopes = [] }) {
  if (!registry) throw new Error('缺少 registry 地址')
  const reg = registry.endsWith('/') ? registry : `${registry}/`
  const hostPath = reg.replace(/^https?:\/\//, '')
  const lines = [`registry=${reg}`]
  if (token) {
    lines.push(`//${hostPath}:_authToken=${token}`)
  } else if (user) {
    const b = Buffer.from(`${user}:${pass ?? ''}`).toString('base64')
    lines.push(`//${hostPath}:_auth=${b}`)
  }
  if (insecure) lines.push('strict-ssl=false')
  for (const s of scopes) lines.push(`${s}:registry=${reg}`)
  return lines.join('\n') + '\n'
}

export function writeNpmrc(file, opts) {
  fs.writeFileSync(file, buildNpmrc(opts), { mode: 0o600 })
  return file
}

/** 从 node_modules 里推断用到的 scope，生成 @scope:registry 行 */
export function scopesFromPackages(packages) {
  const set = new Set()
  for (const p of packages) {
    if (p.name.startsWith('@')) set.add(p.name.split('/')[0])
  }
  return [...set]
}
