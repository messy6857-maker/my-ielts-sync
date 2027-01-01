"use strict";
const { expandDeletionData } = require("./retention");
const { expandStatsData } = require("./stats-archive");
// my-ielts sync server: 账号 + 学习数据多设备同步
// 跑法: node --experimental-sqlite server.js  (Node 22+)
// 数据: ./data/sync.db (SQLite，Node 内置 node:sqlite，零 native 依赖)

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dns = require("dns");
const zlib = require("zlib");
const { DatabaseSync } = require("node:sqlite");
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { openErrorLog } = require("./error-log");
const {
  protocolVersion,
  mergeData,
  mergeDataWithReport,
  decode,
} = require("./sync-protocol");

const PORT = Number(process.env.PORT || 3001);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const CRON_TOKEN = process.env.CRON_TOKEN || "";
// 查看网站错误记录用的口令；没单独设置时沿用 CRON_TOKEN
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || CRON_TOKEN;
fs.mkdirSync(DATA_DIR, { recursive: true });

// JWT 密钥：环境变量优先，否则生成并落盘
const SECRET_FILE = path.join(DATA_DIR, ".jwt_secret");
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  if (fs.existsSync(SECRET_FILE)) {
    JWT_SECRET = fs.readFileSync(SECRET_FILE, "utf8").trim();
  } else {
    JWT_SECRET = crypto.randomBytes(48).toString("hex");
    fs.writeFileSync(SECRET_FILE, JWT_SECRET, { mode: 0o600 });
    console.log("generated new JWT secret");
  }
}

const db = new DatabaseSync(path.join(DATA_DIR, "sync.db"));
db.exec("PRAGMA journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS sync_backups (user_id INTEGER NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(user_id));
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sync_data (
    user_id INTEGER PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS daily_readings (
    date TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (date, user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

const USERNAME_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5]{2,20}$/;
// 新注册密码（与前端一致）：至少 8 个字符，按 Unicode 码点计数（一个 emoji、一个汉字都算 1 个）；
// bcrypt 只取前 72 字节，超出部分会被忽略，所以超过 72 字节直接拒绝。登录不受影响，旧的 4 位密码照常可用。
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72;
// 用户不存在时也做一次 bcrypt 比较，避免靠响应时间判断用户名是否存在
let dummyPasswordHash = null;
function dummyHash() {
  dummyPasswordHash ??= bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);
  return dummyPasswordHash;
}
// SQLite 唯一约束冲突（node:sqlite：errcode 2067 = SQLITE_CONSTRAINT_UNIQUE）
function isUniqueViolation(error) {
  return (
    error?.errcode === 2067 ||
    /UNIQUE constraint failed/.test(String(error?.message || ""))
  );
}
// 定时任务令牌：恒定时间比较（先取 SHA-256 摘要，长度一致）
function cronAuthorized(req) {
  const given = req.headers["x-cron-token"];
  if (!CRON_TOKEN || typeof given !== "string") return false;
  const digest = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(given), digest(CRON_TOKEN));
}

const errorLog = openErrorLog(DATA_DIR);
function adminAuthorized(req) {
  const given = req.headers["x-admin-token"];
  if (!ADMIN_TOKEN || typeof given !== "string") return false;
  const digest = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(given), digest(ADMIN_TOKEN));
}

const app = express();
// 只信任本机 Caddy 这一跳反代，否则 req.ip 对所有用户都是 127.0.0.1，
// 登录限流会变成全站共享一个桶（任一来源打满即锁住所有人登录）。
app.set("trust proxy", 1);
app.use(cors()); // 前端在 GitHub Pages，允许跨域
// inflate:false：前端从不发压缩的请求体；拒收 gzip/deflate 请求体，避免“压缩炸弹”和
// body-parser 解压相关的拒绝服务漏洞（GHSA-27r3-jxmh-p828）
app.use(express.json({ limit: "5mb", inflate: false })); // Per-request cap; clients upload bounded batches.
// 压缩较大的 JSON 响应：同步数据大多是重复的键名，压缩后只剩一小部分，手机网络下登录快很多。
// Caddy 没有给 API 开压缩，所以在这里做；很小的响应压缩没有意义，原样返回。
const GZIP_MIN_BYTES = 1024;
app.use((req, res, next) => {
  if (!req.acceptsEncodings("gzip")) return next();
  const plainJson = res.json.bind(res);
  res.json = (body) => {
    const text = Buffer.from(JSON.stringify(body) ?? "");
    if (text.length < GZIP_MIN_BYTES) return plainJson(body);
    zlib.gzip(text, { level: 5 }, (error, packed) => {
      if (res.headersSent || res.destroyed) return;
      if (error) return plainJson(body);
      res.vary("Accept-Encoding");
      res.set("Content-Type", "application/json; charset=utf-8");
      res.set("Content-Encoding", "gzip");
      res.send(packed);
    });
    return res;
  };
  next();
});
// 请求 id：只进服务端日志（排障用），不改客户端响应文案。
app.use((req, _res, next) => {
  req.requestId = crypto.randomUUID();
  next();
});

