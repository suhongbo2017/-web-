'use strict';

// 错误日志模块：内存环形缓冲（快速查询）+ 按天 JSONL 追加写 files。
// 只使用内置 fs；任何写入/序列化失败都不允许影响调用方请求。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DIR = process.env.ACCESS_ERROR_LOG_DIR || path.join(ROOT, 'logs');
const LEVELS = Object.freeze(['error', 'warn']);
const SOURCES = Object.freeze(['server', 'http', 'db', 'control-download', 'client', 'uncaught']);
const MANAGED_FILE_RE = /^error-(\d{4})-(\d{2})-(\d{2})\.log$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULTS = Object.freeze({
  memorySize: 500,
  retentionDays: 10,
  maxFileBytes: 5 * 1024 * 1024,
  maxMessageBytes: 2048,
  maxStackBytes: 4096,
  maxContextBytes: 8192,
  maxEntryBytes: 16384
});

const SENSITIVE_KEYS = new Set([
  'password', 'passwd', 'pwd', 'pass', 'aespassword', 'userpassword', 'pin',
  'authorization', 'cookie', 'cookies', 'setcookie',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'secret', 'clientsecret',
  'connectionstring', 'apikey', 'xapikey', 'bearer'
]);

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dayKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function truncateBytes(value, maxBytes) {
  const s = value === null || value === undefined ? '' : String(value);
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const suffix = maxBytes >= 3 ? '...' : '';
  const budget = maxBytes - suffix.length;
  let out = '';
  let used = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return out + suffix;
}

function safeJson(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  } catch (err) {
    return '"[unserializable]"';
  }
}

function isSensitiveKey(key) {
  const k = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!k) return false;
  if (SENSITIVE_KEYS.has(k)) return true;
  if (/(password|passwd|token|secret|authorization|cookie)/.test(k)) return true;
  return /^(pin|pwd|pass|apikey|xapikey|connectionstring)$/.test(k);
}

