'use strict';

// 部门（TDeptA）与职位（TJob）维护白名单写入模块。
// 两张表均无软删除列，删除仅允许在未被引用时物理删除；所有 SQL 固定且参数化。
const { sql, withTransaction } = require('./db');
const {
  fail,
  readString,
  readClearableString,
  insertLog
} = require('./write-utils');

function assertBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, '请求体必须是 JSON 对象');
  }
}

function assertId(id, label) {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw fail(400, `${label}必须是正整数`);
  }
}

// ---------------- 部门 ----------------

async function createDepartment(body) {
  assertBody(body);
  const deptName = readString(body, 'deptName', '部门名称', { maxLen: 50, required: true });
  const deptCode = readString(body, 'deptCode', '部门编码', { maxLen: 50 });
  const note = readString(body, 'note', '部门备注', { maxLen: 50 });

  return withTransaction(async (transaction) => {
    const dup = transaction.request();
    dup.input('deptName', sql.NVarChar(50), deptName);
    const dups = (await dup.query('SELECT TOP 1 DeptID FROM TDeptA WHERE DeptName = @deptName')).recordset || [];
    if (dups.length) {
      throw fail(409, `部门名称 ${deptName} 已存在（DeptID=${dups[0].DeptID}）`);
    }

    const ins = transaction.request();
    ins.input('deptCode', sql.NVarChar(50), deptCode || null);
    ins.input('deptName', sql.NVarChar(50), deptName);
    ins.input('note', sql.NVarChar(50), note || null);
    const result = await ins.query(`
      INSERT INTO TDeptA (UpDeptID, DeptLevel, Deptcode, DeptName, DeptNote)
      VALUES (NULL, NULL, @deptCode, @deptName, @note);
      SELECT SCOPE_IDENTITY() AS DeptID;`);
    const rows = result.recordset || [];
    if (!rows.length || !rows[0].DeptID) throw fail(500, '新增部门失败：未能获取新建 DeptID');
    const deptId = rows[0].DeptID;

    await insertLog(transaction, '部门', `新增部门: ${deptName} (DeptID=${deptId})`);
    console.log(`[access-control] 新增部门 DeptID=${deptId} 名称=${deptName}`);

    return {
      deptId,
      deptName,
      deptCode: deptCode || null,
      note: note || null,
      log: '已写入 TLog（Event=部门）',
      message: `已新增部门 #${deptId}（${deptName}）`
    };
  });
}

async function updateDepartment(deptId, body) {
  assertId(deptId, '部门ID');
  assertBody(body);

  const nameInput = readClearableString(body, 'deptName', '部门名称', { maxLen: 50 });
  const codeInput = readClearableString(body, 'deptCode', '部门编码', { maxLen: 50 });
  const noteInput = readClearableString(body, 'note', '部门备注', { maxLen: 50 });

  return withTransaction(async (transaction) => {
    const find = transaction.request();
    find.input('deptId', sql.Int, deptId);
    const rows = (await find.query(`
      SELECT TOP 1 DeptID, Deptcode, DeptName, DeptNote
      FROM TDeptA WITH (UPDLOCK, HOLDLOCK)
      WHERE DeptID = @deptId`)).recordset || [];
    if (!rows.length) throw fail(404, `部门不存在（DeptID=${deptId}）`);
    const row = rows[0];

    const newName = nameInput === undefined ? (row.DeptName || '') : nameInput;
    const newCode = codeInput === undefined ? (row.Deptcode || '') : codeInput;
    const newNote = noteInput === undefined ? (row.DeptNote || '') : noteInput;
    if (!newName) throw fail(400, '部门名称不能为空');

    if (newName !== (row.DeptName || '')) {
      const dup = transaction.request();
      dup.input('deptName', sql.NVarChar(50), newName);
      dup.input('deptId', sql.Int, deptId);
      const dups = (await dup.query('SELECT TOP 1 DeptID FROM TDeptA WHERE DeptName = @deptName AND DeptID <> @deptId')).recordset || [];
      if (dups.length) {
        throw fail(409, `部门名称 ${newName} 已存在（DeptID=${dups[0].DeptID}）`);
      }
    }

    const changed = [];
    if ((row.DeptName || '') !== newName) changed.push(`名称: ${row.DeptName || ''} -> ${newName}`);
    if ((row.Deptcode || '') !== newCode) changed.push(`编码: ${row.Deptcode || ''} -> ${newCode}`);
    if ((row.DeptNote || '') !== newNote) changed.push(`备注: ${row.DeptNote || ''} -> ${newNote}`);
    if (!changed.length) {
      return { deptId, changed: false, message: '未检测到字段变化，未写入数据库', log: null };
    }

    const upd = transaction.request();
    upd.input('deptId', sql.Int, deptId);
    upd.input('deptName', sql.NVarChar(50), newName);
    upd.input('deptCode', sql.NVarChar(50), newCode || null);
    upd.input('note', sql.NVarChar(50), newNote || null);
    const result = await upd.query(`
      UPDATE TDeptA SET DeptName = @deptName, Deptcode = @deptCode, DeptNote = @note
      WHERE DeptID = @deptId`);
    if (!result.rowsAffected || !result.rowsAffected[0]) throw fail(409, `部门 DeptID=${deptId} 更新失败`);

    await insertLog(transaction, '部门', `修改部门: ${row.DeptName || ''} -> ${newName} (DeptID=${deptId})\r\n${changed.join('\r\n')}`);
    console.log(`[access-control] 修改部门 DeptID=${deptId} 名称=${newName}`);

    return {
      deptId,
      changed: true,
      deptName: newName,
      deptCode: newCode || null,
      note: newNote || null,
      log: '已写入 TLog（Event=部门）',
      message: `已更新部门 #${deptId}（${newName}）`
    };
  });
}

