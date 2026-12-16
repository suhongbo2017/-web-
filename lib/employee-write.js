'use strict';

// 人员新增/删除白名单写入模块。
// 只包含固定的参数化 SQL；通用查询仍走 lib/db.js 的只读 query()。
const { sql, query, withTransaction } = require('./db');
const { cardNoValidationError } = require('./card-no');
const {
  fail,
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
  boolText,
  insertLog
} = require('./write-utils');

const ACCESS_ID_DEFAULT = 1;
const DEFAULT_DEPT_NAME = '金恒晟科技';

function assertValidCardNo(cardNo) {
  const message = cardNoValidationError(cardNo);
  if (message) throw fail(400, message);
}

// 现有工号多为 5 位数字，库内也可能存在超出 SQL int 范围的纯数字串（如 10 位卡号误填）。
// 仅统计可安全转换为 int 的纯数字工号（最多 9 位），避免 CAST 溢出，语义保持“最大数字工号 + 1”。
const NEXT_EMPLOYEE_CODE_BASE_SQL = `
  SELECT ISNULL(MAX(CAST(EmployeeCode AS int)), 0) AS maxNum
  FROM TEmployee
  WHERE EmployeeCode IS NOT NULL AND EmployeeCode <> ''
    AND EmployeeCode NOT LIKE '%[^0-9]%'
    AND LEN(EmployeeCode) <= 9`;

async function getNextEmployeeCode() {
  const rows = await query(NEXT_EMPLOYEE_CODE_BASE_SQL);
  const maxNum = (rows[0] && rows[0].maxNum) || 0;
  return String(maxNum + 1);
}

async function createEmployee(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, '请求体必须是 JSON 对象');
  }

  const employeeName = readString(body, 'employeeName', '姓名', { maxLen: 50 });
  let employeeCode = readString(body, 'employeeCode', '工号', { maxLen: 50 });
  const cardNo = readString(body, 'cardNo', '卡号', { maxLen: 50 });
  assertValidCardNo(cardNo);
  const note = readString(body, 'note', '备注', { maxLen: 50 });
  const deptIdInput = readOptionalInt(body, 'deptId', '部门ID', { min: 0, max: 2147483647 });

  const regDate = body.regDate ? parseInputDate(String(body.regDate).trim(), '登记日期') : todayUtcMidnight();
  const endDate = body.endDate ? atEndOfDay(parseInputDate(String(body.endDate).trim(), '有效期至')) : defaultEndDate(regDate);
  if (endDate.getTime() <= regDate.getTime()) {
    throw fail(400, '有效期至必须晚于登记日期');
  }

  return withTransaction(async (transaction) => {
    let deptId = deptIdInput;
    let deptName = '';
    if (deptId === null) {
      // 未传 / null / 空串：按名称查默认部门，不硬编码 DeptID。
      const r = transaction.request();
      r.input('deptName', sql.NVarChar(50), DEFAULT_DEPT_NAME);
      const rows = (await r.query(
        'SELECT TOP 1 DeptID, DeptName FROM TDeptA WHERE DeptName = @deptName ORDER BY DeptID'
      )).recordset || [];
      if (!rows.length) {
        throw fail(400, `默认部门「${DEFAULT_DEPT_NAME}」不存在，请先维护部门字典或显式传 deptId=0（未分配）`);
      }
      deptId = rows[0].DeptID;
      deptName = rows[0].DeptName || DEFAULT_DEPT_NAME;
    } else if (deptId > 0) {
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
        FROM TEmployee WITH (UPDLOCK, HOLDLOCK)
        WHERE EmployeeCode IS NOT NULL AND EmployeeCode <> ''
          AND EmployeeCode NOT LIKE '%[^0-9]%'
          AND LEN(EmployeeCode) <= 9`)).recordset || [];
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
      deptName: deptName || null,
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
        isBlackCard = 0,
        TimeStamp = GETDATE()
      WHERE EmployeeID = @employeeId AND Deleted = 0`);

    const oldCard = before.cardNo || '0';
    const employeeLog = `删除\r\n工号: ${before.employeeCode}\r\n姓名: ${before.employeeName}\r\n卡号: ${oldCard}\r\n` +
      `Deleted: False\r\n取消注销: False\r\nSex: ${row.Sex ? '女' : '男'}\r\nBirthday: ${fmtDate(row.Birthday)}\r\n` +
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
        isBlackCard: 0,
        TimeStamp: 'GETDATE()'
      },
      logs: ['TLog(Event=Employee, 删除)', 'TLog(Event=删除, 注销:是)'],
      message: `已按旧软件语义软删除员工 #${employeeId}（工号 ${before.employeeCode}，姓名 ${before.employeeName}，卡号 ${before.cardNo || '无'}）：` +
        'TEmployee 置 Deleted=1、EmpEnable=0，清空工号/姓名/卡号/部门/备注等并刷新 TimeStamp。' +
        '未物理删除（TEmployee 上存在 EmployeeDelete DELETE 触发器会 ROLLBACK，旧软件亦为软删并复用空白行），已写入 2 条 TLog 记录。'
    };
  });
}