// 登录/注册接口限流：防爆破
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60 });

// AI 中转限流：按账号分桶（auth 在前，req.user 已就绪；不按 IP 分桶，
// 避免反代后所有用户共用一个桶）。60 次/15 分钟远高于正常批改频率。
const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `ai:${req.user?.uid ?? "anon"}`,
  handler: (req, res) =>
    res.status(429).json({ ok: false, message: "AI 请求过于频繁，请稍后再试" }),
});
// 同步接口限流：按账号分桶，阈值宽松到正常同步与重试风暴之外
// （登录拉取 + 8 秒防抖推送 + 可见性拉取远低于此；只挡循环 hammer）。
// 上限可用 SYNC_RATE_LIMIT_MAX 覆盖（测试用），默认 600 次/15 分钟。
const syncLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.SYNC_RATE_LIMIT_MAX || 600),
  keyGenerator: (req) => `sync:${req.user?.uid ?? "anon"}`,
  handler: (req, res) =>
    res
      .status(429)
      .json({ ok: false, message: "同步请求过于频繁，请稍后再试" }),
});
// GET /api/sync 合并缓存（S-Opt-#7 无协议变更的安全子集）：同一账号的
// 存储行只在 PUT 时变化，以 updated_at 为键缓存合并结果；PUT 后失效。
// 增量 GET/PUT（仅回变化条目）需改动同步协议形状，本次不做。
const syncGetCache = new Map();
function cachedSyncGet(uid, updatedAt) {
  const hit = syncGetCache.get(uid);
  if (!hit || hit.updatedAt !== updatedAt || Date.now() - hit.at > 60000) {
    syncGetCache.delete(uid);
    return null;
  }
  syncGetCache.delete(uid);
  syncGetCache.set(uid, hit);
  return hit.data;
}
function storeSyncGet(uid, updatedAt, data) {
  syncGetCache.delete(uid);
  if (Buffer.byteLength(JSON.stringify(data)) > 1024 * 1024) return;
  if (syncGetCache.size >= 100)
    syncGetCache.delete(syncGetCache.keys().next().value);
  syncGetCache.set(uid, { updatedAt, data, at: Date.now() });
}
// AI 中转白名单：只允许代码里真实存在的默认 AI 端点 host。
// 前端默认 baseUrl（useAISettings.ts）为 https://api-cdn.thehive.ai/api/v3；
// 设置页 placeholder 的 deepseek 地址只是示例占位、并非默认值，不列入。
const AI_ALLOWED_HOSTS = ["api-cdn.thehive.ai", "api.openai.com", "api.deepseek.com"];
// 白名单 hostname 归一化：URL 解析保留尾点（api-cdn.thehive.ai.），
// 校验前去掉尾点，避免合法地址被误拒；大小写已由 URL 解析自动小写。
function normalizeAiHost(hostname) {
  return String(hostname || "").replace(/\.$/, "");
}
// 纯函数：IP 是否落在私有/保留段。IPv4-mapped 的 IPv6 按内嵌 IPv4 判定。
function isPrivateOrReservedIp(ip) {
  if (typeof ip !== "string") return false;
  const v = ip.toLowerCase().split("%")[0];
  if (v.includes(":")) {
    if (v === "::" || v === "::1") return true;
    if (v.startsWith("::ffff:")) {
      const rest = v.slice(7);
      if (rest.includes(".")) return isPrivateOrReservedIp(rest);
      // ::ffff:0:0/96 的十六进制写法：取后 32 位还原为 IPv4
      const groups = v.split(":").filter(Boolean);
      if (groups.length >= 2) {
        const hi = parseInt(groups[groups.length - 2], 16);
        const lo = parseInt(groups[groups.length - 1], 16);
        if (Number.isInteger(hi) && Number.isInteger(lo))
          return isPrivateOrReservedIp(
            `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`,
          );
      }
      return false;
    }
    let normalized = v;
    if (v.includes(".")) {
      const offset = v.lastIndexOf(":");
      const tail = v
        .slice(offset + 1)
        .split(".")
        .map(Number);
      if (
        tail.length === 4 &&
        tail.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      )
        normalized =
          v.slice(0, offset + 1) +
          ((tail[0] << 8) | tail[1]).toString(16) +
          ":" +
          ((tail[2] << 8) | tail[3]).toString(16);
    }
    const groups = expandIPv6(normalized);
    if (!groups) return false;
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff)
      return isPrivateOrReservedIp(
        `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`,
      );
    // RFC 6052 well-known NAT64 prefix: apply IPv4 filtering to its embedded address.
    if (
      groups[0] === 0x64 &&
      groups[1] === 0xff9b &&
      groups.slice(2, 6).every((g) => g === 0)
    )
      return isPrivateOrReservedIp(
        `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`,
      );
    // Teredo embeds a server IPv4 plus an obfuscated client IPv4 (RFC 4380).
    if (groups[0] === 0x2001 && groups[1] === 0) {
      const server = `${groups[2] >> 8}.${groups[2] & 255}.${groups[3] >> 8}.${groups[3] & 255}`;
      const hi = groups[6] ^ 0xffff,
        lo = groups[7] ^ 0xffff;
      return (
        isPrivateOrReservedIp(server) ||
        isPrivateOrReservedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
      );
    }
    const [g0, g1] = groups;
    if (g0 === 0 && g1 === 0 && groups.slice(2).every((g) => g === 0))
      return true; // ::/128
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 组播
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 文档
    return false;
  }
  const parts = v.split(".");
  if (parts.length !== 4) return false;
  const n = parts.map((p) => Number(p));
  if (n.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  const [a, b, c] = n;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGN
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24、192.0.2/24 TEST-NET-1
  if (a === 192 && b === 168) return true;
  if (a === 198 && b === 18) return true; // 198.18/15 基准测试
  if (a === 198 && b === 51 && n[2] === 100) return true;
  if (a === 203 && b === 0 && n[2] === 113) return true;
  if (a >= 224) return true; // 组播 + 240/4 保留
  return false;
}
function expandIPv6(v) {
  const halves = v.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (head.length + tail.length > 8) return null;
  const groups = [
    ...head,
    ...Array(8 - head.length - tail.length).fill("0"),
    ...tail,
  ];
  const nums = groups.map((g) => parseInt(g, 16));
  return nums.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)
    ? null
    : nums;
}