async function deleteDepartment(deptId) {
  assertId(deptId, '部门ID');

  return withTransaction(async (transaction) => {
    const find = transaction.request();
    find.input('deptId', sql.Int, deptId);
    const rows = (await find.query(`
      SELECT TOP 1 DeptID, DeptName
      FROM TDeptA WITH (UPDLOCK, HOLDLOCK)
      WHERE DeptID = @deptId`)).recordset || [];
    if (!rows.length) throw fail(404, `部门不存在（DeptID=${deptId}）`);
    const row = rows[0];

    const ref1 = transaction.request();
    ref1.input('deptId', sql.Int, deptId);
    const empRefs = (await ref1.query('SELECT COUNT(*) AS c FROM TEmployee WHERE DeptID = @deptId')).recordset || [];
    const empCount = (empRefs[0] && empRefs[0].c) || 0;
    if (empCount > 0) {
      throw fail(409, `部门 #${deptId}（${row.DeptName || ''}）仍被 ${empCount} 名员工引用，不能删除`);
    }
    const ref2 = transaction.request();
    ref2.input('deptId', sql.Int, deptId);
    const userRefs = (await ref2.query('SELECT COUNT(*) AS c FROM TUserDept WHERE DeptID = @deptId')).recordset || [];
    const userCount = (userRefs[0] && userRefs[0].c) || 0;
    if (userCount > 0) {
      throw fail(409, `部门 #${deptId}（${row.DeptName || ''}）仍被 ${userCount} 条用户部门范围（TUserDept）引用，不能删除`);
    }

    const del = transaction.request();
    del.input('deptId', sql.Int, deptId);
    const result = await del.query('DELETE FROM TDeptA WHERE DeptID = @deptId');
    if (!result.rowsAffected || !result.rowsAffected[0]) throw fail(409, `部门 DeptID=${deptId} 删除失败`);

    await insertLog(transaction, '部门', `删除部门: ${row.DeptName || ''} (DeptID=${deptId})`);
    console.log(`[access-control] 删除部门 DeptID=${deptId} 名称=${row.DeptName || ''}`);

    return {
      deptId,
      deptName: row.DeptName || null,
      physicalDelete: true,
      log: '已写入 TLog（Event=部门）',
      message: `已删除部门 #${deptId}（${row.DeptName || ''}）。TDeptA 无软删除列，仅在未被引用的前提下物理删除`
    };
  });
}

// ---------------- 职位 ----------------

async function createJob(body) {
  assertBody(body);
  const jobName = readString(body, 'jobName', '职位名称', { maxLen: 200, required: true });
  const jobCode = readString(body, 'jobCode', '职位编码', { maxLen: 50 });
  const note = readString(body, 'note', '职位备注', { maxLen: 200 });

  return withTransaction(async (transaction) => {
    const dup = transaction.request();
    dup.input('jobName', sql.NVarChar(200), jobName);
    const dups = (await dup.query('SELECT TOP 1 JobID FROM TJob WHERE JobName = @jobName')).recordset || [];
    if (dups.length) {
      throw fail(409, `职位名称 ${jobName} 已存在（JobID=${dups[0].JobID}）`);
    }

    const ins = transaction.request();
    ins.input('jobCode', sql.NVarChar(50), jobCode || null);
    ins.input('jobName', sql.NVarChar(200), jobName);
    ins.input('note', sql.NVarChar(200), note || null);
    const result = await ins.query(`
      INSERT INTO TJob (JobCode, JobName, JobNote)
      VALUES (@jobCode, @jobName, @note);
      SELECT SCOPE_IDENTITY() AS JobID;`);
    const rows = result.recordset || [];
    if (!rows.length || !rows[0].JobID) throw fail(500, '新增职位失败：未能获取新建 JobID');
    const jobId = rows[0].JobID;

    await insertLog(transaction, '职位', `新增职位: ${jobName} (JobID=${jobId})`);
    console.log(`[access-control] 新增职位 JobID=${jobId} 名称=${jobName}`);

    return {
      jobId,
      jobName,
      jobCode: jobCode || null,
      note: note || null,
      log: '已写入 TLog（Event=职位）',
      message: `已新增职位 #${jobId}（${jobName}）`
    };
  });
}

