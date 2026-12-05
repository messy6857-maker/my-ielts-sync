"use strict";
// my-ielts sync 数据库每日备份
// 跑法: node --experimental-sqlite backup.js （由 systemd 定时器 my-ielts-sync-backup.timer 每天触发）
//
// 做的事：
// 1. 用 SQLite 的 VACUUM INTO 在服务运行中生成一致性快照（不停服、不锁死写入）
// 2. 对快照做 PRAGMA integrity_check，确认能打开、数据完整
// 3. gzip 压缩到 BACKUP_DIR/daily/，每周日另存一份到 BACKUP_DIR/weekly/
// 4. 按保留策略清理旧备份（默认日备份 14 份、周备份 8 份）
// 5. 可选：用 rclone 复制到异地（BACKUP_RCLONE_REMOTE），并清理异地过旧文件
// 6. 可选：成功/失败后 ping 一个心跳地址（BACKUP_PING_URL，如 healthchecks.io）
// 7. 成功后把时间写进 DATA_DIR/.last-backup，/api/health 会带出备份距今多少小时
//
// 环境变量（都可在 /etc/my-ielts-sync.env 里设置）：
//   DATA_DIR              数据目录，默认 /opt/my-ielts-sync/data
//   BACKUP_DIR            本机备份目录，默认 /var/backups/my-ielts-sync
//   BACKUP_KEEP_DAILY     保留日备份份数，默认 14
//   BACKUP_KEEP_WEEKLY    保留周备份份数，默认 8
//   BACKUP_RCLONE_REMOTE  rclone 目标，如 r2:my-ielts-backup ；不设则不做异地备份
//   BACKUP_REMOTE_MAX_AGE 异地保留时长，默认 60d（rclone 时间格式）
//   BACKUP_PING_URL       心跳地址；成功时 GET 它，失败时 GET 它 + "/fail"

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { pipeline } = require("stream/promises");
const { spawnSync } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const NAME_RE = /^sync-(\d{4}-\d{2}-\d{2})_(\d{6})Z\.db\.gz$/;

function stampOf(date) {
  const iso = date.toISOString(); // 2026-12-05T03:30:00.000Z
  return `${iso.slice(0, 10)}_${iso.slice(11, 19).replace(/:/g, "")}Z`;
}

function listBackups(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => NAME_RE.test(f))
    .sort(); // 文件名即 UTC 时间，字典序 = 时间序
}

// 只保留最新的 keep 份，返回被删除的文件名
function prune(dir, keep) {
  const files = listBackups(dir);
  const remove = keep > 0 ? files.slice(0, Math.max(0, files.length - keep)) : [];
  for (const f of remove) fs.rmSync(path.join(dir, f), { force: true });
  return remove;
}