// 健康检查：确认数据库可读；并带出最近一次备份距今的小时数（外部监控据此报警）
const LAST_BACKUP_FILE = path.join(DATA_DIR, ".last-backup");
function lastBackupInfo() {
  try {
    const at = Date.parse(JSON.parse(fs.readFileSync(LAST_BACKUP_FILE, "utf8")).at);
    if (!Number.isFinite(at)) return null;
    return { at: new Date(at).toISOString(), ageHours: Math.round(((Date.now() - at) / 3600000) * 10) / 10 };
  } catch {
    return null;
  }
}
// 自动更新（deploy/auto-deploy.sh）写入的提交号；手动部署或本地运行时没有这个文件
const VERSION = (() => {
  try {
    return fs.readFileSync(path.join(__dirname, "REVISION"), "utf8").trim() || null;
  } catch {
    return null;
  }
})();
app.get("/api/health", (req, res) => {
  const backup = lastBackupInfo();
  try {
    db.prepare("SELECT 1").get();
  } catch (e) {
    console.error("health: database check failed:", e.message);
    return res.status(503).json({ ok: false, db: false, ts: Date.now(), backup });
  }
  res.json({ ok: true, db: true, ts: Date.now(), version: VERSION, backup, errors: errorSummary() });
});
function errorSummary() {
  try {
    return errorLog.summary();
  } catch (e) {
    console.error("health: error log summary failed:", e.message);
    return null;
  }
}

