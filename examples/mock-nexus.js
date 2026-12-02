/**
 * 极简 Nexus 模拟器（仅用于本地演练 nmodp，不是生产代码）。
 *
 * 支持：
 *   raw 仓库        PUT/GET/HEAD/DELETE  /repository/<repo>/<path>
 *   npm registry    GET  /repository/<npmRepo>/<pkg>           packument
 *                   GET  /repository/<npmRepo>/<pkg>/-/<file>   tarball
 *                   PUT  /repository/<npmRepo>/<pkg>            publish
 *
 * 用法：node examples/mock-nexus.js --port 8081 --dir ./.mock-nexus --user admin --pass admin123
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from '../lib/util.js'

const opts = parseArgs(process.argv.slice(2))
const PORT = Number(opts.port || 8081)
const ROOT = path.resolve(opts.dir || './.mock-nexus')
const USER = opts.user || 'admin'
const PASS = opts.pass || 'admin123'
fs.mkdirSync(ROOT, { recursive: true })

const log = (...a) => console.log('[mock-nexus]', ...a)

function authorized(req) {
  if (!USER) return true
  const h = req.headers.authorization || ''
  if (!h.startsWith('Basic ')) return false
  const [u, p] = Buffer.from(h.slice(6), 'base64').toString().split(':')
  return u === USER && p === PASS
}

function send(res, code, body = '', headers = {}) {
  res.writeHead(code, { 'content-length': Buffer.byteLength(body), ...headers })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (d) => chunks.push(d))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

// 解析 npm packument 存储位置：<root>/_npm/<repo>/<pkg>.json
function npmMetaFile(repo, pkg) {
  return path.join(ROOT, '_npm', repo, `${pkg.replace(/\//g, '%2f')}.json`)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const parts = decodeURIComponent(url.pathname).split('/').filter(Boolean)

  if (parts[0] === 'service' && parts[1] === 'rest' && parts[2] === 'v1' && parts[3] === 'status') {
    return send(res, 200, JSON.stringify({ version: 'mock-3.0' }), { 'content-type': 'application/json' })
  }

  if (!authorized(req)) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="mock-nexus"' })
    return res.end('unauthorized')
  }

  if (parts[0] !== 'repository' || parts.length < 3) return send(res, 404, 'not found')
  const repo = parts[1]
  const restParts = parts.slice(2)
  const rest = restParts.join('/')
  const isNpm = repo.includes('npm')

  // ---------- npm registry 协议 ----------
  if (isNpm) {
    const pkgName = restParts[0].startsWith('@') ? `${restParts[0]}/${restParts[1]}` : restParts[0]
    const tail = restParts.slice(restParts[0].startsWith('@') ? 2 : 1)
    const metaFile = npmMetaFile(repo, pkgName)

    if (req.method === 'GET') {
      if (tail[0] === '-') {
        // tarball
        const file = path.join(ROOT, '_npm', repo, 'tarballs', pkgName.replace(/\//g, '%2f'), tail[1])
        if (!fs.existsSync(file)) return send(res, 404, '{"error":"no tarball"}')
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        return fs.createReadStream(file).pipe(res)
      }
      if (!fs.existsSync(metaFile)) return send(res, 404, '{"error":"not found"}')
      return send(res, 200, fs.readFileSync(metaFile, 'utf8'), { 'content-type': 'application/json' })
    }

    if (req.method === 'PUT') {
      const body = await readBody(req)
      const doc = JSON.parse(body.toString('utf8'))
      let meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : null
      if (!meta) {
        meta = { name: doc.name, 'dist-tags': { latest: '0.0.0' }, versions: {}, _rev: '0' }
      }
      const version = doc['dist-tags']?.latest || Object.keys(doc.versions || {})[0]
      if (meta.versions[version]) {
        return send(res, 403, JSON.stringify({ error: `cannot publish over existing version ${version}` }), {
          'content-type': 'application/json',
        })
      }
      // 保存 attachment 里的 tarball
      for (const [fname, att] of Object.entries(doc._attachments || {})) {
        const dir = path.join(ROOT, '_npm', repo, 'tarballs', pkgName.replace(/\//g, '%2f'))
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, path.basename(fname)), Buffer.from(att.data, 'base64'))
      }
      for (const [v, info] of Object.entries(doc.versions || {})) {
        meta.versions[v] = info
        meta['dist-tags'].latest = v
      }
      fs.mkdirSync(path.dirname(metaFile), { recursive: true })
      fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))
      log('publish', pkgName, version)
      return send(res, 201, JSON.stringify({ ok: true }), { 'content-type': 'application/json' })
    }
    return send(res, 405, 'method not allowed')
  }

  // ---------- raw 仓库 ----------
  const file = path.join(ROOT, repo, rest)
  if (!file.startsWith(path.join(ROOT, repo))) return send(res, 400, 'bad path')

  if (req.method === 'PUT') {
    if (fs.existsSync(file) && req.headers['if-none-match'] === '*') {
      return send(res, 412, 'precondition failed')
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const body = await readBody(req)
    fs.writeFileSync(file, body)
    log('PUT', `${repo}/${rest}`, `${body.length} B`)
    return send(res, 204)
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'not found')
    const stat = fs.statSync(file)
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': stat.size,
      etag: `"${stat.size}"`,
    })
    if (req.method === 'HEAD') return res.end()
    return fs.createReadStream(file).pipe(res)
  }

  if (req.method === 'DELETE') {
    fs.rmSync(file, { force: true })
    return send(res, 204)
  }

  send(res, 405, 'method not allowed')
})

server.listen(PORT, () => {
  log(`listening on http://127.0.0.1:${PORT}`)
  log(`root: ${ROOT}`)
  log(`auth: ${USER}:${PASS}`)
})
