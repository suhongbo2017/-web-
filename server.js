'use strict';

const path = require('path');
const express = require('express');
const { sql, query, closePool, config, dbInfo } = require('./lib/db');
const errorLog = require('./lib/error-log');
const {
  DEFAULT_DEPT_NAME,
  getNextEmployeeCode,
  createEmployee,
  deleteEmployeeById,
  updateEmployee,
  setEmployeeEnabled,
  setEmployeeBlacklist,
  updateEmployeeCard,
  unbindEmployeeCard
} = require('./lib/employee-write');
const {
  createDepartment,
  updateDepartment,
  deleteDepartment,
  createJob,
  updateJob,
  deleteJob
} = require('./lib/dict-write');
const { ControlError } = require('./lib/control-udp');
const {
  getDownloadStatus,
  downloadAllCards,
  downloadCard,
  downloadCards,
  updateController
} = require('./lib/control-download');

const ERROR_LOG_CONFIG = config.errorLog && typeof config.errorLog === 'object' ? config.errorLog : {};
if (Object.keys(ERROR_LOG_CONFIG).length) errorLog.configure(ERROR_LOG_CONFIG);

function parseBoolSetting(raw, fallback) {
  if (typeof raw === 'boolean') return raw;
  if (raw === 1 || raw === 0) return raw === 1;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === '1' || v === 'true') return true;
    if (v === '0' || v === 'false') return false;
  }
  return fallback;
}

