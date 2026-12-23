#!/usr/bin/env bash
# 开启 my-ielts sync 自动更新（在服务器上以 root 运行一次，可重复运行）：
#   D=$(mktemp -d) && git clone -q --depth 1 https://github.com/messy6857-maker/my-ielts-sync.git "$D" && bash "$D/deploy/setup-auto-deploy.sh"
# 只新增 3 个文件：/usr/local/sbin/my-ielts-sync-deploy 和同名的 systemd service / timer。
# 不改 Caddy、不改现有服务配置。关闭自动更新：systemctl disable --now my-ielts-sync-deploy.timer
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR=/opt/my-ielts-sync
fail() { echo "没有开启：$1"; exit 1; }

[ "$(id -u)" = 0 ] || fail "请用 root 运行"
for c in git curl node npm setpriv systemctl; do command -v "$c" >/dev/null || fail "缺少命令 $c"; done
[ -f "$APP_DIR/server.js" ] || fail "$APP_DIR/server.js 不存在"
systemctl cat my-ielts-sync.service 2>/dev/null | grep "^ExecStart=.*$APP_DIR/server.js" >/dev/null \
  || fail "my-ielts-sync 服务不是从 $APP_DIR/server.js 启动的"
# 更新器在受限环境里用系统 PATH、以 nobody 运行 node 和 npm，装在 /root 下的不可用
(cd / && export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin \
  && setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups -- sh -c 'node -v && HOME=/tmp npm -v' >/dev/null) \
  || fail "node / npm 没有装在系统目录里：$(command -v node)"
curl -fsS --noproxy '*' --max-time 5 http://127.0.0.1:3001/api/health >/dev/null \
  || fail "同步服务现在没有在 3001 端口正常运行"

install -m 755 "$HERE/auto-deploy.sh" /usr/local/sbin/my-ielts-sync-deploy
install -m 644 "$HERE/my-ielts-sync-deploy.service" "$HERE/my-ielts-sync-deploy.timer" /etc/systemd/system/
systemctl daemon-reload

echo "正在更新到最新版本，大约需要一分钟……"
rm -f /var/lib/my-ielts-sync-deploy/failed
if ! systemctl start my-ielts-sync-deploy.service; then
  journalctl -u my-ielts-sync-deploy --no-pager -o cat -n 25
  fail "第一次更新没有成功，请把上面的内容截图发给 Claude"
fi
systemctl enable --now my-ielts-sync-deploy.timer
journalctl -u my-ielts-sync-deploy --no-pager -o cat -n 6
curl -fsS --noproxy '*' http://127.0.0.1:3001/api/health
echo
echo "同步服务的运行账号：$(systemctl show -p User --value my-ielts-sync | grep . || echo root)"
echo "自动更新已开启"
