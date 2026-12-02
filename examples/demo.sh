#!/usr/bin/env bash
# 本地一键演练：模拟 Nexus → 发布快照 → 干净目录还原 → 自测
# 需要联网（先 npm install 一次），演练过程本身全部走本机 mock Nexus。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
WORK="${TMPDIR:-/tmp}/nmodp-demo"
PORT="${PORT:-8081}"

echo "== 1. 准备示例项目 =="
rm -rf "$WORK"; mkdir -p "$WORK/app"
cat > "$WORK/app/package.json" <<'JSON'
{
  "name": "demo-app",
  "version": "1.0.0",
  "private": true,
  "dependencies": { "express": "^4.21.2", "dayjs": "^1.11.13", "ms": "^2.1.3" }
}
JSON
cat > "$WORK/app/index.js" <<'JS'
const express = require('express');
const dayjs = require('dayjs');
const ms = require('ms');
const app = express();
app.get('/', (req, res) => res.json({ ok: true, time: dayjs().format(), keepAlive: ms('2 days') }));
const s = app.listen(3999, async () => {
  const r = await fetch('http://127.0.0.1:3999/');
  console.log('SELF-TEST OK', await r.text());
  s.close();
});
JS
cd "$WORK/app" && npm install --no-audit --no-fund --silent

echo "== 2. 启动 mock Nexus =="
node "$ROOT/examples/mock-nexus.js" --port "$PORT" --dir "$WORK/nexus" > "$WORK/nexus.log" 2>&1 &
NEXUS_PID=$!
trap 'kill $NEXUS_PID 2>/dev/null || true' EXIT
for i in $(seq 1 30); do
  curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break || sleep 0.2
done

export NEXUS_USER=admin NEXUS_PASS=admin123

echo "== 3. 发布整树快照 =="
node "$ROOT/bin/nmodp.js" snapshot --nexus "http://127.0.0.1:$PORT" --repo node-bundles --version v1

echo "== 4. 干净目录还原 =="
mkdir -p "$WORK/offline"
cp "$WORK/app/package.json" "$WORK/app/package-lock.json" "$WORK/app/index.js" "$WORK/offline/"
cd "$WORK/offline"
node "$ROOT/bin/nmodp.js" restore --nexus "http://127.0.0.1:$PORT" --repo node-bundles --version latest

echo "== 5. 运行还原后的项目 =="
node index.js

echo ""
echo "演练目录：$WORK"