function clampSetting(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// 保守策略：HTTP 4xx 默认不记录（避免业务校验刷屏）；仅显式开启 config.errorLog.log4xx 时按分钟限流记录。
const LOG_HTTP_4XX = process.env.ACCESS_ERROR_LOG_4XX !== undefined && process.env.ACCESS_ERROR_LOG_4XX !== ''
  ? parseBoolSetting(process.env.ACCESS_ERROR_LOG_4XX, false)
  : parseBoolSetting(ERROR_LOG_CONFIG.log4xx, false);
const LOG_HTTP_4XX_PER_MINUTE = clampSetting(ERROR_LOG_CONFIG.log4xxPerMinute, 1, 600, 30);
const CLIENT_ERROR_RATE_PER_MINUTE = clampSetting(ERROR_LOG_CONFIG.clientRatePerMinute, 1, 600, 30);

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  req._startedAt = Date.now();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const PUBLIC_DIR = path.join(__dirname, 'public');
app.use(express.static(PUBLIC_DIR, { maxAge: 0, etag: true }));
app.use(express.json({ limit: '16kb' }));

const DEFAULT_PAGE_SIZE = Number(config.query && config.query.defaultPageSize) || 50;
const MAX_PAGE_SIZE = Number(config.query && config.query.maxPageSize) || 200;
const MAX_PAGE = 10000;
const EXPORT_MAX_ROWS = Number(config.export && config.export.maxRows) || 50000;
const MAX_DATETIME = 253402300799999;

function HttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// 数据库 datetime 通过 tedious（useUTC=true）读为 Date，UTC 字段即库内墙上时间。
function fmtDateTime(d) {
  if (!d) return null;
  if (typeof d === 'string') return d;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function fmtDate(d) {
  if (!d) return null;
  if (typeof d === 'string') return d;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function fmtLocalDateTime(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function toYmdHms(d) {
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function escLike(s) {
  return s.replace(/[\\%_\[]/g, '\\$&');
}

function strParam(req, name, maxLen = 100) {
  const v = req.query[name];
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw HttpError(400, `${name} 参数必须是单个字符串`);
  const trimmed = v.trim();
  if (trimmed.length > maxLen) throw HttpError(400, `${name} 参数过长（最多 ${maxLen} 字符）`);
  return trimmed;
}

function intParam(req, name, { min = 0, max = 2147483647 } = {}) {
  const v = req.query[name];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d+$/.test(v)) {
    throw HttpError(400, `${name} 参数必须是非负整数`);
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw HttpError(400, `${name} 参数超出范围（${min}-${max}）`);
  }
  return n;
}

function parsePathId(raw, label) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw HttpError(400, `${label}必须是正整数`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw HttpError(400, `${label}必须是正整数`);
  }
  return n;
}

function getPaging(req) {
  const page = intParam(req, 'page', { min: 1, max: MAX_PAGE });
  const pageSize = intParam(req, 'pageSize', { min: 1, max: MAX_PAGE_SIZE });
  const p = page === null ? 1 : page;
  const size = pageSize === null ? Math.min(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE) : pageSize;
  return { page: p, pageSize: size, offset: (p - 1) * size };
}
function parseSort(req, fields, defaultExpr) {
  const sortRaw = strParam(req, 'sort', 40);
  const orderRaw = strParam(req, 'order', 8).toLowerCase();
  if (orderRaw && orderRaw !== 'asc' && orderRaw !== 'desc') {
    throw HttpError(400, 'order 参数无效（可选：asc/desc）');
  }
  const order = orderRaw || 'asc';
  if (!sortRaw) return { expr: defaultExpr, order };
  if (!Object.prototype.hasOwnProperty.call(fields, sortRaw)) {
    throw HttpError(400, `sort 参数无效（可选：${Object.keys(fields).join('/')}）`);
  }
  return { expr: fields[sortRaw], order };
}

// 排序白名单：键为 API 字段名，值为固定 SQL 列/表达式；排序方向由 parseSort 校验后生成。
const DEPT_SORT_EXPR =
  "CASE WHEN d.DeptName IS NOT NULL AND d.DeptName <> N'' THEN d.DeptName " +
  "WHEN e.DeptID IS NOT NULL AND e.DeptID <> 0 THEN N'部门#' + CAST(e.DeptID AS NVARCHAR(20)) " +
  "ELSE N'未分配' END";
const STATE_SORT_EXPR =
  "CASE WHEN e.Deleted = 1 THEN N'已删除' WHEN e.EmpEnable = 0 THEN N'停用' " +
  "WHEN ISNULL(e.isBlackCard, 0) = 1 THEN N'黑名单' ELSE N'正常' END";
const EMPLOYEE_SORTS = {
  employeeCode: 'e.EmployeeCode',
  employeeName: 'e.EmployeeName',
  cardNo: 'e.CardNo',
  deptName: DEPT_SORT_EXPR,
  jobName: "CASE WHEN j.JobName IS NOT NULL AND j.JobName <> N'' THEN j.JobName ELSE N'—' END",
  state: STATE_SORT_EXPR,
  regDate: 'e.RegDate',
  endDate: 'e.EndDate'
};
const CARD_SORTS = {
  cardNo: 'e.CardNo',
  employeeName: 'e.EmployeeName',
  employeeCode: 'e.EmployeeCode',
  deptName: DEPT_SORT_EXPR,
  state: STATE_SORT_EXPR,
  endDate: 'e.EndDate'
};

function parseDateBound(value, name, isEnd) {
  if (!value) return null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (!m) {
    throw HttpError(400, `${name} 时间格式无效，应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm[:ss]`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hasTime = m[4] !== undefined;
  const h = hasTime ? Number(m[4]) : 0;
  const mi = hasTime ? Number(m[5]) : 0;
  const s = hasTime && m[6] !== undefined ? Number(m[6]) : 0;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d ||
    dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== s ||
    dt.getTime() > MAX_DATETIME
  ) {
    throw HttpError(400, `${name} 时间值无效`);
  }
  if (isEnd && !hasTime) {
    const next = new Date(dt.getTime() + 86400000);
    return { value: toYmdHms(next), exclusive: true };
  }
  return { value: toYmdHms(dt), exclusive: false };
}

function getStatusFilter(req) {
  const status = strParam(req, 'status', 20);
  // 默认只看未删除人员；软删除行通过 status=deleted 或 status=all 查看。
  if (!status) return { where: ['e.Deleted = 0'], params: [] };
  if (status === 'all') return { where: [], params: [] };
  const map = {
    active: 'e.Deleted = 0 AND e.EmpEnable = 1 AND ISNULL(e.isBlackCard, 0) = 0',
    disabled: 'e.Deleted = 0 AND e.EmpEnable = 0',
    deleted: 'e.Deleted = 1',
    blacklist: 'e.Deleted = 0 AND ISNULL(e.isBlackCard, 0) = 1'
  };
  if (!map[status]) throw HttpError(400, 'status 参数无效（active/disabled/deleted/blacklist/all）');
  return { where: [map[status]], params: [] };
}

function empState(row) {
  if (row.Deleted) return { stateCode: 'deleted', state: '已删除' };
  if (row.EmpEnable === false) return { stateCode: 'disabled', state: '停用' };
  if (row.isBlackCard) return { stateCode: 'blacklist', state: '黑名单' };
  return { stateCode: 'active', state: '正常' };
}

function formatDoorName(raw, doorId) {
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    const text = String(raw).trim();
    if (text.startsWith('{')) {
      try {
        const j = JSON.parse(text);
        if (j && typeof j === 'object') {
          const parts = [j.In, j.Out].filter((x) => x !== undefined && x !== null && String(x).trim() !== '');
          if (parts.length) return parts.join(' / ');
          if (j.Name) return String(j.Name);
        }
      } catch (err) {
        // 非 JSON，按原文显示
      }
    } else {
      return text;
    }
  }
  return doorId !== null && doorId !== undefined ? `门#${doorId}` : '—';
}

function mapEvent(r) {
  return {
    eventId: r.EventID,
    time: fmtDateTime(r.EventTime),
    employeeId: r.EmployeeID || null,
    employeeName: r.EmployeeName || null,
    employeeCode: r.EmployeeCode || null,
    cardNo: r.CardNo || null,
    doorId: r.DoorID,
    doorName: formatDoorName(r.DoorRawName, r.DoorID),
    controlId: r.ControlID,
    controlName: r.ControlName || (r.ControlID ? `控制器#${r.ControlID}` : null),
    eventType: r.EventType,
    eventTypeName: r.EventTypeName || `类型#${r.EventType}`,
    reader: r.Reader === undefined ? null : r.Reader,
    photo: r.PhotoFileName || null,
    note: r.Note || null
  };
}

function buildEventFilter(req) {
  const where = [];
  const params = [];
  const add = (name, type, value) => {
    params.push({ name, type, value });
    return `@${name}`;
  };

  const fromRaw = strParam(req, 'from', 32);
  const toRaw = strParam(req, 'to', 32);
  const from = fromRaw ? parseDateBound(fromRaw, 'from', false) : null;
  const to = toRaw ? parseDateBound(toRaw, 'to', true) : null;
  if (from && to && from.value >= to.value) {
    throw HttpError(400, '开始时间必须早于结束时间');
  }
  if (from) where.push(`e.EventTime >= ${add('fromTime', sql.VarChar(20), from.value)}`);
  if (to) where.push(`e.EventTime ${to.exclusive ? '<' : '<='} ${add('toTime', sql.VarChar(20), to.value)}`);

  const q = strParam(req, 'q', 50);
  if (q) {
    const like = add('q', sql.NVarChar(120), `%${escLike(q)}%`);
    where.push(`(emp.EmployeeName LIKE ${like} ESCAPE '\\' OR emp.EmployeeCode LIKE ${like} ESCAPE '\\')`);
  }

  const card = strParam(req, 'card', 50);
  if (card) {
    const like = add('card', sql.NVarChar(120), `%${escLike(card)}%`);
    where.push(`e.CardNo LIKE ${like} ESCAPE '\\'`);
  }

  const door = intParam(req, 'door', { min: 0, max: 2147483647 });
  if (door !== null) where.push(`e.DoorID = ${add('door', sql.Int, door)}`);

  const eventType = intParam(req, 'eventType', { min: 0, max: 32000 });
  if (eventType !== null) where.push(`e.EventType = ${add('eventType', sql.Int, eventType)}`);

  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

function fmtTimeOfDay(d) {
  if (!d) return null;
  if (typeof d === 'string') return d;
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function buildAlarmFilter(req) {
  const where = [];
  const params = [];
  const add = (name, type, value) => {
    params.push({ name, type, value });
    return `@${name}`;
  };

  const fromRaw = strParam(req, 'from', 32);
  const toRaw = strParam(req, 'to', 32);
  const from = fromRaw ? parseDateBound(fromRaw, 'from', false) : null;
  const to = toRaw ? parseDateBound(toRaw, 'to', true) : null;
  if (from && to && from.value >= to.value) {
    throw HttpError(400, '开始时间必须早于结束时间');
  }
  if (from) where.push(`a.EventTime >= ${add('fromTime', sql.VarChar(20), from.value)}`);
  if (to) where.push(`a.EventTime ${to.exclusive ? '<' : '<='} ${add('toTime', sql.VarChar(20), to.value)}`);

  const q = strParam(req, 'q', 100);
  if (q) {
    const like = add('q', sql.NVarChar(220), `%${escLike(q)}%`);
    where.push(`(a.PhotoFileName LIKE ${like} ESCAPE '\\' OR a.Note LIKE ${like} ESCAPE '\\')`);
  }
  const door = intParam(req, 'door', { min: 0, max: 2147483647 });
  if (door !== null) where.push(`a.DoorID = ${add('door', sql.Int, door)}`);
  const alarmType = intParam(req, 'alarmType', { min: 0, max: 32000 });
  if (alarmType !== null) where.push(`a.AlarmType = ${add('alarmType', sql.Int, alarmType)}`);

  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

const REPORT_GROUPS = {
  day: {
    label: '每日',
    groupExpr: `CONVERT(varchar(10), e.EventTime, 120)`,
    countSelect: `CONVERT(varchar(10), e.EventTime, 120) AS g`,
    select: `CONVERT(varchar(10), e.EventTime, 120) AS dayKey,
      COUNT(*) AS total,
      SUM(CASE WHEN e.EventType = 11 THEN 1 ELSE 0 END) AS inCount,
      SUM(CASE WHEN e.EventType = 10 THEN 1 ELSE 0 END) AS outCount,
      SUM(CASE WHEN e.EventType NOT IN (10, 11) THEN 1 ELSE 0 END) AS otherCount,
      COUNT(DISTINCT e.EmployeeID) AS employeeCount,
      COUNT(DISTINCT e.DoorID) AS doorCount,
      MIN(e.EventTime) AS firstTime,
      MAX(e.EventTime) AS lastTime`,
    orderBy: `CONVERT(varchar(10), e.EventTime, 120) DESC`,
    csvHeader: ['日期', '记录数', '进门', '出门', '其他', '涉及人员数', '涉及门数', '最早时间', '最晚时间'],
    map: (r) => ({
      day: r.dayKey,
      total: r.total,
      inCount: r.inCount,
      outCount: r.outCount,
      otherCount: r.otherCount,
      employeeCount: r.employeeCount,
      doorCount: r.doorCount,
      firstTime: fmtDateTime(r.firstTime),
      lastTime: fmtDateTime(r.lastTime)
    }),
    csvRow: (r) => [r.day, r.total, r.inCount, r.outCount, r.otherCount, r.employeeCount, r.doorCount, r.firstTime, r.lastTime]
  },
  employee: {
    label: '每人',
    groupExpr: `e.EmployeeID, emp.EmployeeName, emp.EmployeeCode`,
    countSelect: `e.EmployeeID`,
    select: `e.EmployeeID, emp.EmployeeName, emp.EmployeeCode,
      COUNT(*) AS total,
      SUM(CASE WHEN e.EventType = 11 THEN 1 ELSE 0 END) AS inCount,
      SUM(CASE WHEN e.EventType = 10 THEN 1 ELSE 0 END) AS outCount,
      SUM(CASE WHEN e.EventType NOT IN (10, 11) THEN 1 ELSE 0 END) AS otherCount,
      COUNT(DISTINCT e.DoorID) AS doorCount,
      MIN(e.EventTime) AS firstTime,
      MAX(e.EventTime) AS lastTime`,
    orderBy: `COUNT(*) DESC, e.EmployeeID ASC`,
    csvHeader: ['人员ID', '姓名', '工号', '记录数', '进门', '出门', '其他', '涉及门数', '最早时间', '最晚时间'],
    map: (r) => ({
      employeeId: r.EmployeeID,
      employeeName: r.EmployeeName || (r.EmployeeID ? null : '未匹配'),
      employeeCode: r.EmployeeCode || null,
      total: r.total,
      inCount: r.inCount,
      outCount: r.outCount,
      otherCount: r.otherCount,
      doorCount: r.doorCount,
      firstTime: fmtDateTime(r.firstTime),
      lastTime: fmtDateTime(r.lastTime)
    }),
    csvRow: (r) => [r.employeeId, r.employeeName || '', r.employeeCode || '', r.total, r.inCount, r.outCount, r.otherCount, r.doorCount, r.firstTime, r.lastTime]
  },
  door: {
    label: '每门',
    groupExpr: `e.DoorID, d.DoorName`,
    countSelect: `e.DoorID`,
    select: `e.DoorID, d.DoorName AS DoorRawName,
      COUNT(*) AS total,
      SUM(CASE WHEN e.EventType = 11 THEN 1 ELSE 0 END) AS inCount,
      SUM(CASE WHEN e.EventType = 10 THEN 1 ELSE 0 END) AS outCount,
      SUM(CASE WHEN e.EventType NOT IN (10, 11) THEN 1 ELSE 0 END) AS otherCount,
      COUNT(DISTINCT e.EmployeeID) AS employeeCount,
      MIN(e.EventTime) AS firstTime,
      MAX(e.EventTime) AS lastTime`,
    orderBy: `COUNT(*) DESC, e.DoorID ASC`,
    csvHeader: ['门ID', '门名称', '记录数', '进门', '出门', '其他', '涉及人员数', '最早时间', '最晚时间'],
    map: (r) => ({
      doorId: r.DoorID,
      doorName: formatDoorName(r.DoorRawName, r.DoorID),
      total: r.total,
      inCount: r.inCount,
      outCount: r.outCount,
      otherCount: r.otherCount,
      employeeCount: r.employeeCount,
      firstTime: fmtDateTime(r.firstTime),
      lastTime: fmtDateTime(r.lastTime)
    }),
    csvRow: (r) => [r.doorId, r.doorName || '', r.total, r.inCount, r.outCount, r.otherCount, r.employeeCount, r.firstTime, r.lastTime]
  }
};

function getReportGroup(req) {
  const groupBy = strParam(req, 'groupBy', 16) || 'day';
  const group = REPORT_GROUPS[groupBy];
  if (!group) throw HttpError(400, 'groupBy 参数无效（day/employee/door）');
  return { groupBy, group };
}

async function fetchDoors() {
  const rows = await query(`
    SELECT d.DoorID, d.DoorName, d.ControlID, d.DoorEnable, d.DoorVisible, d.DoorAddress,
           d.OpenTime, d.CloseOutTime, d.PassBack,
           c.Name AS ControlName, c.IP, c.port, c.Serial, c.Online, c.Enable AS ControlEnable, c.TimeTamp
    FROM TDoor d
    LEFT JOIN TControl c ON c.ControlID = d.ControlID
    ORDER BY d.DoorID`);
  return rows.map((r) => ({
    doorId: r.DoorID,
    name: formatDoorName(r.DoorName, r.DoorID),
    rawName: r.DoorName,
    controlId: r.ControlID,
    controlName: r.ControlName || (r.ControlID ? `控制器#${r.ControlID}` : null),
    ip: r.IP || null,
    port: r.port === undefined ? null : r.port,
    serial: r.Serial || null,
    doorEnable: !!r.DoorEnable,
    doorVisible: !!r.DoorVisible,
    doorAddress: r.DoorAddress,
    openTime: r.OpenTime,
    closeOutTime: r.CloseOutTime,
    passBack: !!r.PassBack,
    online: !!r.Online,
    controlEnable: !!r.ControlEnable,
    lastUpdate: fmtDateTime(r.TimeTamp)
  }));
}

async function fetchControls() {
  const rows = await query(`
    SELECT ControlID, Name, Code, Serial, Type, Enable, Online, IP, port, TimeTamp, DoorOpen
    FROM TControl
    ORDER BY ControlID`);
  return rows.map((r) => ({
    controlId: r.ControlID,
    name: r.Name || `控制器#${r.ControlID}`,
    code: r.Code || null,
    serial: r.Serial || null,
    type: r.Type,
    enable: !!r.Enable,
    online: !!r.Online,
    ip: r.IP || null,
    port: r.port === undefined ? null : r.port,
    lastUpdate: fmtDateTime(r.TimeTamp),
    doorOpen: r.DoorOpen
  }));
}

// ---------------- API ----------------

const WRITE_ROUTES = [
  { method: 'POST', pattern: /^\/client-errors$/ },
  { method: 'DELETE', pattern: /^\/error-logs$/ },
  { method: 'POST', pattern: /^\/error-logs\/clear$/ },
  { method: 'POST', pattern: /^\/employees$/ },
  { method: 'PUT', pattern: /^\/employees\/\d+$/ },
  { method: 'DELETE', pattern: /^\/employees\/\d+$/ },
  { method: 'POST', pattern: /^\/employees\/\d+\/status$/ },
  { method: 'POST', pattern: /^\/employees\/\d+\/blacklist$/ },
  { method: 'PUT', pattern: /^\/employees\/\d+\/card$/ },
  { method: 'DELETE', pattern: /^\/employees\/\d+\/card$/ },
  { method: 'POST', pattern: /^\/departments$/ },
  { method: 'PUT', pattern: /^\/departments\/\d+$/ },
  { method: 'DELETE', pattern: /^\/departments\/\d+$/ },
  { method: 'POST', pattern: /^\/jobs$/ },
  { method: 'PUT', pattern: /^\/jobs\/\d+$/ },
  { method: 'DELETE', pattern: /^\/jobs\/\d+$/ },
  { method: 'POST', pattern: /^\/download\/all-cards$/ },
  { method: 'POST', pattern: /^\/download\/card$/ },
  { method: 'POST', pattern: /^\/download\/cards$/ },
  { method: 'POST', pattern: /^\/download\/update$/ }
];
const WRITE_ENDPOINT_DOCS = [
  'POST /api/client-errors',
  'DELETE /api/error-logs',
  'POST /api/error-logs/clear',
  'POST /api/employees',
  'PUT /api/employees/:id',
  'DELETE /api/employees/:id',
  'POST /api/employees/:id/status',
  'POST /api/employees/:id/blacklist',
  'PUT /api/employees/:id/card',
  'DELETE /api/employees/:id/card',
  'POST /api/departments',
  'PUT /api/departments/:id',
  'DELETE /api/departments/:id',
  'POST /api/jobs',
  'PUT /api/jobs/:id',
  'DELETE /api/jobs/:id',
  'POST /api/download/all-cards',
  'POST /api/download/card',
  'POST /api/download/cards',
  'POST /api/download/update'
];

app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  const allowed = WRITE_ROUTES.some((r) => r.method === req.method && r.pattern.test(req.path));
  if (req.method !== 'GET' && req.method !== 'HEAD' && !allowed) {
    return res.status(405).json({
      error: '只读保护：仅支持 GET/HEAD，写操作仅限白名单接口（人员/卡片/部门/职位维护、门禁数据下发、错误日志清空/前端错误上报）'
    });
  }
  next();
});

app.get('/api/health', asyncHandler(async (req, res) => {
  const rows = await query('SELECT 1 AS ok, DB_NAME() AS dbName');
  res.json({
    ok: true,
    db: { ...dbInfo, name: rows[0] && rows[0].dbName },
    readonly: false,
    readOnlyQuery: true,
    writeEndpoints: WRITE_ENDPOINT_DOCS,
    serverTime: fmtLocalDateTime(new Date())
  });
}));

// ---------------- 错误日志 / 前端错误上报 ----------------

function parseLogDateBound(value, name, isEnd) {
  const s = String(value).trim();
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dm) {
    const y = Number(dm[1]);
    const mo = Number(dm[2]);
    const d = Number(dm[3]);
    const dt = new Date(y, mo - 1, d, isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0, isEnd ? 999 : 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
      throw HttpError(400, `${name} 日期无效`);
    }
    return dt.getTime();
  }
  const lm = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(s);
  if (lm) {
    const y = Number(lm[1]);
    const mo = Number(lm[2]);
    const d = Number(lm[3]);
    const h = Number(lm[4]);
    const mi = Number(lm[5]);
    const se = lm[6] === undefined ? 0 : Number(lm[6]);
    const ms = lm[7] === undefined ? 0 : Number(lm[7].padEnd(3, '0'));
    const dt = new Date(y, mo - 1, d, h, mi, se, ms);
    if (
      dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d ||
      dt.getHours() !== h || dt.getMinutes() !== mi || dt.getSeconds() !== se || dt.getMilliseconds() !== ms
    ) {
      throw HttpError(400, `${name} 时间值无效`);
    }
    return dt.getTime();
  }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    throw HttpError(400, `${name} 时间格式无效，应为 YYYY-MM-DD、YYYY-MM-DD HH:mm[:ss] 或 ISO 时间`);
  }
  return ms;
}

function buildErrorLogFilter(req) {
  const level = strParam(req, 'level', 16).toLowerCase();
  if (level && !errorLog.LEVELS.includes(level)) {
    throw HttpError(400, `level 参数无效（可选：${errorLog.LEVELS.join('/')}）`);
  }
  const source = strParam(req, 'source', 40).toLowerCase();
  if (source && !errorLog.SOURCES.includes(source)) {
    throw HttpError(400, `source 参数无效（可选：${errorLog.SOURCES.join('/')}）`);
  }
  const q = strParam(req, 'q', 100);
  const fromRaw = strParam(req, 'from', 40);
  const toRaw = strParam(req, 'to', 40);
  const fromMs = fromRaw ? parseLogDateBound(fromRaw, 'from', false) : null;
  const toMsBound = toRaw ? parseLogDateBound(toRaw, 'to', true) : null;
  if (fromMs !== null && toMsBound !== null && fromMs > toMsBound) {
    throw HttpError(400, '开始时间必须早于结束时间');
  }
  return { level, source, q, from: fromMs, to: toMsBound };
}

function csvSafeCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return csvCell(s);
}

function collectErrorLogs(filter) {
  const rows = [];
  let page = 1;
  while (page <= 10) {
    const result = errorLog.query(Object.assign({}, filter, { page, pageSize: 200 }));
    rows.push(...result.rows);
    if (rows.length >= result.total || result.rows.length === 0) break;
    page += 1;
  }
  return rows;
}

function sendErrorLogsCsv(res, filter) {
  const rows = collectErrorLogs(filter);
  const header = ['ID', '时间', '级别', '来源', '消息', '堆栈', '上下文', '请求ID'];
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push([
      r.id, r.time, r.level, r.source, r.message, r.stack,
      JSON.stringify(r.context || {}), r.requestId || ''
    ].map(csvSafeCell).join(','));
  }
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="error-logs_${stamp}.csv"`);
  res.setHeader('X-Export-Rows', String(rows.length));
  res.setHeader('X-Export-Truncated', 'false');
  res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
}

app.get('/api/error-logs', asyncHandler(async (req, res) => {
  const filter = buildErrorLogFilter(req);
  const format = strParam(req, 'format', 8).toLowerCase();
  if (format && format !== 'json' && format !== 'csv') {
    throw HttpError(400, 'format 参数无效（可选：json/csv）');
  }
  if (format === 'csv') {
    sendErrorLogsCsv(res, filter);
    return;
  }
  const paging = getPaging(req);
  res.json(errorLog.query({
    ...filter,
    page: paging.page,
    pageSize: paging.pageSize
  }));
}));

app.get('/api/error-logs/export.csv', asyncHandler(async (req, res) => {
  const filter = buildErrorLogFilter(req);
  sendErrorLogsCsv(res, filter);
}));

function clearErrorLogsHandler(req, res) {
  const result = errorLog.clear();
  console.log(`[access-control] 错误日志已清空：内存 ${result.clearedEntries} 条，删除文件 ${result.deletedFiles} 个`);
  res.json({
    ...result,
    message: `错误日志已清空（内存 ${result.clearedEntries} 条，删除文件 ${result.deletedFiles} 个；不可恢复）`
  });
}

app.delete('/api/error-logs', clearErrorLogsHandler);
app.post('/api/error-logs/clear', clearErrorLogsHandler);

// 前端错误上报：每 IP 每分钟最多 N 条；只接受 JSON 白名单字段。
const clientErrorRate = new Map();
const CLIENT_ERROR_WINDOW_MS = 60 * 1000;

function takeClientErrorToken(ip) {
  const key = ip || 'unknown';
  const now = Date.now();
  let rec = clientErrorRate.get(key);
  if (!rec || now - rec.start >= CLIENT_ERROR_WINDOW_MS) {
    rec = { start: now, count: 0 };
    clientErrorRate.set(key, rec);
  }
  if (rec.count >= CLIENT_ERROR_RATE_PER_MINUTE) return false;
  rec.count += 1;
  if (clientErrorRate.size > 1000) {
    for (const [k, v] of clientErrorRate) {
      if (now - v.start >= CLIENT_ERROR_WINDOW_MS) clientErrorRate.delete(k);
    }
  }
  return true;
}

app.post('/api/client-errors', (req, res) => {
  if (!req.is('application/json')) {
    return res.status(415).json({ error: '仅接受 application/json 请求' });
  }
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!takeClientErrorToken(ip)) {
    return res.status(429).json({
      error: `前端错误上报过于频繁（每分钟最多 ${CLIENT_ERROR_RATE_PER_MINUTE} 条）`
    });
  }
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: '请求体必须是 JSON 对象' });
  }
  const allowed = ['message', 'stack', 'url', 'line', 'col', 'source'];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      return res.status(400).json({ error: `不支持的请求字段：${key}（仅接受 ${allowed.join('、')}）` });
    }
  }
  if (typeof body.message !== 'string' || body.message.trim() === '') {
    return res.status(400).json({ error: 'message 必须是非空字符串' });
  }
  if (Buffer.byteLength(body.message, 'utf8') > 2048) {
    return res.status(400).json({ error: 'message 过长（最多 2048 字节）' });
  }
  let stack = null;
  if (body.stack !== undefined && body.stack !== null) {
    if (typeof body.stack !== 'string') return res.status(400).json({ error: 'stack 必须是字符串' });
    if (Buffer.byteLength(body.stack, 'utf8') > 4096) {
      return res.status(400).json({ error: 'stack 过长（最多 4096 字节）' });
    }
    stack = body.stack;
  }
  let url = null;
  if (body.url !== undefined && body.url !== null) {
    if (typeof body.url !== 'string') return res.status(400).json({ error: 'url 必须是字符串' });
    if (Buffer.byteLength(body.url, 'utf8') > 1024) {
      return res.status(400).json({ error: 'url 过长（最多 1024 字节）' });
    }
    url = body.url;
  }
  const lineCol = {};
  for (const key of ['line', 'col']) {
    const raw = body[key];
    if (raw === undefined || raw === null || raw === '') {
      lineCol[key] = null;
    } else if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 1000000000) {
      return res.status(400).json({ error: `${key} 必须是非负整数` });
    } else {
      lineCol[key] = raw;
    }
  }
  if (body.source !== undefined && body.source !== null && body.source !== '' && body.source !== 'client') {
    return res.status(400).json({ error: 'source 只能为 client' });
  }
  const headerReqId = req.headers && req.headers['x-request-id'];
  const requestId = typeof headerReqId === 'string' && headerReqId.trim() !== ''
    ? headerReqId.trim().slice(0, 100)
    : undefined;
  try {
    errorLog.log({
      level: 'error',
      source: 'client',
      message: body.message,
      stack,
      requestId,
      context: {
        operation: 'client-report',
        url,
        line: lineCol.line,
        col: lineCol.col,
        ip
      }
    });
  } catch (logErr) { /* 日志失败不影响上报响应 */ }
  res.status(204).end();
});

app.get('/api/overview', asyncHandler(async (req, res) => {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
  const tomorrowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0);
  const d0 = `${todayStart.getFullYear()}${pad2(todayStart.getMonth() + 1)}${pad2(todayStart.getDate())} 00:00:00`;
  const d1 = `${tomorrowStart.getFullYear()}${pad2(tomorrowStart.getMonth() + 1)}${pad2(tomorrowStart.getDate())} 00:00:00`;
  const todayDate = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;

  const [empRows, cardRows, todayRows, latestRows, controlRows, doorRows] = await Promise.all([
    query(`SELECT ISNULL(SUM(CASE WHEN Deleted = 0 THEN 1 ELSE 0 END), 0) AS total,
                  ISNULL(SUM(CASE WHEN Deleted = 0 AND EmpEnable = 1 THEN 1 ELSE 0 END), 0) AS active,
                  ISNULL(SUM(CASE WHEN Deleted = 0 AND EmpEnable = 0 THEN 1 ELSE 0 END), 0) AS disabled,
                  ISNULL(SUM(CASE WHEN Deleted = 1 THEN 1 ELSE 0 END), 0) AS deleted
           FROM TEmployee`),
    query(`SELECT COUNT(DISTINCT CardNo) AS total
           FROM TEmployee
           WHERE CardNo IS NOT NULL AND CardNo <> '' AND Deleted = 0`),
    query(`SELECT COUNT(*) AS today
           FROM TEvent
           WHERE EventTime >= @d0 AND EventTime < @d1`, [
      { name: 'd0', type: sql.VarChar(20), value: d0 },
      { name: 'd1', type: sql.VarChar(20), value: d1 }
    ]),
    query(`SELECT TOP 1 EventTime FROM TEvent ORDER BY EventID DESC`),
    query(`SELECT COUNT(*) AS total,
                  ISNULL(SUM(CASE WHEN Online = 1 THEN 1 ELSE 0 END), 0) AS online,
                  ISNULL(SUM(CASE WHEN Enable = 1 THEN 1 ELSE 0 END), 0) AS enabled
           FROM TControl`),
    query(`SELECT COUNT(*) AS total,
                  ISNULL(SUM(CASE WHEN DoorEnable = 1 THEN 1 ELSE 0 END), 0) AS enabled
           FROM TDoor`)
  ]);

  const e = empRows[0] || {};
  const c = controlRows[0] || {};
  const d = doorRows[0] || {};
  res.json({
    generatedAt: fmtLocalDateTime(now),
    today: {
      date: todayDate,
      events: (todayRows[0] && todayRows[0].today) || 0,
      latestEventTime: latestRows[0] ? fmtDateTime(latestRows[0].EventTime) : null
    },
    employees: {
      total: e.total || 0,
      active: e.active || 0,
      disabled: e.disabled || 0,
      deleted: e.deleted || 0
    },
    cards: {
      total: (cardRows[0] && cardRows[0].total) || 0
    },
    devices: {
      controlsTotal: c.total || 0,
      controlsOnline: c.online || 0,
      controlsEnabled: c.enabled || 0,
      doorsTotal: d.total || 0,
      doorsEnabled: d.enabled || 0
    }
  });
}));

app.get('/api/meta', asyncHandler(async (req, res) => {
  const [deptRows, jobRows, doors, eventDoorRows, typeRows, alarmTypeRows, nextEmployeeCode] = await Promise.all([
    query(`SELECT DeptID, DeptName FROM TDeptA ORDER BY DeptID`),
    query(`SELECT JobID, JobName FROM TJob ORDER BY JobID`),
    fetchDoors(),
    query(`SELECT DISTINCT DoorID FROM TEvent ORDER BY DoorID`),
    query(`
      SELECT DISTINCT e.EventType, t.Event AS EventName
      FROM TEvent e
      LEFT JOIN TEventType t ON t.EventID = e.EventType
      ORDER BY e.EventType`),
    query(`
      SELECT DISTINCT a.AlarmType, t.Event AS AlarmName
      FROM TAlarm a
      LEFT JOIN TEventType t ON t.EventID = a.AlarmType
      ORDER BY a.AlarmType`),
    getNextEmployeeCode()
  ]);
  const defaultDept = deptRows.find((r) => r.DeptName === DEFAULT_DEPT_NAME);

  const known = new Set(doors.map((d) => d.doorId));
  const filterDoors = doors.map((d) => ({ doorId: d.doorId, name: d.name, historical: false }));
  for (const r of eventDoorRows) {
    if (!known.has(r.DoorID)) {
      filterDoors.push({ doorId: r.DoorID, name: `门#${r.DoorID}（历史）`, historical: true });
    }
  }
  filterDoors.sort((a, b) => a.doorId - b.doorId);

  res.json({
    departments: deptRows.map((r) => ({ deptId: r.DeptID, name: r.DeptName || `部门#${r.DeptID}` })),
    jobs: jobRows.map((r) => ({ jobId: r.JobID, name: r.JobName || `职位#${r.JobID}` })),
    doors: filterDoors,
    eventTypes: typeRows.map((r) => ({
      eventType: r.EventType,
      name: r.EventName || `类型#${r.EventType}`
    })),
    alarmTypes: alarmTypeRows.map((r) => ({
      alarmType: r.AlarmType,
      name: r.AlarmName || `报警类型#${r.AlarmType}`
    })),
    nextEmployeeCode,
    defaultDeptId: defaultDept ? defaultDept.DeptID : null,
    defaultDeptName: DEFAULT_DEPT_NAME
  });
}));