function readSexField(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'sex') || body.sex === undefined) return undefined;
  const raw = body.sex;
  if (raw === 0 || raw === 1) return raw;
  if (typeof raw === 'string' && /^[01]$/.test(raw.trim())) return Number(raw.trim());
  throw fail(400, '性别必须是 0（男）或 1（女）');
}

function readBirthdayField(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'birthday') || body.birthday === undefined) return undefined;
  const raw = body.birthday;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw fail(400, '出生日期必须是 YYYY-MM-DD 字符串');
  return parseInputDate(raw.trim(), '出生日期');
}

function readEndDateField(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'endDate') || body.endDate === undefined) return undefined;
  const raw = body.endDate;
  if (raw === null || raw === '') throw fail(400, '有效期至不能为空');
  if (typeof raw !== 'string') throw fail(400, '有效期至必须是 YYYY-MM-DD 字符串');
  return atEndOfDay(parseInputDate(raw.trim(), '有效期至'));
}

async function loadEmployeeForWrite(transaction, employeeId) {
  const req = transaction.request();
  req.input('employeeId', sql.Int, employeeId);
  const rows = (await req.query(`
    SELECT TOP 1
      e.EmployeeID, e.EmployeeCode, e.EmployeeName, e.CardNo, e.DeptID, e.JobID,
      e.EmpEnable, e.Sex, e.Birthday, e.RegDate, e.EndDate, e.Deleted, e.isBlackCard, e.Note1,
      d.DeptName, j.JobName
    FROM TEmployee e WITH (UPDLOCK, HOLDLOCK)
    LEFT JOIN TDeptA d ON d.DeptID = e.DeptID
    LEFT JOIN TJob j ON j.JobID = e.JobID
    WHERE e.EmployeeID = @employeeId`)).recordset || [];
  if (!rows.length) throw fail(404, `员工不存在（EmployeeID=${employeeId}）`);
  const row = rows[0];
  if (row.Deleted) throw fail(409, `员工 EmployeeID=${employeeId} 已删除，不能修改`);
  return row;
}

async function assertUniqueEmployeeCode(transaction, employeeCode, employeeId) {
  if (!employeeCode) return;
  const req = transaction.request();
  req.input('employeeCode', sql.NVarChar(50), employeeCode);
  req.input('employeeId', sql.Int, employeeId);
  const rows = (await req.query(`
    SELECT TOP 1 EmployeeID, EmployeeName
    FROM TEmployee
    WHERE EmployeeCode = @employeeCode AND EmployeeCode <> '' AND EmployeeID <> @employeeId`)).recordset || [];
  if (rows.length) {
    throw fail(409, `工号 ${employeeCode} 已存在（EmployeeID=${rows[0].EmployeeID}，姓名 ${rows[0].EmployeeName || '—'}）`);
  }
}

async function assertUniqueCardNo(transaction, cardNo, employeeId) {
  if (!cardNo) return;
  const req = transaction.request();
  req.input('cardNo', sql.NVarChar(50), cardNo);
  req.input('employeeId', sql.Int, employeeId);
  const rows = (await req.query(`
    SELECT TOP 1 EmployeeID, EmployeeName, EmployeeCode
    FROM TEmployee
    WHERE CardNo = @cardNo AND CardNo <> '' AND EmployeeID <> @employeeId`)).recordset || [];
  if (rows.length) {
    throw fail(409, `卡号 ${cardNo} 已被占用（EmployeeID=${rows[0].EmployeeID}，工号 ${rows[0].EmployeeCode || '—'}，姓名 ${rows[0].EmployeeName || '—'}）`);
  }
}