async function updateJob(jobId, body) {
  assertId(jobId, '职位ID');
  assertBody(body);

  const nameInput = readClearableString(body, 'jobName', '职位名称', { maxLen: 200 });
  const codeInput = readClearableString(body, 'jobCode', '职位编码', { maxLen: 50 });
  const noteInput = readClearableString(body, 'note', '职位备注', { maxLen: 200 });

  return withTransaction(async (transaction) => {
    const find = transaction.request();
    find.input('jobId', sql.Int, jobId);
    const rows = (await find.query(`
      SELECT TOP 1 JobID, JobCode, JobName, JobNote
      FROM TJob WITH (UPDLOCK, HOLDLOCK)
      WHERE JobID = @jobId`)).recordset || [];
    if (!rows.length) throw fail(404, `职位不存在（JobID=${jobId}）`);
    const row = rows[0];

    const newName = nameInput === undefined ? (row.JobName || '') : nameInput;
    const newCode = codeInput === undefined ? (row.JobCode || '') : codeInput;
    const newNote = noteInput === undefined ? (row.JobNote || '') : noteInput;
    if (!newName) throw fail(400, '职位名称不能为空');

    if (newName !== (row.JobName || '')) {
      const dup = transaction.request();
      dup.input('jobName', sql.NVarChar(200), newName);
      dup.input('jobId', sql.Int, jobId);
      const dups = (await dup.query('SELECT TOP 1 JobID FROM TJob WHERE JobName = @jobName AND JobID <> @jobId')).recordset || [];
      if (dups.length) {
        throw fail(409, `职位名称 ${newName} 已存在（JobID=${dups[0].JobID}）`);
      }
    }

    const changed = [];
    if ((row.JobName || '') !== newName) changed.push(`名称: ${row.JobName || ''} -> ${newName}`);
    if ((row.JobCode || '') !== newCode) changed.push(`编码: ${row.JobCode || ''} -> ${newCode}`);
    if ((row.JobNote || '') !== newNote) changed.push(`备注: ${row.JobNote || ''} -> ${newNote}`);
    if (!changed.length) {
      return { jobId, changed: false, message: '未检测到字段变化，未写入数据库', log: null };
    }

    const upd = transaction.request();
    upd.input('jobId', sql.Int, jobId);
    upd.input('jobName', sql.NVarChar(200), newName);
    upd.input('jobCode', sql.NVarChar(50), newCode || null);
    upd.input('note', sql.NVarChar(200), newNote || null);
    const result = await upd.query(`
      UPDATE TJob SET JobName = @jobName, JobCode = @jobCode, JobNote = @note
      WHERE JobID = @jobId`);
    if (!result.rowsAffected || !result.rowsAffected[0]) throw fail(409, `职位 JobID=${jobId} 更新失败`);

    await insertLog(transaction, '职位', `修改职位: ${row.JobName || ''} -> ${newName} (JobID=${jobId})\r\n${changed.join('\r\n')}`);
    console.log(`[access-control] 修改职位 JobID=${jobId} 名称=${newName}`);

    return {
      jobId,
      changed: true,
      jobName: newName,
      jobCode: newCode || null,
      note: newNote || null,
      log: '已写入 TLog（Event=职位）',
      message: `已更新职位 #${jobId}（${newName}）`
    };
  });
}

async function deleteJob(jobId) {
  assertId(jobId, '职位ID');

  return withTransaction(async (transaction) => {
    const find = transaction.request();
    find.input('jobId', sql.Int, jobId);
    const rows = (await find.query(`
      SELECT TOP 1 JobID, JobName
      FROM TJob WITH (UPDLOCK, HOLDLOCK)
      WHERE JobID = @jobId`)).recordset || [];
    if (!rows.length) throw fail(404, `职位不存在（JobID=${jobId}）`);
    const row = rows[0];

    const ref = transaction.request();
    ref.input('jobId', sql.Int, jobId);
    const empRefs = (await ref.query('SELECT COUNT(*) AS c FROM TEmployee WHERE JobID = @jobId')).recordset || [];
    const empCount = (empRefs[0] && empRefs[0].c) || 0;
    if (empCount > 0) {
      throw fail(409, `职位 #${jobId}（${row.JobName || ''}）仍被 ${empCount} 名员工引用，不能删除`);
    }

    const del = transaction.request();
    del.input('jobId', sql.Int, jobId);
    const result = await del.query('DELETE FROM TJob WHERE JobID = @jobId');
    if (!result.rowsAffected || !result.rowsAffected[0]) throw fail(409, `职位 JobID=${jobId} 删除失败`);

    await insertLog(transaction, '职位', `删除职位: ${row.JobName || ''} (JobID=${jobId})`);
    console.log(`[access-control] 删除职位 JobID=${jobId} 名称=${row.JobName || ''}`);

    return {
      jobId,
      jobName: row.JobName || null,
      physicalDelete: true,
      log: '已写入 TLog（Event=职位）',
      message: `已删除职位 #${jobId}（${row.JobName || ''}）。TJob 无软删除列，仅在未被引用的前提下物理删除`
    };
  });
}

module.exports = {
  createDepartment,
  updateDepartment,
  deleteDepartment,
  createJob,
  updateJob,
  deleteJob
};
