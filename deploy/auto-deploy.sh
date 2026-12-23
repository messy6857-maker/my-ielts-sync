#!/usr/bin/env bash
# my-ielts sync 自动更新：由 my-ielts-sync-deploy.timer 每 30 分钟运行一次。
# main 有新提交、且 GitHub 上该提交的测试已通过时，才更新 /opt/my-ielts-sync 并重启服务；
# 新版本没有正常启动就换回旧版本。不碰 data/、Caddy、systemd 配置和 /etc/my-ielts-sync.env。
#
# 本文件由 setup-auto-deploy.sh 安装到 /usr/local/sbin/my-ielts-sync-deploy，不会自动更新自己：
# 合并到仓库的代码不能借此扩大它在服务器上的权限。改了本文件要在服务器上重跑 setup-auto-deploy.sh。
set -euo pipefail
umask 022

REPO="${REPO:-messy6857-maker/my-ielts-sync}"
REPO_URL="${REPO_URL:-https://github.com/$REPO.git}"
API_URL="${API_URL:-https://api.github.com}"
APP_DIR="${APP_DIR:-/opt/my-ielts-sync}"
STATE_DIR="${STATE_DIR:-/var/lib/my-ielts-sync-deploy}"
SERVICE="${SERVICE:-my-ielts-sync}"
PORT="${PORT:-3001}"
SMOKE_PORT="${SMOKE_PORT:-3991}"
HEALTH_TRIES="${HEALTH_TRIES:-30}"

# 仓库里的代码（装依赖、试启动）一律以 nobody 运行，不用 root
AS_NOBODY=()
if [ "$(id -u)" = 0 ]; then
  AS_NOBODY=(setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups --no-new-privs --)
fi

wait_healthy() { # $1=端口 $2=期望的版本（空则只要求 ok）
  local body
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    body=$(curl -fsS --noproxy '*' --max-time 5 "http://127.0.0.1:$1/api/health" 2>/dev/null || true)
    if [[ "$body" == *'"ok":true'* ]] && { [ -z "$2" ] || [[ "$body" == *"\"version\":\"$2\""* ]]; }; then
      return 0
    fi
    sleep 1
  done
  return 1
}

SHA=$(timeout 60 git ls-remote "$REPO_URL" refs/heads/main | cut -f1)
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "读不到 main 的最新提交"; exit 1; }
[ "$SHA" != "$(cat "$APP_DIR/REVISION" 2>/dev/null || true)" ] || exit 0
mkdir -p "$STATE_DIR"
# 试过且失败的版本不再反复重试，等下一个提交
[ "$SHA" != "$(cat "$STATE_DIR/failed" 2>/dev/null || true)" ] || exit 0

CI=$(curl -fsS --max-time 30 -H 'Accept: application/vnd.github+json' \
  "$API_URL/repos/$REPO/commits/$SHA/check-runs?check_name=test" | node -e '
  let s = "";
  process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const runs = JSON.parse(s).check_runs.filter((r) => r.app && r.app.slug === "github-actions");
    if (!runs.length || runs.some((r) => r.status !== "completed")) return console.log("pending");
    console.log(runs.every((r) => r.conclusion === "success") ? "success" : "failure");
  });')
[ "$CI" = success ] || { echo "$SHA 的测试状态为 $CI，暂不更新"; exit 0; }

echo "开始更新到 $SHA"
NEXT="$STATE_DIR/next"
PREV="$STATE_DIR/prev"
NEW_MODULES="$APP_DIR/.node_modules.new"
TMP=$(mktemp -d)
SMOKE_PID=
cleanup() {
  [ -z "$SMOKE_PID" ] || kill "$SMOKE_PID" 2>/dev/null || true
  rm -rf "${TMP:?}" "${NEXT:?}" "${NEW_MODULES:?}"
}
trap cleanup EXIT

# 1. 取代码、装依赖，全部在旁边的目录里完成，不影响正在运行的服务
rm -rf "${NEXT:?}"
mkdir -p "$NEXT" "$TMP/repo" "$TMP/src" "$TMP/home" "$TMP/data"
git -C "$TMP/repo" init -q
timeout 120 git -C "$TMP/repo" fetch -q --depth 1 "$REPO_URL" "$SHA"
git -C "$TMP/repo" archive "$SHA" | tar -x -C "$TMP/src"
FILES=()
for f in "$TMP"/src/*.js "$TMP"/src/*.html "$TMP/src/package.json" "$TMP/src/package-lock.json"; do
  if [ -f "$f" ] && [ ! -L "$f" ]; then
    cp "$f" "$NEXT/"
    FILES+=("$(basename "$f")")
  fi
done
printf '%s\n' "$SHA" > "$NEXT/REVISION"
chmod 711 "$TMP"
if [ "$(id -u)" = 0 ]; then chown -R nobody "$NEXT" "$TMP/home" "$TMP/data"; fi
cd "$NEXT"
"${AS_NOBODY[@]}" env HOME="$TMP/home" \
  timeout 300 npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error

# 2. 用临时空数据库在另一个端口试启动，起不来就不动线上
"${AS_NOBODY[@]}" env HOME="$TMP/home" DATA_DIR="$TMP/data" PORT="$SMOKE_PORT" \
  node --experimental-sqlite server.js > "$TMP/smoke.log" 2>&1 &
SMOKE_PID=$!
cd /
if ! wait_healthy "$SMOKE_PORT" "$SHA"; then
  tail -n 20 "$TMP/smoke.log"
  printf '%s\n' "$SHA" > "$STATE_DIR/failed"
  echo "新版本试启动失败，线上仍是旧版本"
  exit 1
fi
kill "$SMOKE_PID" 2>/dev/null || true
wait "$SMOKE_PID" 2>/dev/null || true
SMOKE_PID=
if [ "$(id -u)" = 0 ]; then chown -R root:root "$NEXT"; fi

# 3. 留一份旧版本，再替换。REVISION 最后写：中途断电的话下次会重新更新
rm -rf "${PREV:?}"
mkdir -p "$PREV"
for f in "${FILES[@]}" REVISION; do
  if [ -f "$APP_DIR/$f" ]; then cp -p "$APP_DIR/$f" "$PREV/"; fi
done
if [ -d "$APP_DIR/node_modules" ]; then cp -a "$APP_DIR/node_modules" "$PREV/"; fi

put_in_place() { # $1=来源目录：替换程序文件和依赖
  local f
  if [ -d "$1/node_modules" ]; then
    rm -rf "${NEW_MODULES:?}"
    cp -a "$1/node_modules" "$NEW_MODULES" || return 1
    rm -rf "${APP_DIR:?}/node_modules"
    mv "$NEW_MODULES" "$APP_DIR/node_modules" || return 1
  fi
  for f in "${FILES[@]}" REVISION; do
    if [ -f "$1/$f" ]; then
      install -m 644 "$1/$f" "$APP_DIR/$f" || return 1
    else
      rm -f "${APP_DIR:?}/${f:?}"
    fi
  done
}

if put_in_place "$NEXT" && systemctl restart "$SERVICE" && wait_healthy "$PORT" "$SHA"; then
  echo "更新完成：$SHA"
  exit 0
fi

echo "新版本没有正常运行，换回旧版本"
printf '%s\n' "$SHA" > "$STATE_DIR/failed"
put_in_place "$PREV" || echo "换回旧文件时出错"
systemctl restart "$SERVICE" || true
if wait_healthy "$PORT" ""; then
  echo "已换回旧版本，服务正常"
else
  echo "换回旧版本后服务仍不正常，请查看 journalctl -u $SERVICE"
fi
exit 1