async function updateEmployee(employeeId, body) {
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
    throw fail(400, '员工ID 必须是正整数');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, '请求体必须是 JSON 对象');
  }

  return withTransaction(async (transaction) => {
    const row = await loadEmployeeForWrite(transaction, employeeId);

    const nameInput = readClearableString(body, 'employeeName', '姓名', { maxLen: 50 });
    const codeInput = readClearableString(body, 'employeeCode', '工号', { maxLen: 50 });
    const cardInput = readClearableString(body, 'cardNo', '卡号', { maxLen: 50 });
    const noteInput = readClearableString(body, 'note', '备注', { maxLen: 50 });
    const deptInput = readIdField(body, 'deptId', '部门ID');
    const jobInput = readIdField(body, 'jobId', '职位ID');
    const sexInput = readSexField(body);
    const birthdayInput = readBirthdayField(body);
    const endDateInput = readEndDateField(body);

    const newName = nameInput === undefined ? (row.EmployeeName || '') : nameInput;
    const newCode = codeInput === undefined ? (row.EmployeeCode || '') : codeInput;
    const newCard = cardInput === undefined ? (row.CardNo || '') : cardInput;
    const newNote = noteInput === undefined ? (row.Note1 || '') : noteInput;
    const newDeptId = deptInput === undefined ? (row.DeptID === null || row.DeptID === undefined ? 0 : row.DeptID) : deptInput;
    const newJobId = jobInput === undefined ? (row.JobID === null || row.JobID === undefined ? 0 : row.JobID) : jobInput;
    const newSex = sexInput === undefined ? (row.Sex ? 1 : 0) : sexInput;
    let newBirthday = birthdayInput === undefined ? row.Birthday : birthdayInput;
    let newEndDate = endDateInput === undefined ? row.EndDate : endDateInput;
    // 仅改日期时沿用库内原时间部分，避免仅编辑其他字段时意外改写历史时间值
    if (newBirthday && row.Birthday && fmtDate(newBirthday) === fmtDate(row.Birthday)) {
      newBirthday = row.Birthday;
    }
    if (newEndDate && row.EndDate && fmtDate(newEndDate) === fmtDate(row.EndDate)) {
      newEndDate = row.EndDate;
    }

    if (!newCode) throw fail(400, '工号不能为空');
    if (!newEndDate) throw fail(400, '有效期至不能为空');
    if (row.RegDate && newEndDate.getTime() <= row.RegDate.getTime()) {
      throw fail(400, '有效期至不能早于或等于登记日期');
    }

    if ((row.EmployeeCode || '') !== newCode) {
      await assertUniqueEmployeeCode(transaction, newCode, employeeId);
    }
    if ((row.CardNo || '') !== newCard) {
      // 仅卡号变化时校验范围：历史 CardNo > 16777215 的员工只改姓名/部门等字段时不被阻塞。
      assertValidCardNo(newCard);
      await assertUniqueCardNo(transaction, newCard, employeeId);
    }

    let newDeptName = '';
    if (newDeptId > 0) {
      const req = transaction.request();
      req.input('deptId', sql.Int, newDeptId);
      const rows = (await req.query('SELECT DeptID, DeptName FROM TDeptA WHERE DeptID = @deptId')).recordset || [];
      if (!rows.length) throw fail(400, `部门不存在（DeptID=${newDeptId}）`);
      newDeptName = rows[0].DeptName || '';
    }
    let newJobName = '';
    if (newJobId > 0) {
      const req = transaction.request();
      req.input('jobId', sql.Int, newJobId);
      const rows = (await req.query('SELECT JobID, JobName FROM TJob WHERE JobID = @jobId')).recordset || [];
      if (!rows.length) throw fail(400, `职位不存在（JobID=${newJobId}）`);
      newJobName = rows[0].JobName || '';
    }

    const oldDeptId = row.DeptID === null || row.DeptID === undefined ? 0 : row.DeptID;
    const oldJobId = row.JobID === null || row.JobID === undefined ? 0 : row.JobID;
    const oldDeptName = row.DeptName || '';
    const oldJobName = row.JobName || '';
    const oldCard = row.CardNo || '';
    const oldNote = row.Note1 || '';
    const oldSex = row.Sex ? 1 : 0;
    const oldBirthday = row.Birthday;
    const oldEndDate = row.EndDate;

    const changedFields = [];
    const diffLines = [];
    if ((row.EmployeeCode || '') !== newCode) {
      changedFields.push('employeeCode');
      diffLines.push(`工号: ${row.EmployeeCode || ''} -> ${newCode}`);
    } else {
      diffLines.push(`工号: ${newCode}`);
    }
    if ((row.EmployeeName || '') !== newName) {
      changedFields.push('employeeName');
      diffLines.push(`姓名: ${row.EmployeeName || ''} -> ${newName}`);
    } else {
      diffLines.push(`姓名: ${newName}`);
    }
    if (oldCard !== newCard) {
      changedFields.push('cardNo');
      diffLines.push(`卡号: ${oldCard} -> ${newCard}`);
    }
    if (oldSex !== newSex) {
      changedFields.push('sex');
      diffLines.push(`Sex: ${oldSex ? '女' : '男'} -> ${newSex ? '女' : '男'}`);
    }
    if (fmtDate(oldBirthday) !== fmtDate(newBirthday)) {
      changedFields.push('birthday');
      diffLines.push(`Birthday: ${fmtDate(oldBirthday)} -> ${fmtDate(newBirthday)}`);
    }
    if (fmtDateTime(oldEndDate) !== fmtDateTime(newEndDate)) {
      changedFields.push('endDate');
      diffLines.push(`EndDate: ${fmtDateTime(oldEndDate)} -> ${fmtDateTime(newEndDate)}`);
    }
    if (oldDeptId !== newDeptId) {
      changedFields.push('deptId');
      diffLines.push(`部门: ${oldDeptName} -> ${newDeptName}`);
    }
    if (oldJobId !== newJobId) {
      changedFields.push('jobId');
      diffLines.push(`职位: ${oldJobName} -> ${newJobName}`);
    }
    if (oldNote !== newNote) {
      changedFields.push('note');
      diffLines.push(`备注: ${oldNote} -> ${newNote}`);
    }

    if (!changedFields.length) {
      return {
        employeeId,
        changed: false,
        changedFields: [],
        message: '未检测到字段变化，未写入数据库',
        log: null
      };
    }

    const upd = transaction.request();
    upd.input('employeeId', sql.Int, employeeId);
    upd.input('employeeCode', sql.NVarChar(50), newCode);
    upd.input('employeeName', sql.NVarChar(50), newName);
    upd.input('cardNo', sql.NVarChar(50), newCard);
    upd.input('deptId', sql.Int, newDeptId);
    upd.input('jobId', sql.Int, newJobId);
    upd.input('sex', sql.Bit, newSex === 1);
    if (newBirthday) upd.input('birthday', sql.DateTime, newBirthday);
    else upd.input('birthday', sql.DateTime, null);
    upd.input('endDate', sql.DateTime, newEndDate);
    upd.input('note', sql.NVarChar(50), newNote);
    const result = await upd.query(`
      UPDATE TEmployee SET
        EmployeeCode = @employeeCode,
        EmployeeName = @employeeName,
        CardNo = @cardNo,
        DeptID = @deptId,
        JobID = @jobId,
        Sex = @sex,
        Birthday = @birthday,
        EndDate = @endDate,
        Note1 = @note,
        TimeStamp = GETDATE()
      WHERE EmployeeID = @employeeId AND Deleted = 0`);
    if (!result.rowsAffected || !result.rowsAffected[0]) {
      throw fail(409, `员工 EmployeeID=${employeeId} 更新失败（可能已删除）`);
    }

    await insertLog(transaction, '编辑人员资料', diffLines.join('\r\n') + '\r\n');
    console.log(`[access-control] 编辑员工 EmployeeID=${employeeId} 字段=${changedFields.join(',')}`);

    return {
      employeeId,
      changed: true,
      changedFields,
      employeeCode: newCode,
      employeeName: newName,
      cardNo: newCard || null,
      deptId: newDeptId,
      deptName: newDeptName || (newDeptId ? `部门#${newDeptId}` : '未分配'),
      jobId: newJobId,
      jobName: newJobName || null,
      sex: newSex,
      sexText: newSex ? '女' : '男',
      birthday: fmtDate(newBirthday) || null,
      endDate: fmtDate(newEndDate),
      note: newNote || null,
      log: '已写入 TLog（Event=编辑人员资料）',
      message: `已更新员工 #${employeeId}（工号 ${newCode}，姓名 ${newName}）`
    };
  });
}

