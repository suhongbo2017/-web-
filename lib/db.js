'use strict';

const fs = require('fs');
const path = require('path');
const sql = require('mssql');
const errorLog = require('./error-log');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = process.env.ACCESS_CONFIG || path.join(ROOT, 'config.json');

function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (err) {
    throw new Error(`无法读取配置文件 ${CONFIG_PATH}，请复制 config.example.json 为 config.json 并填写数据库连接`);
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (err) {
    throw new Error(`配置文件 ${CONFIG_PATH} 不是合法 JSON`);
  }
  if (!cfg.database || !cfg.database.database) {
    throw new Error('config.json 缺少 database 配置');
  }
  return cfg;
}

const config = loadConfig();
const db = config.database;
// 将数据库密码登记为日志脱敏密钥：任何错误消息/上下文中出现该值都会被替换。
errorLog.addSecret(db.password);

const poolConfig = {
  server: db.server || '127.0.0.1',
  port: Number(db.port) || 1433,
  user: db.user,
  password: db.password,
  database: db.database,
  options: {
    encrypt: false,
    trustServerCertificate: true,
    tdsVersion: db.tdsVersion || '7_1',
    enableArithAbort: true,
    useUTC: true
  },
  pool: { max: 8, min: 0, idleTimeoutMillis: 30000 },
  connectionTimeout: 10000,
  requestTimeout: 60000
};

// 只读保护：仅接受单条 SELECT，拒绝任何写操作/批处理/注释拼接。
const FORBIDDEN_KEYWORD = /\b(insert|update|delete|drop|exec|execute|alter|create|truncate|merge|grant|revoke|deny|into|backup|restore|shutdown|kill|bulk|dbcc|waitfor|openrowset|opendatasource|openquery|writetext|updatetext|readtext)\b/i;
const FORBIDDEN_PREFIX = /\b(?:sp_|xp_)\w*/i;

function assertReadOnly(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('只读保护：空 SQL');
  }
  const cleaned = text.trim();
  if (!/^select\b/i.test(cleaned)) {
    throw new Error('只读保护：仅允许 SELECT 语句');
  }
  if (cleaned.includes(';')) {
    throw new Error('只读保护：不允许多条语句');
  }
  if (cleaned.includes('--') || cleaned.includes('/*') || cleaned.includes('*/')) {
    throw new Error('只读保护：不允许 SQL 注释');
  }
  const hit = FORBIDDEN_KEYWORD.exec(cleaned) || FORBIDDEN_PREFIX.exec(cleaned);
  if (hit) {
    throw new Error(`只读保护：语句包含禁用关键字 "${hit[0]}"`);
  }
}

let poolPromise = null;

function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(poolConfig)
      .connect()
      .catch((err) => {
        poolPromise = null;
        throw err;
      });
  }
  return poolPromise;
}

/**
 * 执行只读查询。
 * @param {string} text SELECT 语句
 * @param {Array<{name:string,type:any,value:any}>} params 参数化输入
 * @returns {Promise<Array<object>>}
 */
async function query(text, params = []) {
  const startedAt = Date.now();
  try {
    assertReadOnly(text);
    const pool = await getPool();
    const request = pool.request();
    for (const p of params) {
      if (!p || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.name)) {
        throw new Error('只读保护：非法 SQL 参数名');
      }
      request.input(p.name, p.type, p.value);
    }
    const result = await request.query(text);
    return result.recordset || [];
  } catch (err) {
    try {
      errorLog.log({
        level: 'error',
        source: 'db',
        message: `数据库查询失败：${(err && err.message) || '未知错误'}`,
        stack: err && err.stack,
        context: {
          operation: 'query',
          status: 500,
          elapsedMs: Date.now() - startedAt,
          code: (err && (err.code || err.number)) || null,
          sqlPreview: typeof text === 'string' ? text.slice(0, 200) : ''
        }
      });
    } catch (logErr) { /* 日志失败不影响原始错误 */ }
    throw err;
  }
}

/**
 * 在单个事务中执行写操作（仅供白名单写模块使用）。
 * @param {(transaction: import('mssql').Transaction) => Promise<any>} fn
 */
async function withTransaction(fn) {
  const startedAt = Date.now();
  let transaction = null;
  try {
    const pool = await getPool();
    transaction = new sql.Transaction(pool);
    await transaction.begin();
    const result = await fn(transaction);
    await transaction.commit();
    return result;
  } catch (err) {
    if (transaction) {
      try {
        await transaction.rollback();
      } catch (rollbackErr) {
        // 回滚失败保留原始错误
      }
    }
    // 4xx 业务校验错误（如重复工号/卡号）不是数据库故障，不按 db error 记录。
    const status = err && err.status;
    if (!(status >= 400 && status < 500)) {
      try {
        errorLog.log({
          level: 'error',
          source: 'db',
          message: `数据库事务失败：${(err && err.message) || '未知错误'}`,
          stack: err && err.stack,
          context: {
            operation: 'transaction',
            status: 500,
            elapsedMs: Date.now() - startedAt,
            code: (err && (err.code || err.number)) || null
          }
        });
      } catch (logErr) { /* 日志失败不影响原始错误 */ }
    }
    throw err;
  }
}

async function closePool() {
  if (!poolPromise) return;
  const pending = poolPromise;
  poolPromise = null;
  try {
    const pool = await pending;
    await pool.close();
  } catch (err) {
    // 关闭失败无需中断退出流程
  }
}

const dbInfo = {
  server: poolConfig.server,
  port: poolConfig.port,
  database: poolConfig.database
};

module.exports = { sql, query, withTransaction, assertReadOnly, closePool, config, dbInfo };