app.get('/api/events', asyncHandler(async (req, res) => {
  const paging = getPaging(req);
  const { whereSql, params } = buildEventFilter(req);

  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM TEvent e
     LEFT JOIN TEmployee emp ON emp.EmployeeID = e.EmployeeID
     ${whereSql}`,
    params
  );
  const total = (countRows[0] && countRows[0].total) || 0;

  const topN = paging.offset + paging.pageSize;
  const rows = await query(
    `SELECT * FROM (
       SELECT TOP ${topN}
         e.EventID, e.EventTime, e.EmployeeID, e.CardNo, e.DoorID, e.ControlID, e.Reader,
         e.EventType, e.PhotoFileName, e.Note,
         emp.EmployeeName, emp.EmployeeCode,
         t.Event AS EventTypeName,
         d.DoorName AS DoorRawName,
         c.Name AS ControlName
       FROM TEvent e
       LEFT JOIN TEmployee emp ON emp.EmployeeID = e.EmployeeID
       LEFT JOIN TEventType t ON t.EventID = e.EventType
       LEFT JOIN TDoor d ON d.DoorID = e.DoorID
       LEFT JOIN TControl c ON c.ControlID = e.ControlID
       ${whereSql}
       ORDER BY e.EventTime DESC, e.EventID DESC
     ) AS p
     ORDER BY p.EventTime ASC, p.EventID ASC`,
    params
  );
  rows.reverse();
  const pageRows = rows.slice(paging.offset, paging.offset + paging.pageSize);

  res.json({
    page: paging.page,
    pageSize: paging.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / paging.pageSize)),
    rows: pageRows.map(mapEvent)
  });
}));

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

app.get('/api/events.csv', asyncHandler(async (req, res) => {
  const { whereSql, params } = buildEventFilter(req);
  const rows = await query(
    `SELECT TOP ${EXPORT_MAX_ROWS + 1}
       e.EventID, e.EventTime, e.EmployeeID, e.CardNo, e.DoorID, e.ControlID, e.Reader,
       e.EventType, e.PhotoFileName, e.Note,
       emp.EmployeeName, emp.EmployeeCode,
       t.Event AS EventTypeName,
       d.DoorName AS DoorRawName,
       c.Name AS ControlName
     FROM TEvent e
     LEFT JOIN TEmployee emp ON emp.EmployeeID = e.EmployeeID
     LEFT JOIN TEventType t ON t.EventID = e.EventType
     LEFT JOIN TDoor d ON d.DoorID = e.DoorID
     LEFT JOIN TControl c ON c.ControlID = e.ControlID
     ${whereSql}
     ORDER BY e.EventTime DESC, e.EventID DESC`,
    params
  );
  const truncated = rows.length > EXPORT_MAX_ROWS;
  const list = truncated ? rows.slice(0, EXPORT_MAX_ROWS) : rows;

  const header = ['记录ID', '时间', '人员ID', '姓名', '工号', '卡号', '门ID', '门名',
    '控制器ID', '控制器', '事件类型ID', '事件类型', '照片文件', '备注'];
  const lines = [header.map(csvCell).join(',')];
  for (const r of list) {
    const m = mapEvent(r);
    lines.push([
      m.eventId, m.time, m.employeeId, m.employeeName, m.employeeCode, m.cardNo,
      m.doorId, m.doorName, m.controlId, m.controlName, m.eventType, m.eventTypeName,
      m.photo, m.note
    ].map(csvCell).join(','));
  }
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="events_${stamp}.csv"`);
  res.setHeader('X-Export-Rows', String(list.length));
  res.setHeader('X-Export-Truncated', truncated ? 'true' : 'false');
  res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
}));