async function setEmployeeEnabled(employeeId, body) {
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
    throw fail(400, '员工ID 必须是正整数');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, '请求体必须是 JSON 对象');
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'enabled')) {
    throw fail(400, '缺少 enabled 字段');
  }
  const enabled = readBoolField(body, 'enabled', 'enabled');

  return withTransaction(async (transaction) => {
    const row = await loadEmployeeForWrite(transaction, employeeId);
    const current = !!row.EmpEnable;
    if (current === enabled) {
      throw fail(409, `员工 EmployeeID=${employeeId} 已处于${enabled ? '启用' : '停用'}状态`);
    }

    const upd = transaction.request();
    upd.input('employeeId', sql.Int, employeeId);
    upd.input('enabled', sql.Bit, enabled);
    const result = await upd.query(`
      UPDATE TEmployee SET EmpEnable = @enabled, TimeStamp = GETDATE()
      WHERE EmployeeID = @employeeId AND Deleted = 0`);
    if (!result.rowsAffected || !result.rowsAffected[0]) {
      throw fail(409, `员工 EmployeeID=${employeeId} 更新失败（可能已删除）`);
    }

    const eventName = enabled ? '取消注销' : '注销';
    const msg = `工号: ${row.EmployeeCode || ''}\r\n姓名: ${row.EmployeeName || ''}\r\n` +
      `取消注销: ${boolText(current)} -> ${boolText(enabled)}\r\n`;
    await insertLog(transaction, eventName, msg);
    console.log(`[access-control] ${enabled ? '启用' : '停用'}员工 EmployeeID=${employeeId} 工号=${row.EmployeeCode || ''}`);

    return {
      employeeId,
      enabled,
      previousEnabled: current,
      log: `已写入 TLog（Event=${eventName}）`,
      message: `员工 #${employeeId}（${row.EmployeeName || ''}）已${enabled ? '启用' : '停用'}（EmpEnable=${enabled ? 1 : 0}）`
    };
  });
}