function snapshot(dbPath, outPath) {
  const src = new DatabaseSync(dbPath, { readOnly: true });
  try {
    src.exec("PRAGMA busy_timeout = 15000");
    const escaped = outPath.replace(/'/g, "''");
    src.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    src.close();
  }
  const copy = new DatabaseSync(outPath, { readOnly: true });
  try {
    const check = copy.prepare("PRAGMA integrity_check").all();
    const ok = check.length === 1 && Object.values(check[0])[0] === "ok";
    if (!ok) throw new Error("备份快照 integrity_check 未通过: " + JSON.stringify(check));
    const hasUsers = copy
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'")
      .get();
    const users = hasUsers ? copy.prepare("SELECT COUNT(*) AS n FROM users").get().n : 0;
    return { users: Number(users) };
  } finally {
    copy.close();
  }
}

async function gzipFile(from, to) {
  await pipeline(
    fs.createReadStream(from),
    zlib.createGzip({ level: 9 }),
    fs.createWriteStream(to, { mode: 0o600 }),
  );
}

function rclone(args) {
  const r = spawnSync("rclone", args, { encoding: "utf8" });
  if (r.error) throw new Error("rclone 无法运行（是否已安装？）: " + r.error.message);
  if (r.status !== 0)
    throw new Error(`rclone ${args[0]} 失败 (exit ${r.status}): ${(r.stderr || "").trim()}`);
}

async function runBackup(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || new Date();
  const dataDir = opts.dataDir || env.DATA_DIR || "/opt/my-ielts-sync/data";
  const backupDir = opts.backupDir || env.BACKUP_DIR || "/var/backups/my-ielts-sync";
  const keepDaily = Number(env.BACKUP_KEEP_DAILY || 14);
  const keepWeekly = Number(env.BACKUP_KEEP_WEEKLY || 8);
  const remote = (env.BACKUP_RCLONE_REMOTE || "").trim();
  const remoteMaxAge = (env.BACKUP_REMOTE_MAX_AGE || "60d").trim();
  const runRclone = opts.rclone || rclone;

  const dbPath = path.join(dataDir, "sync.db");
  if (!fs.existsSync(dbPath)) throw new Error("找不到数据库: " + dbPath);

  const dailyDir = path.join(backupDir, "daily");
  const weeklyDir = path.join(backupDir, "weekly");
  fs.mkdirSync(dailyDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(weeklyDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupDir, 0o700);

  const name = `sync-${stampOf(now)}.db.gz`;
  const tmpDb = path.join(backupDir, `.tmp-${process.pid}-${Date.now()}.db`);
  const tmpGz = tmpDb + ".gz";
  const finalPath = path.join(dailyDir, name);
  let info;
  try {
    info = snapshot(dbPath, tmpDb);
    await gzipFile(tmpDb, tmpGz);
    fs.renameSync(tmpGz, finalPath);
  } finally {
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(tmpGz, { force: true });
  }
  const bytes = fs.statSync(finalPath).size;

  // 周备份：周日（UTC）或周备份目录里最近一份已超过 6 天
  const weekly = listBackups(weeklyDir);
  const lastWeekly = weekly.length ? weekly[weekly.length - 1].match(NAME_RE)[1] : null;
  const daysSince = lastWeekly
    ? (Date.parse(stampOf(now).slice(0, 10)) - Date.parse(lastWeekly)) / 86400000
    : Infinity;
  let weeklyCopy = null;
  if (now.getUTCDay() === 0 || daysSince > 6) {
    weeklyCopy = path.join(weeklyDir, name);
    fs.copyFileSync(finalPath, weeklyCopy);
  }

  const pruned = [...prune(dailyDir, keepDaily), ...prune(weeklyDir, keepWeekly)];

  if (remote) {
    runRclone(["copyto", finalPath, `${remote.replace(/\/+$/, "")}/daily/${name}`]);
    if (weeklyCopy)
      runRclone(["copyto", weeklyCopy, `${remote.replace(/\/+$/, "")}/weekly/${name}`]);
    runRclone(["delete", "--min-age", remoteMaxAge, `${remote.replace(/\/+$/, "")}/daily`]);
  }

  const status = {
    at: now.toISOString(),
    file: finalPath,
    bytes,
    users: info.users,
    remote: remote ? true : false,
  };
  fs.writeFileSync(path.join(dataDir, ".last-backup"), JSON.stringify(status), { mode: 0o600 });
  return { ...status, weekly: weeklyCopy, pruned };
}

async function ping(url) {
  if (!url) return;
  try {
    await fetch(url, { signal: AbortSignal.timeout(10000) });
  } catch (e) {
    console.error("心跳 ping 失败:", e.message);
  }
}

if (require.main === module) {
  const pingUrl = (process.env.BACKUP_PING_URL || "").trim();
  runBackup()
    .then(async (r) => {
      console.log(
        `备份完成: ${r.file} (${(r.bytes / 1024).toFixed(1)} KiB, ${r.users} 个账号)` +
          (r.weekly ? "，已另存周备份" : "") +
          (r.remote ? "，已复制到异地" : "") +
          (r.pruned.length ? `，清理旧备份 ${r.pruned.length} 份` : ""),
      );
      await ping(pingUrl);
    })
    .catch(async (e) => {
      console.error("备份失败:", e.stack || e.message);
      await ping(pingUrl && pingUrl.replace(/\/+$/, "") + "/fail");
      process.exit(1);
    });
}

module.exports = { runBackup, prune, listBackups, stampOf };