app.get('/api/employees/next-code', asyncHandler(async (req, res) => {
  const nextEmployeeCode = await getNextEmployeeCode();
  res.json({ ok: true, nextEmployeeCode });
}));

app.get('/api/employees', asyncHandler(async (req, res) => {
  const paging = getPaging(req);
  const where = [];
  const params = [];
  const add = (name, type, value) => {
    params.push({ name, type, value });
    return `@${name}`;
  };

  const q = strParam(req, 'q', 50);
  if (q) {
    const like = add('q', sql.NVarChar(120), `%${escLike(q)}%`);
    where.push(`(e.EmployeeName LIKE ${like} ESCAPE '\\' OR e.EmployeeCode LIKE ${like} ESCAPE '\\' OR e.CardNo LIKE ${like} ESCAPE '\\')`);
  }
  const dept = intParam(req, 'dept', { min: 0, max: 2147483647 });
  if (dept !== null) where.push(`e.DeptID = ${add('dept', sql.Int, dept)}`);
  const st = getStatusFilter(req);
  where.push(...st.where);
  const sort = parseSort(req, EMPLOYEE_SORTS, 'e.EmployeeID');
  const sortDir = sort.order === 'desc' ? 'DESC' : 'ASC';
  const outerDir = sort.order === 'desc' ? 'ASC' : 'DESC';
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRows = await query(`SELECT COUNT(*) AS total FROM TEmployee e ${whereSql}`, params);
  const total = (countRows[0] && countRows[0].total) || 0;

  const topN = paging.offset + paging.pageSize;
  const rows = await query(
    `SELECT * FROM (
       SELECT TOP ${topN}
         e.EmployeeID, e.EmployeeCode, e.EmployeeName, e.CardNo, e.DeptID, e.JobID,
         e.EmpEnable, e.Deleted, e.Leave, e.isBlackCard, e.Status, e.Sex, e.Birthday,
         e.RegDate, e.EndDate, e.Note1,
         d.DeptName, j.JobName,
         ${sort.expr} AS _sortKey
       FROM TEmployee e
       LEFT JOIN TDeptA d ON d.DeptID = e.DeptID
       LEFT JOIN TJob j ON j.JobID = e.JobID
       ${whereSql}
       ORDER BY _sortKey ${sortDir}, e.EmployeeID ASC
     ) AS p
     ORDER BY p._sortKey ${outerDir}, p.EmployeeID DESC`,
    params
  );
  rows.reverse();
  const pageRows = rows.slice(paging.offset, paging.offset + paging.pageSize);

  res.json({
    page: paging.page,
    pageSize: paging.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / paging.pageSize)),
    rows: pageRows.map((r) => ({
      employeeId: r.EmployeeID,
      employeeCode: r.EmployeeCode || null,
      employeeName: r.EmployeeName || null,
      cardNo: r.CardNo || null,
      deptId: r.DeptID,
      deptName: r.DeptName || (r.DeptID ? `部门#${r.DeptID}` : '未分配'),
      jobId: r.JobID === null || r.JobID === undefined ? 0 : r.JobID,
      jobName: r.JobName || null,
      empEnable: !!r.EmpEnable,
      blacklisted: !!r.isBlackCard,
      ...empState(r),
      sex: r.Sex ? 1 : 0,
      sexText: r.Sex ? '女' : '男',
      birthday: fmtDate(r.Birthday),
      leave: !!r.Leave,
      status: r.Status,
      regDate: fmtDate(r.RegDate),
      endDate: fmtDate(r.EndDate),
      note: r.Note1 || null
    }))
  });
}));

