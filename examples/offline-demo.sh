#!/usr/bin/env bash
# 离线场景演练：模拟“断网的机器上，把工程里的 node_modules 发布到内网私服，
# 团队其他人从私服安装”。
#
# 用独立的网络命名空间（unshare -n）真的把公网切断，只保留 127.0.0.1。
# 仅 Linux 支持网络隔离；其他平台退化为“不隔离”，开头会提示。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
WORK="${TMPDIR:-/tmp}/nmodp-offline-demo"
PORT="${PORT:-8090}"
REG="http://127.0.0.1:${PORT}/repository/npm-hosted/"

# ---------- 内层：在断网环境里跑 ----------
if [ "${1:-}" = "--inside" ]; then
  ip link set lo up 2>/dev/null || true
  echo "   公网检查：$(curl -s -m 2 -o /dev/null https://registry.npmjs.org/ && echo '仍可访问' || echo '不可达 ✓')"

  node "$ROOT/examples/mock-nexus.js" --port "$PORT" --dir "$WORK/nexus" --user admin --pass admin123 > "$WORK/nexus.log" 2>&1 &
  NPID=$!
  trap 'kill $NPID 2>/dev/null || true' EXIT
  sleep 1

  echo ""
  echo "== 2. 离线机：把 node_modules 里的依赖发布到私服（空 npm cache，全部需重新打包）=="
  cd "$WORK/app"
  node "$ROOT/bin/nmodp.js" mirror --registry "$REG" \
    --user admin --pass admin123 \
    --npm-cache "$WORK/empty-cache" --concurrency 8

  echo ""
  echo "== 3. 离线机：用私服重新生成 lockfile（否则团队 npm ci 会 EINTEGRITY）=="
  node "$ROOT/bin/nmodp.js" relock --registry "$REG" --user admin --pass admin123

  echo ""
  echo "== 4. 开发者工程：只拿 package.json + 新 lockfile =="
  rm -rf "$WORK/dev"; mkdir -p "$WORK/dev"
  cp "$WORK/app/package.json" "$WORK/app/package-lock.json" "$WORK/app/index.js" "$WORK/dev/"
  cd "$WORK/dev"
  node "$ROOT/bin/nmodp.js" npmrc --registry "$REG" --user admin --pass admin123 --write .npmrc

  echo ""
  echo "== 5. 从私服 npm ci =="
  npm ci --userconfig .npmrc --cache "$WORK/dev-cache" --no-audit --no-fund 2>&1 | tail -3
  node index.js

  echo ""
  echo "== 6. 再验证：没有 lockfile，直接 npm install =="
  rm -rf "$WORK/dev2" "$WORK/dev2-cache"; mkdir -p "$WORK/dev2"
  cp "$WORK/app/package.json" "$WORK/app/index.js" "$WORK/dev2/"
  cp .npmrc "$WORK/dev2/"
  cd "$WORK/dev2"
  npm install --userconfig .npmrc --cache "$WORK/dev2-cache" --no-audit --no-fund 2>&1 | tail -2
  node index.js

  echo ""
  echo "演练目录：$WORK"
  exit 0
fi

# ---------- 外层：准备工程，然后进断网环境 ----------
echo "== 0. 准备工程（这一步需要联网：模拟“联网机 npm install 好，拷到离线机”）=="
rm -rf "$WORK"; mkdir -p "$WORK/app"
cat > "$WORK/app/package.json" <<'JSON'
{
  "name": "offline-demo",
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
(cd "$WORK/app" && npm install --no-audit --no-fund --silent)

echo "== 1. 进入断网环境 =="
if unshare -n true 2>/dev/null; then
  exec unshare -n bash "$0" --inside
else
  echo "   !! 当前环境不支持 unshare -n，将以“不隔离网络”方式继续（仅演示流程）"
  exec bash "$0" --inside
fi