// 前端错误上报：不需要登录（登录前也可能出错），按 IP 限流；只存错误本身，不存 IP 和账号。
// navigator.sendBeacon 只能发 text/plain，所以这里两种格式都收。
const clientErrorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.CLIENT_ERROR_RATE_LIMIT_MAX || 60),
  handler: (req, res) => res.status(429).json({ ok: false, message: "too many reports" }),
});
app.post(
  "/api/client-errors",
  clientErrorLimiter,
  express.text({ type: "text/plain", limit: "64kb", inflate: false }),
  (req, res) => {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({ ok: false, message: "bad json" });
      }
    }
    const accepted = errorLog.recordBatch(body?.events);
    res.json({ ok: true, accepted });
  },
);

// 错误记录查看页（页面本身不含数据，打开后输入口令再拉取）
app.get("/api/admin/errors", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  res.sendFile(path.join(__dirname, "admin-errors.html"));
});
app.get("/api/admin/errors.json", (req, res) => {
  if (!adminAuthorized(req))
    return res.status(401).json({ ok: false, message: "unauthorized" });
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    summary: errorLog.summary(),
    errors: errorLog.list({ includeResolved: req.query.all === "1", limit: req.query.limit }),
  });
});
app.post("/api/admin/errors/resolve", (req, res) => {
  if (!adminAuthorized(req))
    return res.status(401).json({ ok: false, message: "unauthorized" });
  const fp = String(req.body?.fingerprint || "");
  if (!fp) return res.status(400).json({ ok: false, message: "fingerprint required" });
  res.json({ ok: true, changed: errorLog.resolve(fp) });
});

app.post("/api/register", authLimiter, async (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!USERNAME_RE.test(username))
    return res.status(400).json({
      ok: false,
      message: "用户名需为 2-20 位字母、数字、下划线或中文",
    });
  if ([...password].length < MIN_PASSWORD_LENGTH)
    return res.status(400).json({
      ok: false,
      message: `密码至少 ${MIN_PASSWORD_LENGTH} 个字符（一个 emoji 或汉字算 1 个）`,
    });
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES)
    return res.status(400).json({
      ok: false,
      message: "密码太长：最多 72 字节（约 72 个英文字符或 24 个汉字）",
    });
  const exists = db
    .prepare("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (exists)
    return res
      .status(409)
      .json({ ok: false, message: "用户名已存在，换一个吧" });
  const hash = await bcrypt.hash(password, 10);
  let result;
  try {
    result = db
      .prepare(
        "INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)",
      )
      .run(username, hash, Date.now());
  } catch (error) {
    // 上面的存在检查和插入之间隔着异步哈希：同名并发注册时，后插入的一个会撞唯一约束
    if (isUniqueViolation(error))
      return res
        .status(409)
        .json({ ok: false, message: "用户名已存在，换一个吧" });
    throw error;
  }
  const token = jwt.sign(
    { uid: Number(result.lastInsertRowid), username },
    JWT_SECRET,
    { expiresIn: "30d" },
  );
  res.json({ ok: true, token, username });
});

app.post("/api/login", authLimiter, async (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const user = db
    .prepare("SELECT * FROM users WHERE username = ?")
    .get(username);
  if (!user) {
    await bcrypt.compare(password, dummyHash());
    return res.status(401).json({ ok: false, message: "用户名或密码不正确" });
  }
  const match = await bcrypt.compare(password, user.password_hash);
  if (!match)
    return res.status(401).json({ ok: false, message: "用户名或密码不正确" });
  const token = jwt.sign({ uid: user.id, username }, JWT_SECRET, {
    expiresIn: "30d",
  });
  res.json({ ok: true, token, username });
});

function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ ok: false, message: "未登录" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res
      .status(401)
      .json({ ok: false, message: "登录已过期，请重新登录" });
  }
}