app.get('/api/cards', asyncHandler(async (req, res) => {
  const paging = getPaging(req);
  const where = [`e.CardNo IS NOT NULL`, `e.CardNo <> ''`];
  const params = [];
  const add = (name, type, value) => {
    params.push({ name, type, value });
    return `@${name}`;
  };

  const q = strParam(req, 'q', 50);
  if (q) {
    const like = add('q', sql.NVarChar(120), `%${escLike(q)}%`);
    where.push(`(e.CardNo LIKE ${like} ESCAPE '\\' OR e.EmployeeName LIKE ${like} ESCAPE '\\' OR e.EmployeeCode LIKE ${like} ESCAPE '\\')`);
  }
  const dept = intParam(req, 'dept', { min: 0, max: 2147483647 });
  if (dept !== null) where.push(`e.DeptID = ${add('dept', sql.Int, dept)}`);
  const st = getStatusFilter(req);
  where.push(...st.where);
  const sort = parseSort(req, CARD_SORTS, 'e.EmployeeID');
  const sortDir = sort.order === 'desc' ? 'DESC' : 'ASC';
  const outerDir = sort.order === 'desc' ? 'ASC' : 'DESC';
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const countRows = await query(`SELECT COUNT(*) AS total FROM TEmployee e ${whereSql}`, params);
  const total = (countRows[0] && countRows[0].total) || 0;

  const topN = paging.offset + paging.pageSize;
  const rows = await query(
    `SELECT * FROM (
       SELECT TOP ${topN}
         e.EmployeeID, e.EmployeeCode, e.EmployeeName, e.CardNo, e.DeptID,
         e.EmpEnable, e.Deleted, e.isBlackCard, e.RegDate, e.EndDate,
         d.DeptName,
         ${sort.expr} AS _sortKey
       FROM TEmployee e
       LEFT JOIN TDeptA d ON d.DeptID = e.DeptID
       ${whereSql}
       ORDER BY _sortKey ${sortDir}, e.EmployeeID ASC
     ) AS p
     ORDER BY p._sortKey ${outerDir}, p.EmployeeID DESC`,
    params
  );
  rows.reverse();
  const pageRows = rows.slice(paging.offset, paging.offset + paging.pageSize);

  res.json({
    page: paging.page,
    pageSize: paging.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / paging.pageSize)),
    rows: pageRows.map((r) => ({
      cardNo: r.CardNo,
      employeeId: r.EmployeeID,
      employeeName: r.EmployeeName || null,
      employeeCode: r.EmployeeCode || null,
      deptName: r.DeptName || (r.DeptID ? `部门#${r.DeptID}` : '未分配'),
      ...empState(r),
      regDate: fmtDate(r.RegDate),
      endDate: fmtDate(r.EndDate)
    }))
  });
}));