async function setEmployeeBlacklist(employeeId, body) {
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
    throw fail(400, '员工ID 必须是正整数');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, '请求体必须是 JSON 对象');
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'blacklisted')) {
    throw fail(400, '缺少 blacklisted 字段');
  }
  const blacklisted = readBoolField(body, 'blacklisted', 'blacklisted');

  return withTransaction(async (transaction) => {
    const row = await loadEmployeeForWrite(transaction, employeeId);
    const current = !!row.isBlackCard;
    if (current === blacklisted) {
      throw fail(409, `员工 EmployeeID=${employeeId} 已${blacklisted ? '在黑名单中' : '不在黑名单中'}`);
    }

    const upd = transaction.request();
    upd.input('employeeId', sql.Int, employeeId);
    upd.input('blacklisted', sql.Bit, blacklisted);
    const result = await upd.query(`
      UPDATE TEmployee SET isBlackCard = @blacklisted, TimeStamp = GETDATE()
      WHERE EmployeeID = @employeeId AND Deleted = 0`);
    if (!result.rowsAffected || !result.rowsAffected[0]) {
      throw fail(409, `员工 EmployeeID=${employeeId} 更新失败（可能已删除）`);
    }

    const msg = `工号: ${row.EmployeeCode || ''}\r\n姓名: ${row.EmployeeName || ''}\r\n` +
      `黑名单: ${boolText(current)} -> ${boolText(blacklisted)}\r\n`;
    await insertLog(transaction, '黑名单', msg);
    console.log(`[access-control] ${blacklisted ? '移入' : '移出'}黑名单 EmployeeID=${employeeId} 工号=${row.EmployeeCode || ''}`);

    return {
      employeeId,
      blacklisted,
      previousBlacklisted: current,
      log: '已写入 TLog（Event=黑名单）',
      message: `员工 #${employeeId}（${row.EmployeeName || ''}）已${blacklisted ? '移入' : '移出'}黑名单（isBlackCard=${blacklisted ? 1 : 0}）`
    };
  });
}

