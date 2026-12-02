import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import http from 'node:http'
import { URL } from 'node:url'
import { encodePath } from './util.js'

/**
 * Nexus 3 的最小 REST 客户端。
 * - raw 仓库：PUT /repository/<repo>/<path> 上传，GET 下载
 * - 支持 basic auth 与 Bearer token，支持自签证书（--insecure）
 */
export class NexusClient {
  constructor({ baseUrl, repo, user, pass, token, insecure = false }) {
    if (!baseUrl) throw new Error('缺少 --nexus（Nexus 地址）')
    let u
    try {
      u = new URL(baseUrl)
    } catch {
      throw new Error(`Nexus 地址不合法：${baseUrl}`)
    }
    this.origin = `${u.protocol}//${u.host}`
    this.basePath = u.pathname.replace(/\/+$/, '')
    // 允许用户直接把仓库地址当 --nexus 传入
    const m = this.basePath.match(/^(.*)\/repository\/([^/]+)$/)
    if (m) {
      this.basePath = m[1]
      this.repo = repo || m[2]
    } else {
      this.repo = repo
    }
    this.user = user
    this.pass = pass
    this.token = token
    this.insecure = insecure
  }

  _authHeaders() {
    if (this.token) return { authorization: `Bearer ${this.token}` }
    if (this.user) {
      const b = Buffer.from(`${this.user}:${this.pass ?? ''}`).toString('base64')
      return { authorization: `Basic ${b}` }
    }
    return {}
  }

  /** 拼出仓库内资源的完整 URL */
  url(remotePath) {
    if (/^https?:\/\//i.test(remotePath)) return remotePath
    if (!this.repo) throw new Error('缺少 --repo（仓库名）')
    const p = encodePath(remotePath)
    return `${this.origin}${this.basePath}/repository/${encodeURIComponent(this.repo)}/${p}`
  }

  request(target, { method = 'GET', headers = {}, body = null, timeout = 120000 } = {}) {
    const url = new URL(this.url(target))
    const mod = url.protocol === 'https:' ? https : http
    const opts = {
      method,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      headers: { ...this._authHeaders(), ...headers },
      rejectUnauthorized: !this.insecure,
    }
    return new Promise((resolve, reject) => {
      const req = mod.request(opts, (res) => {
        const chunks = []
        res.on('data', (d) => chunks.push(d))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
      })
      req.setTimeout(timeout, () => req.destroy(new Error(`请求超时：${method} ${url.href}`)))
      req.on('error', reject)
      if (body) req.write(body)
      req.end()
    })
  }

  async upload(localFile, remotePath, { overwrite = false } = {}) {
    const stat = fs.statSync(localFile)
    const url = this.url(remotePath)
    const parsed = new URL(url)
    const mod = parsed.protocol === 'https:' ? https : http
    const headers = {
      ...this._authHeaders(),
      'content-type': 'application/gzip',
      'content-length': stat.size,
    }
    if (!overwrite) headers['if-none-match'] = '*'

    return new Promise((resolve, reject) => {
      const req = mod.request(
        {
          method: 'PUT',
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          headers,
          rejectUnauthorized: !this.insecure,
        },
        (res) => {
          const chunks = []
          res.on('data', (d) => chunks.push(d))
          res.on('end', () =>
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
          )
        }
      )
      req.on('error', reject)
      fs.createReadStream(localFile).pipe(req)
    })
  }

  async download(remotePath, destFile) {
    const res = await this.request(remotePath, { method: 'GET' })
    if (res.status === 404) {
      const e = new Error(`远端不存在：${remotePath}`)
      e.status = 404
      throw e
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`下载失败 HTTP ${res.status}：${remotePath}`)
    }
    fs.mkdirSync(path.dirname(destFile), { recursive: true })
    fs.writeFileSync(destFile, res.body)
    return destFile
  }

  async getJson(remotePath, fallback = null) {
    try {
      const res = await this.request(remotePath, { method: 'GET' })
      if (res.status === 404) return fallback
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`HTTP ${res.status}`)
      }
      return JSON.parse(res.body.toString('utf8'))
    } catch (e) {
      if (fallback !== null) return fallback
      throw e
    }
  }

  async putJson(remotePath, obj) {
    const body = Buffer.from(JSON.stringify(obj, null, 2))
    const res = await this.request(remotePath, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      body,
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`写入失败 HTTP ${res.status}：${remotePath} ${res.body.toString('utf8').slice(0, 200)}`)
    }
    return true
  }

  async exists(remotePath) {
    const res = await this.request(remotePath, { method: 'HEAD' })
    return res.status >= 200 && res.status < 300
  }
}