app.get('/api/doors', asyncHandler(async (req, res) => {
  const [doors, controls] = await Promise.all([fetchDoors(), fetchControls()]);
  res.json({ doors, controls });
}));

function sendControlError(res, err) {
  if (!(err instanceof ControlError)) return false;
  res.status(err.status || 502).json({
    ok: false,
    ...(err.details || {}),
    error: err.message,
    message: err.message
  });
  return true;
}

app.get('/api/download/status', asyncHandler(async (req, res) => {
  res.json(await getDownloadStatus());
}));

app.post('/api/download/all-cards', asyncHandler(async (req, res) => {
  try {
    res.json(await downloadAllCards(req.body));
  } catch (err) {
    if (!sendControlError(res, err)) throw err;
  }
}));

app.post('/api/download/card', asyncHandler(async (req, res) => {
  try {
    res.json(await downloadCard(req.body));
  } catch (err) {
    if (!sendControlError(res, err)) throw err;
  }
}));

app.post('/api/download/cards', asyncHandler(async (req, res) => {
  try {
    res.json(await downloadCards(req.body));
  } catch (err) {
    if (!sendControlError(res, err)) throw err;
  }
}));

app.post('/api/download/update', asyncHandler(async (req, res) => {
  try {
    res.json(await updateController(req.body));
  } catch (err) {
    if (!sendControlError(res, err)) throw err;
  }
}));

