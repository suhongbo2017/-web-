'use strict';

const fs = require('fs');
const path = require('path');
const sql = require('mssql');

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
}

/**
 * 在单个事务中执行写操作（仅供白名单写模块使用）。
 * @param {(transaction: import('mssql').Transaction) => Promise<any>} fn
 */
async function withTransaction(fn) {
  const pool = await getPool();
  const transaction = new sql.Transaction(pool);
  await transaction.begin();
  try {
    const result = await fn(transaction);
    await transaction.commit();
    return result;
  } catch (err) {
    try {
      await transaction.rollback();
    } catch (rollbackErr) {
      // 回滚失败保留原始错误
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
