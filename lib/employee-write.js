'use strict';

// 人员新增/删除白名单写入模块。
// 只包含固定的参数化 SQL；通用查询仍走 lib/db.js 的只读 query()。
const { sql, withTransaction } = require('./db');

const OPERATOR = 'admin';
const ACCESS_ID_DEFAULT = 1;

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

function defaultEndDate(regDate) {
  return new Date(Date.UTC(
    regDate.getUTCFullYear() + 10,
    regDate.getUTCMonth(),
    regDate.getUTCDate() - 3,
    23, 59, 59
  ));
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

async function createEmployee(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, '请求体必须是 JSON 对象');
  }

  const employeeName = readString(body, 'employeeName', '姓名', { maxLen: 50, required: true });
  let employeeCode = readString(body, 'employeeCode', '工号', { maxLen: 50 });
  const cardNo = readString(body, 'cardNo', '卡号', { maxLen: 50 });
  const note = readString(body, 'note', '备注', { maxLen: 50 });
  const deptIdInput = readOptionalInt(body, 'deptId', '部门ID', { min: 0, max: 2147483647 });
  const deptId = deptIdInput === null ? 0 : deptIdInput;

  const regDate = body.regDate ? parseInputDate(String(body.regDate).trim(), '登记日期') : todayUtcMidnight();
  const endDate = body.endDate ? atEndOfDay(parseInputDate(String(body.endDate).trim(), '有效期至')) : defaultEndDate(regDate);
  if (endDate.getTime() <= regDate.getTime()) {
    throw fail(400, '有效期至必须晚于登记日期');
  }

  return withTransaction(async (transaction) => {
    let deptName = '';
    if (deptId > 0) {
      const r = transaction.request();
      r.input('deptId', sql.Int, deptId);
      const rows = (await r.query('SELECT DeptID, DeptName FROM TDeptA WHERE DeptID = @deptId')).recordset || [];
      if (!rows.length) throw fail(400, `部门不存在（DeptID=${deptId}）`);
      deptName = rows[0].DeptName || '';
    }

    if (employeeCode) {
      const r = transaction.request();
      r.input('employeeCode', sql.NVarChar(50), employeeCode);
      const rows = (await r.query(`
        SELECT TOP 1 EmployeeID, EmployeeName
        FROM TEmployee
        WHERE EmployeeCode = @employeeCode AND EmployeeCode <> ''`)).recordset || [];
      if (rows.length) {
        throw fail(409, `工号 ${employeeCode} 已存在（EmployeeID=${rows[0].EmployeeID}，姓名 ${rows[0].EmployeeName || '—'}）`);
      }
    } else {
      const r = transaction.request();
      const rows = (await r.query(`
        SELECT ISNULL(MAX(CAST(EmployeeCode AS int)), 0) AS maxNum
        FROM TEmployee
        WHERE EmployeeCode IS NOT NULL AND EmployeeCode <> ''
          AND EmployeeCode NOT LIKE '%[^0-9]%'`)).recordset || [];
      const maxNum = (rows[0] && rows[0].maxNum) || 0;
      employeeCode = String(maxNum + 1);
    }

    if (cardNo) {
      const r = transaction.request();
      r.input('cardNo', sql.NVarChar(50), cardNo);
      const rows = (await r.query(`
        SELECT TOP 1 EmployeeID, EmployeeName, EmployeeCode
        FROM TEmployee
        WHERE CardNo = @cardNo`)).recordset || [];
      if (rows.length) {
        throw fail(409, `卡号 ${cardNo} 已被占用（EmployeeID=${rows[0].EmployeeID}，工号 ${rows[0].EmployeeCode || '—'}，姓名 ${rows[0].EmployeeName || '—'}）`);
      }
    }

    // 旧软件删除时保留空白行（Deleted=1），新增时复用该行并沿用原 EmployeeID。
    const slotReq = transaction.request();
    const slots = (await slotReq.query(`
      SELECT TOP 1 EmployeeID
      FROM TEmployee WITH (UPDLOCK, HOLDLOCK)
      WHERE Deleted = 1 AND EmployeeCode = '' AND EmployeeName = ''
      ORDER BY EmployeeID`)).recordset || [];

    let employeeId;
    let reused = false;
    if (slots.length) {
      employeeId = slots[0].EmployeeID;
      reused = true;
      const upd = transaction.request();
      upd.input('employeeId', sql.Int, employeeId);
      upd.input('employeeCode', sql.NVarChar(50), employeeCode);
      upd.input('employeeName', sql.NVarChar(50), employeeName);
      upd.input('cardNo', sql.NVarChar(50), cardNo);
      upd.input('deptId', sql.Int, deptId);
      upd.input('regDate', sql.DateTime, regDate);
      upd.input('endDate', sql.DateTime, endDate);
      upd.input('note', sql.NVarChar(50), note);
      await upd.query(`
        UPDATE TEmployee SET
          EmployeeCode = @employeeCode,
          EmployeeName = @employeeName,
          CardNo = @cardNo,
          pin = N'',
          EmpEnable = 1,
          Sex = 0,
          Birthday = @regDate,
          JobID = 0,
          DeptID = @deptId,
          RegDate = @regDate,
          EndDate = @endDate,
          ACCESSID = ${ACCESS_ID_DEFAULT},
          Deleted = 0,
          [Leave] = 0,
          BeKQ = 1,
          MapVisible = 1,
          ShowCardNo = 1,
          Note1 = @note,
          Status = NULL,
          isBlackCard = 0,
          EmpID = NULL,
          isVisitor = 0,
          EmpStrategyID = 0,
          TimeStamp = GETDATE()
        WHERE EmployeeID = @employeeId`);
    } else {
      const ins = transaction.request();
      ins.input('employeeCode', sql.NVarChar(50), employeeCode);
      ins.input('employeeName', sql.NVarChar(50), employeeName);
      ins.input('cardNo', sql.NVarChar(50), cardNo);
      ins.input('deptId', sql.Int, deptId);
      ins.input('regDate', sql.DateTime, regDate);
      ins.input('endDate', sql.DateTime, endDate);
      ins.input('note', sql.NVarChar(50), note);
      const result = await ins.query(`
        INSERT INTO TEmployee (
          EmployeeCode, EmployeeName, CardNo, pin, EmpEnable, Sex, Birthday, JobID, DeptID,
          RegDate, EndDate, ACCESSID, Deleted, [Leave], BeKQ, MapVisible, ShowCardNo,
          Note1, Status, isBlackCard, EmpID, isVisitor, EmpStrategyID, TimeStamp
        ) VALUES (
          @employeeCode, @employeeName, @cardNo, N'', 1, 0, @regDate, 0, @deptId,
          @regDate, @endDate, ${ACCESS_ID_DEFAULT}, 0, 0, 1, 1, 1,
          @note, NULL, 0, NULL, 0, 0, GETDATE()
        );
        SELECT SCOPE_IDENTITY() AS EmployeeID;`);
      const idRows = result.recordset || [];
      if (!idRows.length || !idRows[0].EmployeeID) {
        throw fail(500, '新增员工失败：未能获取新建 EmployeeID');
      }
      employeeId = idRows[0].EmployeeID;
    }

    const msg = `\r\n工号: ${employeeCode}\r\n姓名: ${employeeName}\r\n卡号: ${cardNo}\r\n` +
      `Deleted: False\r\n取消注销: True\r\nSex: 男\r\nBirthday: ${fmtDate(regDate)}\r\n` +
      `RegDate: ${fmtDate(regDate)}\r\nEndDate: ${fmtDateTime(endDate)}\r\n` +
      `BeKQ: True\r\n职位: \r\n部门: ${deptName}\r\nAccess: All Access\r\n`;
    await insertLog(transaction, 'Employee', msg);

    console.log(`[access-control] 新增员工 EmployeeID=${employeeId} 工号=${employeeCode} 姓名=${employeeName}${reused ? '（复用软删空行）' : ''}`);

    return {
      employeeId,
      employeeCode,
      employeeName,
      cardNo: cardNo || null,
      deptId,
      regDate: fmtDate(regDate),
      endDate: fmtDate(endDate),
      note: note || null,
      reusedDeletedRow: reused,
      mode: reused ? 'reuse-soft-deleted-row' : 'insert',
      log: '已写入 TLog（Event=Employee）'
    };
  });
}