app.get('/api/departments', asyncHandler(async (req, res) => {
  const rows = await query(`
    SELECT d.DeptID, d.UpDeptID, d.DeptLevel, d.Deptcode, d.DeptName, d.DeptNote,
           (SELECT COUNT(*) FROM TEmployee e WHERE e.DeptID = d.DeptID) AS EmployeeCount,
           (SELECT COUNT(*) FROM TEmployee e WHERE e.DeptID = d.DeptID AND e.Deleted = 0) AS ActiveEmployeeCount
    FROM TDeptA d
    ORDER BY d.DeptID`);
  res.json({
    total: rows.length,
    rows: rows.map((r) => ({
      deptId: r.DeptID,
      upDeptId: r.UpDeptID,
      deptLevel: r.DeptLevel,
      deptCode: r.Deptcode || null,
      deptName: r.DeptName || '',
      note: r.DeptNote || null,
      employeeCount: r.EmployeeCount || 0,
      activeEmployeeCount: r.ActiveEmployeeCount || 0
    }))
  });
}));

app.get('/api/jobs', asyncHandler(async (req, res) => {
  const rows = await query(`
    SELECT j.JobID, j.JobCode, j.JobName, j.JobNote,
           (SELECT COUNT(*) FROM TEmployee e WHERE e.JobID = j.JobID) AS EmployeeCount,
           (SELECT COUNT(*) FROM TEmployee e WHERE e.JobID = j.JobID AND e.Deleted = 0) AS ActiveEmployeeCount
    FROM TJob j
    ORDER BY j.JobID`);
  res.json({
    total: rows.length,
    rows: rows.map((r) => ({
      jobId: r.JobID,
      jobCode: r.JobCode || null,
      jobName: r.JobName || '',
      note: r.JobNote || null,
      employeeCount: r.EmployeeCount || 0,
      activeEmployeeCount: r.ActiveEmployeeCount || 0
    }))
  });
}));

app.get('/api/access-groups', asyncHandler(async (req, res) => {
  const [groupRows, itemRows] = await Promise.all([
    query(`SELECT ACCESSID, AccessName, ACCESSNot, UpAccessID FROM TACCESS ORDER BY ACCESSID`),
    query(`
      SELECT i.AccessID, i.AreaID, i.ControlID, i.DoorID, i.DoorIndex, i.TzItem,
             i.AccessNID, i.Type, i.STDoor, i.Forgive,
             CASE WHEN i.ControlID IS NULL OR i.ControlID = 0 THEN d.ControlID ELSE i.ControlID END AS EffectiveControlID,
             COALESCE(c.Name, dc.Name) AS ControlName,
             d.DoorName AS DoorRawName
      FROM TAccessItems i
      LEFT JOIN TDoor d ON d.DoorID = i.DoorID
      LEFT JOIN TControl c ON c.ControlID = i.ControlID
      LEFT JOIN TControl dc ON dc.ControlID = d.ControlID
      ORDER BY i.AccessID, i.DoorID, i.ControlID`)
  ]);
  const groups = groupRows.map((r) => ({
    accessId: r.ACCESSID,
    accessName: r.AccessName || `权限组#${r.ACCESSID}`,
    note: r.ACCESSNot || null,
    upAccessId: r.UpAccessID === null || r.UpAccessID === undefined ? null : r.UpAccessID,
    items: []
  }));
  const byId = new Map(groups.map((g) => [g.accessId, g]));
  for (const r of itemRows) {
    let g = byId.get(r.AccessID);
    if (!g) {
      g = { accessId: r.AccessID, accessName: `权限组#${r.AccessID}`, note: null, upAccessId: null, items: [] };
      byId.set(r.AccessID, g);
      groups.push(g);
    }
    g.items.push({
      areaId: r.AreaID,
      controlId: r.EffectiveControlID === null || r.EffectiveControlID === undefined ? r.ControlID : r.EffectiveControlID,
      controlName: r.ControlName || null,
      doorId: r.DoorID,
      doorName: formatDoorName(r.DoorRawName, r.DoorID),
      doorIndex: r.DoorIndex,
      tzItem: r.TzItem,
      accessNid: r.AccessNID,
      type: r.Type,
      stdoor: r.STDoor || null,
      forgive: !!r.Forgive
    });
  }
  res.json({ totalGroups: groups.length, totalItems: itemRows.length, groups });
}));

app.get('/api/door-times', asyncHandler(async (req, res) => {
  const includeRaw = strParam(req, 'includeDeleted', 8);
  if (includeRaw && !['0', '1', 'true', 'false'].includes(includeRaw)) {
    throw HttpError(400, 'includeDeleted 参数无效（0/1/true/false）');
  }
  const includeDeleted = includeRaw === '1' || includeRaw === 'true';
  const rows = await query(`
    SELECT t.ID, t.ControlID, t.DoorID, t.Item, t.DoorTimeName, t.FrmTime, t.ToTime,
           t.Week1, t.Week2, t.Week3, t.Week4, t.Week5, t.Week6, t.Week7,
           t.Holiday, t.Indetify, t.Deleted, t.EndDate, t.PassBack, t.Month, t.[Group],
           d.DoorName AS DoorRawName,
           CASE WHEN t.ControlID IS NULL OR t.ControlID = 0 THEN d.ControlID ELSE t.ControlID END AS EffectiveControlID,
           COALESCE(c.Name, dc.Name) AS ControlName
    FROM TDoorTime t
    LEFT JOIN TDoor d ON d.DoorID = t.DoorID
    LEFT JOIN TControl c ON c.ControlID = t.ControlID
    LEFT JOIN TControl dc ON dc.ControlID = d.ControlID
    ${includeDeleted ? '' : 'WHERE t.Deleted = 0'}
    ORDER BY t.DoorID, t.Item, t.ID`);
  const mapped = rows.map((r) => ({
    id: r.ID,
    doorId: r.DoorID,
    doorName: formatDoorName(r.DoorRawName, r.DoorID),
    controlId: r.EffectiveControlID === null || r.EffectiveControlID === undefined ? r.ControlID : r.EffectiveControlID,
    controlName: r.ControlName || null,
    item: r.Item,
    name: r.DoorTimeName || null,
    frmTime: fmtTimeOfDay(r.FrmTime),
    toTime: fmtTimeOfDay(r.ToTime),
    weeks: [r.Week1, r.Week2, r.Week3, r.Week4, r.Week5, r.Week6, r.Week7].map((v) => !!v),
    holiday: !!r.Holiday,
    identify: r.Indetify,
    deleted: !!r.Deleted,
    endDate: fmtDate(r.EndDate),
    passBack: !!r.PassBack,
    month: r.Month,
    group: r.Group
  }));
  res.json({
    total: mapped.length,
    activeCount: mapped.filter((x) => !x.deleted).length,
    deletedCount: mapped.filter((x) => x.deleted).length,
    includeDeleted,
    rows: mapped
  });
}));

app.get('/api/holidays', asyncHandler(async (req, res) => {
  const rows = await query(`
    SELECT HolidayID, HolidayName, HolidayNote, FrmTime, ToTime, [Group], ISEnableKQ, ISEnableAC
    FROM THoliday
    ORDER BY FrmTime, HolidayID`);
  res.json({
    total: rows.length,
    rows: rows.map((r) => ({
      holidayId: r.HolidayID,
      name: r.HolidayName || '',
      note: r.HolidayNote || null,
      frmTime: fmtDateTime(r.FrmTime),
      toTime: fmtDateTime(r.ToTime),
      group: r.Group,
      enableKq: !!r.ISEnableKQ,
      enableAc: !!r.ISEnableAC
    }))
  });
}));

