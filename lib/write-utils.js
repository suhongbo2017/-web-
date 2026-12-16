'use strict';

// 白名单写模块共用工具：参数解析、日期格式化、TLog 写入。
const { sql } = require('./db');

const OPERATOR = 'admin';

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  return err;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtDate(d) {
  if (!d) return '';
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function fmtDateTime(d) {
  if (!d) return '';
  return `${fmtDate(d)} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function readString(body, key, label, { maxLen = 50, required = false } = {}) {
  const raw = body[key];
  if (raw === undefined || raw === null) {
    if (required) throw fail(400, `${label}不能为空`);
    return '';
  }
  if (typeof raw !== 'string') throw fail(400, `${label}必须是字符串`);
  const value = raw.trim();
  if (required && value === '') throw fail(400, `${label}不能为空`);
  if (value.length > maxLen) throw fail(400, `${label}过长（最多 ${maxLen} 字符）`);
  return value;
}

// 未提供字段返回 undefined（保持原值）；null/空串表示清空为 ''。
function readClearableString(body, key, label, { maxLen = 50 } = {}) {
  if (!Object.prototype.hasOwnProperty.call(body, key) || body[key] === undefined) return undefined;
  const raw = body[key];
  if (raw === null) return '';
  if (typeof raw !== 'string') throw fail(400, `${label}必须是字符串`);
  const value = raw.trim();
  if (value.length > maxLen) throw fail(400, `${label}过长（最多 ${maxLen} 字符）`);
  return value;
}

function readOptionalInt(body, key, label, { min = 0, max = 2147483647 } = {}) {
  const raw = body[key];
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < min || raw > max) {
      throw fail(400, `${label}超出范围（${min}-${max}）`);
    }
    return raw;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw fail(400, `${label}必须是非负整数`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw fail(400, `${label}超出范围（${min}-${max}）`);
  }
  return n;
}

// 未提供字段返回 undefined；null/空串视为 0（未分配）；其余按非负整数解析。
function readIdField(body, key, label) {
  if (!Object.prototype.hasOwnProperty.call(body, key) || body[key] === undefined) return undefined;
  const raw = body[key];
  if (raw === null || raw === '') return 0;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0 || raw > 2147483647) {
      throw fail(400, `${label}超出范围（0-2147483647）`);
    }
    return raw;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw fail(400, `${label}必须是非负整数`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 0 || n > 2147483647) {
    throw fail(400, `${label}超出范围（0-2147483647）`);
  }
  return n;
}

function readBoolField(body, key, label) {
  const raw = body[key];
  if (raw === true || raw === 1) return true;
  if (raw === false || raw === 0) return false;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
  }
  throw fail(400, `${label}必须是布尔值（true/false）`);
}

function parseInputDate(value, label) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  if (!m) throw fail(400, `${label}格式无效，应为 YYYY-MM-DD`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d, 0, 0, 0));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw fail(400, `${label}无效`);
  }
  return dt;
}

function todayUtcMidnight() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0));
}

// 有效期至默认 = 登记日期 + 5 年，同月同日 23:59:59；2/29 落到非闰年时取 2/28。
function defaultEndDate(regDate) {
  const year = regDate.getUTCFullYear() + 5;
  const month = regDate.getUTCMonth();
  const day = regDate.getUTCDate();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay), 23, 59, 59));
}

function atEndOfDay(dt) {
  return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate(), 23, 59, 59));
}

function truncateLogMsg(msg) {
  // TLog.msg 为 nvarchar(200)，旧软件同样截断到 200 字符以内
  return msg.length > 200 ? msg.slice(0, 200) : msg;
}

function boolText(v) {
  return v ? 'True' : 'False';
}

async function insertLog(transaction, eventName, msg) {
  const request = transaction.request();
  request.input('userCode', sql.NVarChar(50), OPERATOR);
  request.input('eventName', sql.NVarChar(100), eventName);
  request.input('msg', sql.NVarChar(200), truncateLogMsg(msg));
  await request.query(`
    INSERT INTO TLog (LogDateTime, UserCode, Event, msg, Result, Computer)
    VALUES (GETDATE(), @userCode, @eventName, @msg, 1, N'')`);
}

module.exports = {
  OPERATOR,
  fail,
  pad2,
  fmtDate,
  fmtDateTime,
  readString,
  readClearableString,
  readOptionalInt,
  readIdField,
  readBoolField,
  parseInputDate,
  todayUtcMidnight,
  defaultEndDate,
  atEndOfDay,
  truncateLogMsg,
  boolText,
  insertLog
};