async function deleteEmployeeById(employeeId) {
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
    throw fail(400, '员工ID 必须是正整数');
  }

  return withTransaction(async (transaction) => {
    const find = transaction.request();
    find.input('employeeId', sql.Int, employeeId);
    const rows = (await find.query(`
      SELECT TOP 1
        e.EmployeeID, e.EmployeeCode, e.EmployeeName, e.CardNo, e.DeptID,
        e.EmpEnable, e.Deleted, e.[Leave], e.Sex, e.Birthday, e.RegDate, e.EndDate,
        e.BeKQ, e.Status, e.ACCESSID,
        d.DeptName, a.AccessName
      FROM TEmployee e WITH (UPDLOCK, HOLDLOCK)
      LEFT JOIN TDeptA d ON d.DeptID = e.DeptID
      LEFT JOIN TACCESS a ON a.ACCESSID = e.ACCESSID
      WHERE e.EmployeeID = @employeeId`)).recordset || [];
    if (!rows.length) {
      throw fail(404, `员工不存在（EmployeeID=${employeeId}）`);
    }
    const row = rows[0];
    if (row.Deleted) {
      throw fail(409, `员工 EmployeeID=${employeeId} 已是删除状态，无需重复删除`);
    }

    const before = {
      employeeCode: row.EmployeeCode || '',
      employeeName: row.EmployeeName || '',
      cardNo: row.CardNo || '',
      deptName: row.DeptName || '',
      accessName: row.AccessName || 'All Access'
    };

    const upd = transaction.request();
    upd.input('employeeId', sql.Int, employeeId);
    await upd.query(`
      UPDATE TEmployee SET
        Deleted = 1,
        EmpEnable = 0,
        EmployeeCode = N'',
        EmployeeName = N'',
        CardNo = N'',
        pin = N'',
        Birthday = NULL,
        JobID = 0,
        DeptID = 0,
        [Leave] = 0,
        LeaveDate = NULL,
        Note1 = N'',
        Status = NULL,
        TimeStamp = GETDATE()
      WHERE EmployeeID = @employeeId AND Deleted = 0`);

    const oldCard = before.cardNo || '0';
    const employeeLog = `删除\r\n工号: ${before.employeeCode}\r\n姓名: ${before.employeeName}\r\n卡号: ${oldCard}\r\n` +
      `Deleted: False\r\n取消注销: False\r\nSex: ${row.Sex ? '男' : '女'}\r\nBirthday: ${fmtDate(row.Birthday)}\r\n` +
      `RegDate: ${fmtDate(row.RegDate)}\r\nEndDate: ${fmtDateTime(row.EndDate)}\r\n` +
      `BeKQ: ${boolText(row.BeKQ)}\r\n职位: \r\n部门: ${before.deptName}\r\nAccess: ${before.accessName}\r\n`;
    await insertLog(transaction, 'Employee', employeeLog);
    const briefLog = `工号:${before.employeeCode} \r\n姓名:${before.employeeName} \r\n卡号:${oldCard} \r\n注销:是`;
    await insertLog(transaction, '删除', briefLog);

    console.log(`[access-control] 软删除员工 EmployeeID=${employeeId} 工号=${before.employeeCode} 姓名=${before.employeeName} 卡号=${oldCard}`);

    return {
      employeeId,
      mode: 'soft-delete',
      softDeleted: true,
      physicalDelete: false,
      before,
      changes: {
        Deleted: 1,
        EmpEnable: 0,
        EmployeeCode: "''",
        EmployeeName: "''",
        CardNo: "''",
        pin: "''",
        Birthday: null,
        JobID: 0,
        DeptID: 0,
        Leave: 0,
        LeaveDate: null,
        Note1: "''",
        Status: null,
        TimeStamp: 'GETDATE()'
      },
      logs: ['TLog(Event=Employee, 删除)', 'TLog(Event=删除, 注销:是)'],
      message: `已按旧软件语义软删除员工 #${employeeId}（工号 ${before.employeeCode}，姓名 ${before.employeeName}，卡号 ${before.cardNo || '无'}）：` +
        'TEmployee 置 Deleted=1、EmpEnable=0，清空工号/姓名/卡号/部门/备注等并刷新 TimeStamp。' +
        '未物理删除（TEmployee 上存在 EmployeeDelete DELETE 触发器会 ROLLBACK，旧软件亦为软删并复用空白行），已写入 2 条 TLog 记录。'
    };
  });
}

module.exports = { createEmployee, deleteEmployeeById };