app.get('/api/alarms', asyncHandler(async (req, res) => {
  const paging = getPaging(req);
  const { whereSql, params } = buildAlarmFilter(req);

  const countRows = await query(`SELECT COUNT(*) AS total FROM TAlarm a ${whereSql}`, params);
  const total = (countRows[0] && countRows[0].total) || 0;
  const topN = paging.offset + paging.pageSize;
  const rows = await query(
    `SELECT TOP ${topN}
       a.EventID, a.EventTime, a.DoorID, a.ControlID, a.AlarmType, a.Modify,
       a.ArFormTime, a.PhotoFileName, a.Note,
       d.DoorName AS DoorRawName, c.Name AS ControlName, t.Event AS AlarmTypeName
     FROM TAlarm a
     LEFT JOIN TDoor d ON d.DoorID = a.DoorID
     LEFT JOIN TControl c ON c.ControlID = a.ControlID
     LEFT JOIN TEventType t ON t.EventID = a.AlarmType
     ${whereSql}
     ORDER BY a.EventID DESC`,
    params
  );
  const pageRows = rows.slice(paging.offset, paging.offset + paging.pageSize);
  res.json({
    page: paging.page,
    pageSize: paging.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / paging.pageSize)),
    rows: pageRows.map((r) => ({
      eventId: r.EventID,
      time: fmtDateTime(r.EventTime),
      doorId: r.DoorID,
      doorName: formatDoorName(r.DoorRawName, r.DoorID),
      controlId: r.ControlID,
      controlName: r.ControlName || (r.ControlID ? `控制器#${r.ControlID}` : null),
      alarmType: r.AlarmType,
      alarmTypeName: r.AlarmTypeName || `报警类型#${r.AlarmType}`,
      photo: r.PhotoFileName || null,
      note: r.Note || null,
      modify: r.Modify === null || r.Modify === undefined ? null : r.Modify,
      arFormTime: fmtDateTime(r.ArFormTime)
    }))
  });
}));

app.get('/api/reports/events', asyncHandler(async (req, res) => {
  const paging = getPaging(req);
  const { groupBy, group } = getReportGroup(req);
  const { whereSql, params } = buildEventFilter(req);
  const baseFrom = `
    FROM TEvent e
    LEFT JOIN TEmployee emp ON emp.EmployeeID = e.EmployeeID
    LEFT JOIN TDoor d ON d.DoorID = e.DoorID`;

  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM (SELECT ${group.countSelect} ${baseFrom} ${whereSql} GROUP BY ${group.groupExpr}) g`,
    params
  );
  const total = (countRows[0] && countRows[0].total) || 0;

  const topN = paging.offset + paging.pageSize;
  const rows = await query(
    `SELECT TOP ${topN}
       ${group.select}
     ${baseFrom}
     ${whereSql}
     GROUP BY ${group.groupExpr}
     ORDER BY ${group.orderBy}`,
    params
  );
  const pageRows = rows.slice(paging.offset, paging.offset + paging.pageSize);

  res.json({
    groupBy,
    groupLabel: group.label,
    page: paging.page,
    pageSize: paging.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / paging.pageSize)),
    rows: pageRows.map(group.map)
  });
}));

app.get('/api/reports/events.csv', asyncHandler(async (req, res) => {
  const { groupBy, group } = getReportGroup(req);
  const { whereSql, params } = buildEventFilter(req);
  const baseFrom = `
    FROM TEvent e
    LEFT JOIN TEmployee emp ON emp.EmployeeID = e.EmployeeID
    LEFT JOIN TDoor d ON d.DoorID = e.DoorID`;
  const rows = await query(
    `SELECT TOP ${EXPORT_MAX_ROWS + 1}
       ${group.select}
     ${baseFrom}
     ${whereSql}
     GROUP BY ${group.groupExpr}
     ORDER BY ${group.orderBy}`,
    params
  );
  const truncated = rows.length > EXPORT_MAX_ROWS;
  const list = truncated ? rows.slice(0, EXPORT_MAX_ROWS) : rows;
  const lines = [group.csvHeader.map(csvCell).join(',')];
  for (const raw of list) {
    lines.push(group.csvRow(group.map(raw)).map(csvCell).join(','));
  }
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="reports_${groupBy}_${stamp}.csv"`);
  res.setHeader('X-Export-Rows', String(list.length));
  res.setHeader('X-Export-Truncated', truncated ? 'true' : 'false');
  res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
}));

app.post('/api/employees', asyncHandler(async (req, res) => {
  const result = await createEmployee(req.body);
  res.status(201).json({ ok: true, ...result });
}));

app.delete('/api/employees/:id', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '员工ID');
  const result = await deleteEmployeeById(id);
  res.json({ ok: true, ...result });
}));

app.put('/api/employees/:id', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '员工ID');
  const result = await updateEmployee(id, req.body);
  res.json({ ok: true, ...result });
}));

app.post('/api/employees/:id/status', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '员工ID');
  const result = await setEmployeeEnabled(id, req.body);
  res.json({ ok: true, ...result });
}));

app.post('/api/employees/:id/blacklist', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '员工ID');
  const result = await setEmployeeBlacklist(id, req.body);
  res.json({ ok: true, ...result });
}));

app.put('/api/employees/:id/card', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '员工ID');
  const result = await updateEmployeeCard(id, req.body);
  res.json({ ok: true, ...result });
}));

app.delete('/api/employees/:id/card', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '员工ID');
  const result = await unbindEmployeeCard(id);
  res.json({ ok: true, ...result });
}));

app.post('/api/departments', asyncHandler(async (req, res) => {
  const result = await createDepartment(req.body);
  res.status(201).json({ ok: true, ...result });
}));

app.put('/api/departments/:id', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '部门ID');
  const result = await updateDepartment(id, req.body);
  res.json({ ok: true, ...result });
}));

app.delete('/api/departments/:id', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '部门ID');
  const result = await deleteDepartment(id);
  res.json({ ok: true, ...result });
}));

app.post('/api/jobs', asyncHandler(async (req, res) => {
  const result = await createJob(req.body);
  res.status(201).json({ ok: true, ...result });
}));

app.put('/api/jobs/:id', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '职位ID');
  const result = await updateJob(id, req.body);
  res.json({ ok: true, ...result });
}));

app.delete('/api/jobs/:id', asyncHandler(async (req, res) => {
  const id = parsePathId(req.params.id, '职位ID');
  const result = await deleteJob(id);
  res.json({ ok: true, ...result });
}));

app.use('/api', (req, res) => {
  res.status(404).json({ error: '接口不存在' });
});

const http4xxLogState = { windowStart: 0, count: 0 };
function allowHttp4xxLog() {
  const now = Date.now();
  if (now - http4xxLogState.windowStart >= 60000) {
    http4xxLogState.windowStart = now;
    http4xxLogState.count = 0;
  }
  if (http4xxLogState.count >= LOG_HTTP_4XX_PER_MINUTE) return false;
  http4xxLogState.count += 1;
  return true;
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  const method = req.method;
  const url = req.originalUrl || req.url || '';
  const elapsedMs = typeof req._startedAt === 'number' ? Date.now() - req._startedAt : undefined;
  const reqIdHeader = req.headers && req.headers['x-request-id'];
  const requestId = typeof reqIdHeader === 'string' && reqIdHeader.trim() !== ''
    ? reqIdHeader.trim().slice(0, 100)
    : undefined;
  if (status >= 500) {
    console.error(`[access-control] 请求失败 ${method} ${url}: ${err.message}`);
    try {
      errorLog.log({
        level: 'error',
        source: 'http',
        message: err.message || '请求处理失败',
        stack: err.stack,
        requestId,
        // 不记录请求体，避免密码等字段进入日志；query 由 error-log 递归脱敏。
        context: { method, url, status, elapsedMs, query: req.query || {} }
      });
    } catch (logErr) { /* 日志失败不影响错误响应 */ }
  } else if (LOG_HTTP_4XX && allowHttp4xxLog()) {
    try {
      errorLog.log({
        level: 'warn',
        source: 'http',
        message: err.message || '请求失败',
        stack: err.stack,
        requestId,
        context: { method, url, status, elapsedMs, query: req.query || {} }
      });
    } catch (logErr) { /* 日志失败不影响错误响应 */ }
  }
  res.status(status).json({
    error: status >= 500 && !err.expose ? '查询失败，请检查服务日志或数据库连接' : err.message
  });
}

app.use(errorHandler);
app.errorMiddleware = errorHandler;
app.resetClientErrorRateLimit = () => { clientErrorRate.clear(); };

const HOST = (config.server && config.server.host) || '127.0.0.1';
const PORT = Number(config.server && config.server.port) || 8099;

let server = null;
if (require.main === module) {
  errorLog.installProcessHandlers();
  server = app.listen(PORT, HOST, () => {
    console.log(`[access-control] 只读门禁查询服务已启动: http://${HOST}:${PORT}  (DB ${dbInfo.server}:${dbInfo.port}/${dbInfo.database})`);
  });
  const shutdown = () => {
    if (server) server.close();
    closePool().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = app;