// 拉取：返回按账号校验后的条目快照
function legacySyncView(data, user) {
  const out = expandDeletionData(data, user);
  const prefix = `myielts_u_${user}_vocabulary_spell_v2__entry_`;
  for (const [key, raw] of Object.entries(out))
    if (key.startsWith(prefix)) {
      try {
        const e = decode(raw);
        if (!e.deleted && Array.isArray(e.value?.alternatives))
          out[key] = JSON.stringify({ ...e, value: e.value.text });
      } catch {}
    }
  return out;
}
const studyCapabilities = { studyExtensions: true, studyProgressEntries: true };
function syncView(req, data, updatedAt) {
  if (data && req.headers["x-ielts-deletes"] !== "1")
    data = legacySyncView(data, req.user.username);
  if (req.headers["x-ielts-compact"] !== "1")
    return {
      data: data && expandStatsData(data, req.user.username),
      protocolVersion,
      ...studyCapabilities,
      updatedAt,
    };
  const keys = Object.keys(data || {}).sort();
  let after = "";
  // 分页 cursor 的 day 只用 CST 日号作单一时钟基准：此前混用服务端本地
  // 时区日期串与 CST 日号，两者在不同时刻翻日，分页拉取跨过任一翻日点
  // 即 409。注意：部署前已发出的旧 cursor 会因 day 不一致 409 一次，客
  // 户端按设计重拉（最多 3 次），无数据影响。
  const day = String(Math.floor((Date.now() + 8 * 3600000) / 86400000));
  if (req.query.cursor) {
    let cursor;
    try {
      cursor = JSON.parse(
        Buffer.from(String(req.query.cursor), "base64url").toString(),
      );
    } catch {
      return { error: 400 };
    }
    if (
      !Array.isArray(cursor) ||
      cursor.length !== 3 ||
      typeof cursor[1] !== "string"
    )
      return { error: 400 };
    if (cursor[0] !== updatedAt || cursor[2] !== day) return { error: 409 };
    after = cursor[1];
  }
  const page = {},
    eligible = keys.filter((k) => k > after);
  let bytes = 0,
    last = "";
  for (const key of eligible) {
    const size = Buffer.byteLength(JSON.stringify([key, data[key]])) + 2;
    if (last && bytes + size > 256 * 1024) break;
    page[key] = data[key];
    bytes += size;
    last = key;
  }
  const more = last && eligible[eligible.length - 1] !== last;
  return {
    data: data === null ? null : page,
    protocolVersion,
    ...studyCapabilities,
    compactStats: true,
    compactDeletes: req.headers["x-ielts-deletes"] === "1",
    updatedAt,
    nextCursor: more
      ? Buffer.from(JSON.stringify([updatedAt, last, day])).toString(
          "base64url",
        )
      : null,
  };
}
app.get("/api/sync", auth, syncLimiter, (req, res) => {
  if (req.query.capabilities === "1")
    return res.json({
      ok: true,
      protocolVersion,
      ...studyCapabilities,
      compactStats: true,
      compactDeletes: true,
      data: null,
      updatedAt: 0,
    });
  const row = db
    .prepare("SELECT data,updated_at FROM sync_data WHERE user_id=?")
    .get(req.user.uid);
  let data = null;
  if (row) {
    data = cachedSyncGet(req.user.uid, row.updated_at);
    if (!data) {
      try {
        data = mergeData(JSON.parse(row.data), {}, req.user.username, true);
      } catch {
        data = null;
      }
      if (data) storeSyncGet(req.user.uid, row.updated_at, data);
    }
  }
  const result = syncView(req, data, row?.updated_at || 0);
  if (result.error)
    return res.status(result.error).json({
      ok: false,
      message:
        result.error === 409 ? "云端快照已变化，请重新拉取" : "无效分页参数",
    });
  res.json({ ok: true, ...result });
});