function createErrorLog(rawOptions = {}) {
  const opts = {
    dir: rawOptions.dir || DEFAULT_DIR,
    memorySize: clampInt(rawOptions.memorySize, 10, 5000, DEFAULTS.memorySize),
    retentionDays: clampInt(rawOptions.retentionDays, 1, 365, DEFAULTS.retentionDays),
    maxFileBytes: clampInt(rawOptions.maxFileBytes, 1024, 1024 * 1024 * 1024, DEFAULTS.maxFileBytes),
    maxMessageBytes: clampInt(rawOptions.maxMessageBytes, 64, 64 * 1024, DEFAULTS.maxMessageBytes),
    maxStackBytes: clampInt(rawOptions.maxStackBytes, 64, 128 * 1024, DEFAULTS.maxStackBytes),
    maxContextBytes: clampInt(rawOptions.maxContextBytes, 128, 256 * 1024, DEFAULTS.maxContextBytes),
    maxEntryBytes: clampInt(rawOptions.maxEntryBytes, 512, 1024 * 1024, DEFAULTS.maxEntryBytes),
    now: typeof rawOptions.now === 'function' ? rawOptions.now : () => new Date()
  };
  const secrets = new Set();
  let entries = [];
  let seq = 0;
  let dirReady = false;
  let dirWarned = false;
  let writeWarned = false;
  let lastPruneDay = '';
  const warnedOverflowFiles = new Set();
  const warnedSkipFiles = new Set();

  function warnOnceConsole(kind, message) {
    if (kind === 'dir') {
      if (dirWarned) return;
      dirWarned = true;
    } else if (kind === 'write') {
      if (writeWarned) return;
      writeWarned = true;
    }
    try {
      console.warn(message);
    } catch (err) { /* 忽略控制台失败 */ }
  }

  function addSecret(value) {
    if (typeof value !== 'string') return;
    const raw = value;
    if (raw.length >= 3) secrets.add(raw);
    const trimmed = raw.trim();
    if (trimmed.length >= 3) secrets.add(trimmed);
  }

  function redactString(input) {
    let s = input === null || input === undefined ? '' : String(input);
    for (const secret of secrets) {
      if (secret && s.includes(secret)) s = s.split(secret).join('[REDACTED]');
    }
    // Authorization / Cookie 头（含 JSON 字符串形式）
    s = s.replace(/(["']?authorization["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[^\s,;}]+|[^\s,;}]+)/gi, '$1[REDACTED]');
    s = s.replace(/(["']?cookie["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n}]+)/gi, '$1[REDACTED]');
    s = s.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
    // key=value / "key": "value" / 连接串 Password=...
    s = s.replace(
      /(["']?(?:aespassword|userpassword|connectionstring|password|passwd|pwd|pass|token|secret|pin)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1[REDACTED]'
    );
    // URL 中 user:pass@
    s = s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3');
    return s;
  }

  function sanitizeContext(value, depth, seen) {
    if (value === null || value === undefined) return null;
    const type = typeof value;
    if (type === 'string') return truncateBytes(redactString(value), 2048);
    if (type === 'number') return Number.isFinite(value) ? value : String(value);
    if (type === 'boolean') return value;
    if (type === 'bigint') return value.toString();
    if (type === 'function' || type === 'symbol') return `[${type}]`;
    if (type !== 'object') return String(value);
    if (seen.has(value)) return '[Circular]';
    if (depth > 8) return '[MaxDepth]';
    if (value instanceof Error) {
      return {
        name: value.name || 'Error',
        message: truncateBytes(redactString(value.message || ''), 1024),
        stack: truncateBytes(redactString(value.stack || ''), 1024)
      };
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out = [];
        const maxItems = 100;
        for (let i = 0; i < value.length && i < maxItems; i += 1) {
          out.push(sanitizeContext(value[i], depth + 1, seen));
        }
        if (value.length > maxItems) out.push(`[${value.length - maxItems} more items]`);
        return out;
      }
      const out = {};
      let count = 0;
      for (const key of Object.keys(value)) {
        if (count >= 100) {
          out.__truncated__ = true;
          break;
        }
        count += 1;
        if (isSensitiveKey(key)) {
          out[key] = '[REDACTED]';
          continue;
        }
        let v;
        try {
          v = value[key];
        } catch (err) {
          v = '[Unreadable]';
        }
        out[key] = sanitizeContext(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  function normalizeContext(raw) {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== 'object') return { value: sanitizeContext(raw, 0, new WeakSet()) };
    if (Array.isArray(raw)) return { items: sanitizeContext(raw, 0, new WeakSet()) };
    let ctx;
    try {
      ctx = sanitizeContext(raw, 0, new WeakSet());
    } catch (err) {
      ctx = { _unserializable: true };
    }
    if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) ctx = { value: ctx };
    let json = safeJson(ctx);
    if (Buffer.byteLength(json, 'utf8') > opts.maxContextBytes) {
      ctx = {
        truncated: true,
        preview: truncateBytes(json, Math.max(64, opts.maxContextBytes - 64))
      };
      json = safeJson(ctx);
    }
    return ctx;
  }

  function buildEntry(input, now) {
    const o = input && typeof input === 'object' ? input : {};
    let level = String(o.level || 'error').toLowerCase();
    if (!LEVELS.includes(level)) level = 'error';
    let source = String(o.source || 'server').toLowerCase();
    if (!SOURCES.includes(source)) source = 'server';
    let message = redactString(o.message !== undefined && o.message !== null ? o.message : '未知错误');
    if (!message.trim()) message = '未知错误';
    message = truncateBytes(message, opts.maxMessageBytes);
    const stack = o.stack ? truncateBytes(redactString(o.stack), opts.maxStackBytes) : '';
    let requestId = null;
    if (o.requestId !== undefined && o.requestId !== null && String(o.requestId).trim() !== '') {
      requestId = truncateBytes(redactString(String(o.requestId).trim()), 100);
    }
    const entry = {
      id: ++seq,
      time: now.toISOString(),
      level,
      source,
      message,
      stack,
      context: normalizeContext(o.context),
      requestId
    };
    let line = safeJson(entry);
    if (Buffer.byteLength(line, 'utf8') > opts.maxEntryBytes) {
      entry.stack = truncateBytes(entry.stack, Math.min(1024, opts.maxStackBytes));
      entry.context = {
        truncated: true,
        preview: truncateBytes(safeJson(entry.context), Math.max(64, Math.floor(opts.maxContextBytes / 2)))
      };
      entry.message = truncateBytes(entry.message, Math.min(1024, opts.maxMessageBytes));
      line = safeJson(entry);
    }
    if (Buffer.byteLength(line, 'utf8') > opts.maxEntryBytes) {
      entry.stack = truncateBytes(entry.stack, 512);
      entry.context = { truncated: true };
      entry.message = truncateBytes(entry.message, Math.min(512, opts.maxMessageBytes));
      line = safeJson(entry);
    }
    if (Buffer.byteLength(line, 'utf8') > opts.maxEntryBytes) {
      entry.stack = '';
      entry.message = truncateBytes(entry.message, Math.min(256, opts.maxMessageBytes));
    }
    return entry;
  }

  function ensureDir() {
    if (dirReady) return true;
    try {
      fs.mkdirSync(opts.dir, { recursive: true });
      dirReady = true;
      return true;
    } catch (err) {
      warnOnceConsole('dir', `[error-log] 无法创建日志目录 ${opts.dir}: ${(err && (err.code || err.message)) || 'unknown'}`);
      return false;
    }
  }

  function pruneOldFiles(now) {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    let names;
    try {
      names = fs.readdirSync(opts.dir);
    } catch (err) {
      return;
    }
    for (const name of names) {
      const m = MANAGED_FILE_RE.exec(name);
      if (!m) continue;
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const fileDay = new Date(y, mo - 1, d).getTime();
      if (!Number.isFinite(fileDay)) continue;
      if (today - fileDay >= opts.retentionDays * DAY_MS) {
        try {
          fs.unlinkSync(path.join(opts.dir, name));
        } catch (err) { /* 跳过单个文件 */ }
      }
    }
  }

  function maybePrune(now) {
    const key = dayKey(now);
    if (key === lastPruneDay) return;
    lastPruneDay = key;
    pruneOldFiles(now);
  }

  // 返回 { status: 'written' | 'skipped' | 'error' }，绝不抛出。
  function writeEntryFile(entry, now) {
    try {
      if (!ensureDir()) return { status: 'error', error: 'mkdir_failed' };
      maybePrune(now);
      const fileName = `error-${dayKey(now)}.log`;
      const filePath = path.join(opts.dir, fileName);
      const line = safeJson(entry) + '\n';
      let size = 0;
      try {
        size = fs.statSync(filePath).size;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (size + Buffer.byteLength(line, 'utf8') > opts.maxFileBytes) {
        if (!warnedSkipFiles.has(filePath)) {
          warnedSkipFiles.add(filePath);
          try {
            console.warn(`[error-log] 日志文件 ${filePath} 达到单文件上限 ${opts.maxFileBytes} 字节，后续条目仅保留内存`);
          } catch (err) { /* ignore */ }
        }
        return { status: 'skipped', filePath };
      }
      fs.appendFileSync(filePath, line, { encoding: 'utf8' });
      return { status: 'written', filePath };
    } catch (err) {
      warnOnceConsole('write', `[error-log] 写入日志文件失败（不影响请求）: ${(err && (err.code || err.message)) || 'unknown'}`);
      return { status: 'error', error: (err && (err.code || err.message)) || 'unknown' };
    }
  }

  function normalizeLoaded(raw, fallbackTime) {
    const e = raw && typeof raw === 'object' ? raw : {};
    return {
      id: Number.isSafeInteger(e.id) ? e.id : null,
      time: typeof e.time === 'string' && !Number.isNaN(Date.parse(e.time)) ? e.time : fallbackTime,
      level: LEVELS.includes(e.level) ? e.level : 'error',
      source: SOURCES.includes(e.source) ? e.source : 'server',
      message: typeof e.message === 'string' ? truncateBytes(e.message, opts.maxMessageBytes) : '',
      stack: typeof e.stack === 'string' ? truncateBytes(e.stack, opts.maxStackBytes) : '',
      context: e.context && typeof e.context === 'object' && !Array.isArray(e.context) ? e.context : {},
      requestId: e.requestId === undefined ? null : e.requestId
    };
  }

  function loadFromDisk() {
    entries = [];
    seq = 0;
    if (!fs.existsSync(opts.dir)) return;
    try {
      // 从最新文件向前读取，凑够环形缓冲条数即停，避免启动时解析全部历史文件。
      const names = fs.readdirSync(opts.dir)
        .filter((n) => MANAGED_FILE_RE.test(n))
        .sort()
        .reverse();
      const newestFirst = [];
      outer: for (const name of names) {
        let text;
        try {
          text = fs.readFileSync(path.join(opts.dir, name), 'utf8');
        } catch (err) {
          continue;
        }
        const fallbackTime = `${name.slice(6, 16)}T00:00:00.000Z`;
        const lines = text.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const line = lines[i];
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object') continue;
            newestFirst.push(normalizeLoaded(parsed, fallbackTime));
          } catch (err) { /* 跳过损坏行 */ }
          if (newestFirst.length >= opts.memorySize) break outer;
        }
      }
      newestFirst.reverse();
      for (const e of newestFirst) {
        if (e.id !== null && e.id > seq) seq = e.id;
      }
      for (const e of newestFirst) {
        if (e.id === null) e.id = ++seq;
      }
      entries = newestFirst;
    } catch (err) {
      warnOnceConsole('dir', `[error-log] 读取已有日志失败: ${(err && (err.code || err.message)) || 'unknown'}`);
    }
  }

  function init() {
    if (ensureDir()) {
      loadFromDisk();
      try {
        const now = opts.now();
        lastPruneDay = dayKey(now);
        pruneOldFiles(now);
      } catch (err) { /* 忽略 */ }
    }
  }

  function add(input) {
    try {
      const now = opts.now();
      const entry = buildEntry(input, now);
      entries.push(entry);
      if (entries.length > opts.memorySize) entries.splice(0, entries.length - opts.memorySize);
      const result = writeEntryFile(entry, now);
      if (result.status === 'skipped' && !warnedOverflowFiles.has(result.filePath || '')) {
        warnedOverflowFiles.add(result.filePath || '');
        const warnEntry = buildEntry({
          level: 'warn',
          source: 'server',
          message: `错误日志文件 ${path.basename(result.filePath || '')} 达到单文件上限 ${opts.maxFileBytes} 字节，后续条目仅保留内存`,
          context: { operation: 'file-size-limit', maxFileBytes: opts.maxFileBytes }
        }, now);
        entries.push(warnEntry);
        if (entries.length > opts.memorySize) entries.splice(0, entries.length - opts.memorySize);
      }
      return entry;
    } catch (err) {
      warnOnceConsole('write', `[error-log] 记录错误日志失败: ${(err && (err.code || err.message)) || 'unknown'}`);
      return null;
    }
  }

  function log(input) {
    return add(input);
  }

  function toMs(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) {
      const t = value.getTime();
      return Number.isNaN(t) ? null : t;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const t = Date.parse(String(value));
    return Number.isNaN(t) ? null : t;
  }

  function query(params = {}) {
    const page = Math.max(1, clampInt(params.page, 1, 1000000, 1));
    const pageSize = clampInt(params.pageSize, 1, 200, 50);
    const level = params.level ? String(params.level).toLowerCase() : '';
    const source = params.source ? String(params.source).toLowerCase() : '';
    const q = params.q ? String(params.q).toLowerCase() : '';
    const fromMs = toMs(params.from);
    const toMsBound = toMs(params.to);
    const matched = [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (level && e.level !== level) continue;
      if (source && e.source !== source) continue;
      if (fromMs !== null || toMsBound !== null) {
        const t = Date.parse(e.time);
        if (Number.isNaN(t)) continue;
        if (fromMs !== null && t < fromMs) continue;
        if (toMsBound !== null && t > toMsBound) continue;
      }
      if (q) {
        const hay = `${e.id} ${e.level} ${e.source} ${e.message} ${e.stack} ${safeJson(e.context)} ${e.requestId || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      matched.push(e);
    }
    matched.sort((a, b) => {
      const ta = Date.parse(a.time) || 0;
      const tb = Date.parse(b.time) || 0;
      if (tb !== ta) return tb - ta;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    });
    const start = (page - 1) * pageSize;
    return {
      total: matched.length,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(matched.length / pageSize)),
      rows: matched.slice(start, start + pageSize)
    };
  }

  function clear() {
    const clearedEntries = entries.length;
    entries = [];
    let deletedFiles = 0;
    let failedFiles = 0;
    try {
      if (ensureDir()) {
        const names = fs.readdirSync(opts.dir).filter((n) => MANAGED_FILE_RE.test(n));
        for (const name of names) {
          try {
            fs.unlinkSync(path.join(opts.dir, name));
            deletedFiles += 1;
          } catch (err) {
            failedFiles += 1;
          }
        }
      }
    } catch (err) {
      failedFiles += 1;
    }
    // 清空动作只写一条操作记录到当日文件，不进入内存，因此清空后查询为空。
    try {
      const now = opts.now();
      const record = buildEntry({
        level: 'warn',
        source: 'server',
        message: `错误日志已清空（内存 ${clearedEntries} 条，删除文件 ${deletedFiles} 个${failedFiles ? `，失败 ${failedFiles} 个` : ''}）`,
        context: { operation: 'clear', clearedEntries, deletedFiles, failedFiles }
      }, now);
      writeEntryFile(record, now);
    } catch (err) { /* ignore */ }
    return { ok: true, clearedEntries, deletedFiles, failedFiles };
  }

  function getStats() {
    let fileNames = [];
    try {
      fileNames = fs.readdirSync(opts.dir).filter((n) => MANAGED_FILE_RE.test(n)).sort();
    } catch (err) { /* ignore */ }
    return {
      dir: opts.dir,
      memoryEntries: entries.length,
      memorySize: opts.memorySize,
      retentionDays: opts.retentionDays,
      maxFileBytes: opts.maxFileBytes,
      files: fileNames
    };
  }

  init();

  return {
    opts,
    add,
    log,
    query,
    clear,
    getStats,
    addSecret,
    redactString,
    redact: (value) => sanitizeContext(value, 0, new WeakSet())
  };
}

const defaultLogger = createErrorLog();

// 仅用于未显式传 logger 的便捷函数（进程默认单例）。
function log(input) {
  return defaultLogger.log(input);
}

// 进程级异常记录：use uncaughtExceptionMonitor 不改变 Node 默认行为（退出码/输出保持不变）。
function installProcessHandlers(logger = defaultLogger) {
  if (installProcessHandlers._installed) return;
  installProcessHandlers._installed = true;
  let skipNextFatal = null;

  process.on('uncaughtExceptionMonitor', (err, origin) => {
    if (skipNextFatal === err) {
      skipNextFatal = null;
      return;
    }
    try {
      logger.log({
        level: 'error',
        source: 'uncaught',
        message: `未捕获异常：${(err && err.message) || String(err)}`,
        stack: err && err.stack,
        context: { type: origin || 'uncaughtException', code: err && err.code }
      });
    } catch (e) { /* ignore */ }
  });

  const onRejection = (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    try {
      logger.log({
        level: 'error',
        source: 'uncaught',
        message: `未处理的 Promise 拒绝：${err.message}`,
        stack: err.stack,
        context: { type: 'unhandledRejection' }
      });
    } catch (e) { /* ignore */ }
    // 记录后恢复 Node 默认致命行为：作为未捕获异常抛出（exit code 1）。
    process.removeListener('unhandledRejection', onRejection);
    skipNextFatal = err;
    process.nextTick(() => { throw err; });
  };

  process.on('unhandledRejection', onRejection);
}

module.exports = {
  LEVELS,
  SOURCES,
  DEFAULTS,
  createErrorLog,
  installProcessHandlers,
  // 默认单例方法（server 使用；测试可设置 ACCESS_ERROR_LOG_DIR 或直接用 createErrorLog）
  log,
  add: (input) => defaultLogger.add(input),
  query: (params) => defaultLogger.query(params),
  clear: () => defaultLogger.clear(),
  getStats: () => defaultLogger.getStats(),
  addSecret: (value) => defaultLogger.addSecret(value),
  redactString: (value) => defaultLogger.redactString(value),
  configure: (options) => {
    // 仅允许调整容量/保留策略，目录仍由 ACCESS_ERROR_LOG_DIR/默认工作目录决定。
    if (!options || typeof options !== 'object') return;
    for (const key of ['memorySize', 'retentionDays', 'maxFileBytes', 'maxMessageBytes', 'maxStackBytes', 'maxContextBytes', 'maxEntryBytes']) {
      if (options[key] !== undefined) {
        const min = key === 'memorySize' ? 10 : key === 'retentionDays' ? 1 : key === 'maxFileBytes' ? 1024
          : key === 'maxContextBytes' ? 128 : key === 'maxEntryBytes' ? 512 : 64;
        const max = key === 'memorySize' ? 5000 : key === 'retentionDays' ? 365 : key === 'maxFileBytes' ? 1024 * 1024 * 1024
          : key === 'maxContextBytes' ? 256 * 1024 : key === 'maxEntryBytes' ? 1024 * 1024 : 128 * 1024;
        defaultLogger.opts[key] = clampInt(options[key], min, max, DEFAULTS[key]);
      }
    }
  }
};