async function changeEmployeeCard(employeeId, cardNo) {
  assertValidCardNo(cardNo);
  return withTransaction(async (transaction) => {
    const row = await loadEmployeeForWrite(transaction, employeeId);
    const oldCard = row.CardNo || '';
    if (!cardNo) throw fail(400, '卡号不能为空');
    if (oldCard === cardNo) throw fail(400, `新卡号与当前卡号相同（${cardNo}）`);
    await assertUniqueCardNo(transaction, cardNo, employeeId);

    const upd = transaction.request();
    upd.input('employeeId', sql.Int, employeeId);
    upd.input('cardNo', sql.NVarChar(50), cardNo);
    const result = await upd.query(`
      UPDATE TEmployee SET CardNo = @cardNo, TimeStamp = GETDATE()
      WHERE EmployeeID = @employeeId AND Deleted = 0`);
    if (!result.rowsAffected || !result.rowsAffected[0]) {
      throw fail(409, `员工 EmployeeID=${employeeId} 更新失败（可能已删除）`);
    }

    const msg = `工号: ${row.EmployeeCode || ''}\r\n姓名: ${row.EmployeeName || ''}\r\n卡号: ${oldCard} -> ${cardNo}\r\n`;
    await insertLog(transaction, '编辑人员资料', msg);
    console.log(`[access-control] 换卡 EmployeeID=${employeeId} ${oldCard || '(无)'} -> ${cardNo}`);

    return {
      employeeId,
      previousCardNo: oldCard || null,
      cardNo,
      mode: oldCard ? 'change-card' : 'bind-card',
      log: '已写入 TLog（Event=编辑人员资料）',
      message: `已为员工 #${employeeId}（${row.EmployeeName || ''}）${oldCard ? '换卡' : '绑卡'}：${oldCard || '无'} -> ${cardNo}`
    };
  });
}

async function unbindEmployeeCard(employeeId) {
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
    throw fail(400, '员工ID 必须是正整数');
  }
  return withTransaction(async (transaction) => {
    const row = await loadEmployeeForWrite(transaction, employeeId);
    const oldCard = row.CardNo || '';
    if (!oldCard) throw fail(409, `员工 EmployeeID=${employeeId} 当前未绑定卡片`);

    const upd = transaction.request();
    upd.input('employeeId', sql.Int, employeeId);
    const result = await upd.query(`
      UPDATE TEmployee SET CardNo = N'', TimeStamp = GETDATE()
      WHERE EmployeeID = @employeeId AND Deleted = 0`);
    if (!result.rowsAffected || !result.rowsAffected[0]) {
      throw fail(409, `员工 EmployeeID=${employeeId} 更新失败（可能已删除）`);
    }

    const msg = `工号: ${row.EmployeeCode || ''}\r\n姓名: ${row.EmployeeName || ''}\r\n卡号: ${oldCard} -> \r\n`;
    await insertLog(transaction, '编辑人员资料', msg);
    console.log(`[access-control] 解绑卡 EmployeeID=${employeeId} 原卡号=${oldCard}`);

    return {
      employeeId,
      previousCardNo: oldCard,
      cardNo: null,
      mode: 'unbind-card',
      log: '已写入 TLog（Event=编辑人员资料）',
      message: `已解绑员工 #${employeeId}（${row.EmployeeName || ''}）的卡片 ${oldCard}`
    };
  });
}

async function updateEmployeeCard(employeeId, body) {
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
    throw fail(400, '员工ID 必须是正整数');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, '请求体必须是 JSON 对象');
  }
  const cardNo = readString(body, 'cardNo', '卡号', { maxLen: 50, required: true });
  return changeEmployeeCard(employeeId, cardNo);
}

module.exports = {
  DEFAULT_DEPT_NAME,
  assertValidCardNo,
  getNextEmployeeCode,
  createEmployee,
  deleteEmployeeById,
  updateEmployee,
  setEmployeeEnabled,
  setEmployeeBlacklist,
  updateEmployeeCard,
  unbindEmployeeCard
};
