#!/usr/bin/env bash
# 从备份恢复 my-ielts sync 数据库
# 用法：sudo bash deploy/restore.sh /var/backups/my-ielts-sync/daily/sync-2026-12-05_193000Z.db.gz
# 会先停服务，把当前数据库挪到 data/sync.db.before-restore-时间（不删除），
# 再解压备份、校验完整性、启动服务并做健康检查。任何一步失败都会尽量放回原数据库。
set -euo pipefail

BACKUP_FILE="${1:-}"
APP_DIR="${APP_DIR:-/opt/my-ielts-sync}"
DATA_DIR="${DATA_DIR:-$APP_DIR/data}"
PORT="${PORT:-3001}"
[ -n "$BACKUP_FILE" ] && [ -f "$BACKUP_FILE" ] || { echo "用法：sudo bash deploy/restore.sh <备份文件.db.gz>"; exit 1; }

STAMP=$(date +%F-%H%M%S)
TMP_DB=$(mktemp "$DATA_DIR/.restore-XXXXXX.db")
trap 'rm -f "$TMP_DB"' EXIT

echo "==> 1/4 解压并校验备份"
gzip -dc "$BACKUP_FILE" > "$TMP_DB"
node --experimental-sqlite -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const r = db.prepare('PRAGMA integrity_check').all();
if (r.length !== 1 || Object.values(r[0])[0] !== 'ok') { console.error('备份校验失败', r); process.exit(1); }
console.log('备份校验通过，账号数：' + db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
" "$TMP_DB"

echo "==> 2/4 停止服务并保留当前数据库"
systemctl stop my-ielts-sync
OLD="$DATA_DIR/sync.db.before-restore-$STAMP"
if [ -f "$DATA_DIR/sync.db" ]; then
  mkdir -p "$OLD"
  for f in sync.db sync.db-wal sync.db-shm; do
    [ ! -f "$DATA_DIR/$f" ] || mv "$DATA_DIR/$f" "$OLD/"
  done
  echo "原数据库已移到 $OLD"
fi

rollback() {
  echo "恢复失败，放回原数据库"
  systemctl stop my-ielts-sync || true
  rm -f "$DATA_DIR/sync.db" "$DATA_DIR/sync.db-wal" "$DATA_DIR/sync.db-shm"
  [ ! -d "$OLD" ] || mv "$OLD"/* "$DATA_DIR/"
  systemctl start my-ielts-sync || true
  exit 1
}

echo "==> 3/4 写入备份数据库"
install -m 600 "$TMP_DB" "$DATA_DIR/sync.db" || rollback

echo "==> 4/4 启动服务并检查"
systemctl start my-ielts-sync || rollback
sleep 2
curl -fsS --retry 5 --retry-delay 2 --retry-all-errors "http://127.0.0.1:${PORT}/api/health" >/dev/null || rollback
echo "恢复完成。原数据库保留在 $OLD，确认无误后可手动删除。"
echo "提示：各设备下次同步时会和恢复后的数据按条目合并，设备上较新的记录会重新上传。"