// 推送：协议 2 按独立条目版本合并，处理函数见下方 PUT /api/sync
// 定时任务专用：获取某用户某天学过的单词 ID（只读，需 X-Cron-Token）
// studiedAt 用 dueAt - interval 反推；date 为北京时间 YYYY-MM-DD
// 定时任务专用：列出所有用户名（只读，需 X-Cron-Token），用于按账号生成每日阅读
app.get("/api/cron/users", (req, res) => {
  if (!cronAuthorized(req))
    return res.status(401).json({ ok: false, message: "unauthorized" });
  const rows = db.prepare("SELECT username FROM users ORDER BY username").all();
  res.json({
    ok: true,
    count: rows.length,
    users: rows.map((r) => r.username),
  });
});
// 定时任务专用：存入某用户某天的词汇阅读（只读，需 X-Cron-Token）
app.post("/api/cron/daily-reading", (req, res) => {
  if (!cronAuthorized(req))
    return res.status(401).json({ ok: false, message: "unauthorized" });
  const { username, date, reading } = req.body || {};
  if (
    !username ||
    !date ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !reading ||
    typeof reading !== "object"
  )
    return res
      .status(400)
      .json({ ok: false, message: "需要 username、date(YYYY-MM-DD)、reading" });
  const user = db
    .prepare("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (!user) return res.status(404).json({ ok: false, message: "用户不存在" });
  db.prepare(
    `INSERT INTO daily_readings (date, user_id, data, created_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(date, user_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`,
  ).run(date, user.id, JSON.stringify(reading), Date.now());
  res.json({ ok: true });
});
// 用户取自己的词汇阅读（需登录 JWT，只能拿自己的）
app.get("/api/daily-reading", auth, (req, res) => {
  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return res
      .status(400)
      .json({ ok: false, message: "需要 date(YYYY-MM-DD)" });
  const row = db
    .prepare("SELECT data FROM daily_readings WHERE date = ? AND user_id = ?")
    .get(date, req.user.uid);
  if (!row) return res.json({ ok: true, date, reading: null });
  let reading;
  try {
    reading = JSON.parse(row.data);
  } catch {
    return res.json({ ok: true, date, reading: null });
  }
  res.json({ ok: true, date, reading });
});
app.get("/api/cron/studied-words", (req, res) => {
  if (!cronAuthorized(req))
    return res.status(401).json({ ok: false, message: "unauthorized" });
  const { username, date } = req.query;
  if (!username || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return res
      .status(400)
      .json({ ok: false, message: "需要 username 和 date(YYYY-MM-DD)" });
  const user = db
    .prepare("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (!user) return res.status(404).json({ ok: false, message: "用户不存在" });
  const row = db
    .prepare("SELECT data FROM sync_data WHERE user_id = ?")
    .get(user.id);
  if (!row) return res.json({ ok: true, date, count: 0, words: [] });
  let blob;
  try {
    blob = JSON.parse(row.data);
  } catch {
    return res.json({ ok: true, date, count: 0, words: [] });
  }
  let sched = {};
  try {
    sched =
      decode(blob[`myielts_u_${username}_sr_vocabulary_v1`] || "{}").value ||
      {};
  } catch {
    console.warn("studied-words: invalid legacy schedule", req.requestId);
  }
  const prefix = `myielts_u_${username}_sr_vocabulary_v1__entry_`;
  for (const [key, raw] of Object.entries(blob)) {
    if (!key.startsWith(prefix)) continue;
    let e;
    try {
      e = decode(raw);
    } catch {
      console.warn("studied-words: invalid entry", req.requestId);
      continue;
    }
    const id = key
      .slice(prefix.length)
      .match(/.{4}/g)
      ?.map((x) => String.fromCharCode(parseInt(x, 16)))
      .join("");
    if (id) {
      if (e.deleted) delete sched[id];
      else sched[id] = e.value;
    }
  }
  const dayStart = new Date(date + "T00:00:00+08:00").getTime();
  const dayEnd = dayStart + 86400000;
  const words = [];
  for (const [id, s] of Object.entries(sched)) {
    if (!s || typeof s.dueAt !== "number" || typeof s.interval !== "number")
      continue;
    const studiedAt = s.dueAt - s.interval * 86400000;
    if (studiedAt >= dayStart && studiedAt < dayEnd) words.push(id);
  }
  res.json({ ok: true, date, count: words.length, words });
});

app.put("/api/sync", auth, syncLimiter, (req, res) => {
  if (req.body?.protocolVersion !== protocolVersion)
    return res
      .status(426)
      .json({ ok: false, message: "请更新客户端后再同步，服务器已保留原记录" });
  let data;
  let rejected = [];
  try {
    // BEGIN IMMEDIATE protects read/merge/write even if several server workers share this DB.
    db.exec("BEGIN IMMEDIATE");
    const row = db
      .prepare("SELECT data,updated_at FROM sync_data WHERE user_id=?")
      .get(req.user.uid);
    // 旧 blob 损坏时按空处理，让本次推送覆盖自愈（否则 GET 回 null 后
    // 推送仍因旧 blob 解析失败而 400，自愈链路断掉）。损坏的旧 blob
    // 仍按原逻辑进 sync_backups（INSERT OR IGNORE），不丢恢复线索。
    let old = {};
    if (row) {
      try {
        old = JSON.parse(row.data);
      } catch {
        old = {};
      }
    }
    const merged = mergeDataWithReport(
      old,
      req.body?.data,
      req.user.username,
      true,
    );
    data = merged.data;
    rejected = merged.rejected;
    const changed = !row || JSON.stringify(data) !== row.data;
    if (row && changed)
      db.prepare(
        "INSERT OR IGNORE INTO sync_backups(user_id,data,created_at) VALUES(?,?,?)",
      ).run(req.user.uid, row.data, Date.now());
    const now = Math.max(Date.now(), (row?.updated_at || 0) + 1);
    // A payload whose entries were all rejected must not create a phantom
    // row: GET still reports data: null for an account that never synced.
    if (changed && (row || Object.keys(data).length > 0))
      db.prepare(
        "INSERT INTO sync_data(user_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at",
      ).run(req.user.uid, JSON.stringify(data), now);
    db.exec("COMMIT");
    if (changed) syncGetCache.delete(req.user.uid);
    const compact = req.headers["x-ielts-compact"] === "1";
    // Compact clients merge changed entries plus the small archive/retention metadata.
    // Legacy clients receive expanded writers so their lifetime totals remain intact.
    const supportsDeletes = req.headers["x-ielts-deletes"] === "1";
    const view = supportsDeletes
      ? data
      : legacySyncView(data, req.user.username);
    const reply = compact
      ? Object.fromEntries(
          Object.entries(view).filter(
            ([key]) =>
              key in req.body.data ||
              ((key.includes("_stats_archive_v3__entry_") ||
                key.includes("_deletion_archive_v3__entry_")) &&
                view[key] !== old[key]) ||
              /_(?:collection_retention_v3|archive_retention_writing_v3)$/.test(key),
          ),
        )
      : expandStatsData(view, req.user.username);
    res.json({
      ok: true,
      protocolVersion,
      ...studyCapabilities,
      compactStats: compact,
      compactDeletes: supportsDeletes,
      data: reply,
      rejected,
      updatedAt: changed ? now : row?.updated_at || 0,
    });
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    res
      .status(400)
      .json({ ok: false, message: error.message || "同步数据格式错误" });
  }
});

// AI 中转：浏览器直连第三方 API 会被 CORS 拦截，走服务端转发
// 所有登录账号可用，每人用自己的 API Key
app.post("/api/ai/chat", auth, aiLimiter, async (req, res) => {
  // 所有登录账号可用，每人用自己的 API Key
  const { baseUrl, apiKey, model, messages, temperature, reasoningEffort } = req.body || {};
  if (!baseUrl || !apiKey || !model || !Array.isArray(messages))
    return res
      .status(400)
      .json({ ok: false, message: "缺少 baseUrl/apiKey/model/messages" });
  // 只允许 https 地址，且 host 必须在白名单内，否则 VPS 会被当作开放代理
  let url;
  try {
    url = new URL(baseUrl.replace(/\/+$/, "") + "/chat/completions");
    if (url.protocol !== "https:") throw new Error("only https");
  } catch {
    return res.status(400).json({ ok: false, message: "API 地址不合法" });
  }
  if (!AI_ALLOWED_HOSTS.includes(normalizeAiHost(url.hostname)))
    return res
      .status(400)
      .json({ ok: false, message: "API 地址不在允许列表中" });
  const host = normalizeAiHost(url.hostname);
  const deepseek = host === "api.deepseek.com";
  const openAIReasoning =
    host === "api.openai.com" &&
    /^(?:o\d|gpt-[56](?:[.-]|$))/.test(model) &&
    !String(model).includes("-chat-");
  // SSRF 纵深：白名单 host 若被 DNS 劫持/重绑定到内网地址，fetch 前拦截。
  // 仅当解析结果明确落在私有/保留段时拒绝；DNS 解析失败不拦截，
  // 交给上游 fetch 自然报错（避免解析抖动误杀正常请求）。
  let resolved = null;
  try {
    resolved = await dns.promises.lookup(normalizeAiHost(url.hostname), {
      all: true,
    });
  } catch {
    resolved = null;
  }
  if (
    resolved &&
    resolved.some((entry) => isPrivateOrReservedIp(entry.address))
  ) {
    return res
      .status(400)
      .json({ ok: false, message: "API 地址解析到内网地址，已拒绝" });
  }
  try {
    const payload = { model, messages };
    if (deepseek) {
      // Older clients sent medium for the default DeepSeek tier.
      payload.reasoning_effort =
        reasoningEffort === "low" || reasoningEffort === "max"
          ? reasoningEffort
          : "high";
    } else if (openAIReasoning) {
      // GPT-5 with reasoning enabled also rejects sampling controls.
      if (["low", "medium", "high"].includes(reasoningEffort))
        payload.reasoning_effort = reasoningEffort;
    } else {
      payload.temperature = temperature ?? 0.3;
    }
    const r = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok)
      return res
        .status(r.status)
        .json({ ok: false, message: "AI 接口返回 " + r.status, data });
    res.json({ ok: true, data });
  } catch (e) {
    res.status(502).json({ ok: false, message: "AI 接口请求失败" });
  }
});

// AI 服务商自动识别：用户只给 Key，后端按顺序试三个服务商的 chat/completions，
// 哪个返回 200 就说明 Key 属于它。只发最小的 ping 请求（max_tokens: 1），不耗什么 token。
// URL 是写死的三个官方地址，不接受用户传地址，无 SSRF 风险。
// 只验证用户指定的那一家：以前按顺序把同一个 Key 发给三家去试，会把一家的 Key 泄露给另外两家。
// 前端现在按 Key 格式在本机识别，认不出就让用户手动选服务商。
const AI_DETECT_CANDIDATES = [
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "deepseek", label: "DeepSeek 官方", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" },
  { id: "hive", label: "Hive", baseUrl: "https://api-cdn.thehive.ai/api/v3", model: "deepseek-ai/deepseek-v4.1-flash-1017" },
];
app.post("/api/ai/detect", auth, aiLimiter, async (req, res) => {
  const { apiKey, provider } = req.body || {};
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim())
    return res.status(400).json({ ok: false, message: "请先填写 API Key" });
  const chosen = AI_DETECT_CANDIDATES.filter((cand) => cand.id === provider);
  if (!chosen.length)
    return res.status(400).json({
      ok: false,
      message: "请先选择服务商：Key 只会发给你选的那一家验证",
    });
  const key = apiKey.trim();
  for (const cand of chosen) {
    try {
      const url = new URL(cand.baseUrl.replace(/\/+$/, "") + "/chat/completions");
      const r = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
        },
        body: JSON.stringify({
          model: cand.model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok)
        return res.json({ ok: true, provider: cand.id, label: cand.label, baseUrl: cand.baseUrl });
    } catch {
      // 超时/网络错误，继续试下一个
    }
  }
  return res
    .status(401)
    .json({ ok: false, message: `这个 Key 在 ${chosen[0].label} 没通过，请检查 Key 和服务商是否正确` });
});

// Express also routes synchronous cron/SQLite failures here; clients always receive JSON.
// body-parser 自带 status（畸形 JSON 400、超限 413）属于客户端问题，原样保留；
// 只有真正的服务端异常才统一成 500，否则客户端问题会被误报成服务端故障。
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status =
    Number.isInteger(error.status) && error.status >= 400 && error.status < 500
      ? error.status
      : 500;
  console.error("Request failed:", req.requestId, error.stack || error.message);
  if (status === 500) errorLog.recordServerError(error, `${req.method} ${req.path}`);
  res.status(status).json({
    ok: false,
    message:
      status === 500
        ? "服务端读取数据失败，请稍后重试"
        : error.message || "请求数据格式错误",
  });
});

if (require.main === module) {
  app.listen(PORT, "127.0.0.1", () =>
    console.log(`my-ielts sync server listening on 127.0.0.1:${PORT}`),
  );
}
module.exports = { app, db, errorLog, normalizeAiHost, isPrivateOrReservedIp };
