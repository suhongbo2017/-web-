'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const realConfigPath = process.env.ACCESS_CONFIG || path.join(ROOT, 'config.json');

if (!fs.existsSync(realConfigPath)) {
  test('employee create tests require local config.json', { skip: 'config.json not found' }, () => {});
} else {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-control-emp-test-'));
  const realConfig = JSON.parse(fs.readFileSync(realConfigPath, 'utf8'));
  const testConfig = {
    ...realConfig,
    server: { ...(realConfig.server || {}), host: '127.0.0.1', port: 0 }
  };
  const tmpConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(tmpConfigPath, JSON.stringify(testConfig, null, 2));
  process.env.ACCESS_CONFIG = tmpConfigPath;
  process.env.ACCESS_ERROR_LOG_DIR = path.join(tmpDir, 'logs');

  const app = require('../server');
  const { sql, query, withTransaction, closePool } = require('../lib/db');

  let httpServer;
  let baseUrl;

  async function jsonFetch(pathname, options) {
    const res = await fetch(baseUrl + pathname, options);
    let body = null;
    try { body = await res.json(); } catch (err) { /* non-json */ }
    return { status: res.status, body };
  }

  function postJson(pathname, body) {
    return jsonFetch(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    });
  }

  function deleteJson(pathname) {
    return jsonFetch(pathname, { method: 'DELETE', headers: { Accept: 'application/json' } });
  }

  function putJson(pathname, body) {
    return jsonFetch(pathname, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    });
  }

  async function pickFreeCardNo() {
    for (let i = 0; i < 20; i++) {
      const candidate = String(16000000 + Math.floor(Math.random() * 777216));
      const rows = await query(
        `SELECT TOP 1 EmployeeID FROM TEmployee WHERE CardNo = @cardNo`,
        [{ name: 'cardNo', type: sql.NVarChar(50), value: candidate }]
      );
      if (!rows.length) return candidate;
    }
    throw new Error('无法从 24 位范围内找到空闲测试卡号');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function localToday() {
    const now = new Date();
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  }

  function expectedEndDate(regDateStr) {
    const [y, m, d] = regDateStr.split('-').map(Number);
    const year = y + 5;
    const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
    return `${year}-${pad2(m)}-${pad2(Math.min(d, lastDay))}`;
  }

  function expectedNextCode(rows) {
    let max = 0;
    for (const r of rows) {
      const code = String(r.EmployeeCode || '');
      if (/^\d{1,9}$/.test(code)) max = Math.max(max, Number(code));
    }
    return String(max + 1);
  }

  function normalizeRow(r) {
    return {
      EmployeeID: r.EmployeeID,
      EmployeeCode: r.EmployeeCode || '',
      EmployeeName: r.EmployeeName || '',
      CardNo: r.CardNo || '',
      DeptID: r.DeptID,
      EmpEnable: !!r.EmpEnable,
      Deleted: !!r.Deleted,
      isBlackCard: !!r.isBlackCard,
      RegDate: r.RegDate ? r.RegDate.toISOString() : null,
      EndDate: r.EndDate ? r.EndDate.toISOString() : null
    };
  }

  function isBlankSoftDeleted(r) {
    return !!r.Deleted && !r.EmployeeCode && !r.EmployeeName;
  }

  async function loadEmployeeRows() {
    return query(`
      SELECT EmployeeID, EmployeeCode, EmployeeName, CardNo, DeptID,
             EmpEnable, Deleted, isBlackCard, RegDate, EndDate
      FROM TEmployee ORDER BY EmployeeID`);
  }

  before(async () => {
    httpServer = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => httpServer.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  });

  after(async () => {
    if (httpServer) {
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await closePool();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('新增员工：自动工号/必填校验对应接口、空姓名、默认部门、默认日期+5年、重复 409 与清理', async () => {
    const baselineRows = await loadEmployeeRows();
    const baselineById = new Map(baselineRows.map((r) => [r.EmployeeID, normalizeRow(r)]));
    const blankBefore = baselineRows.filter(isBlankSoftDeleted).length;
    const nextBefore = expectedNextCode(baselineRows);

    const deptRows = await query(
      `SELECT TOP 1 DeptID, DeptName FROM TDeptA WHERE DeptName = @deptName ORDER BY DeptID`,
      [{ name: 'deptName', type: sql.NVarChar(50), value: '金恒晟科技' }]
    );
    assert.ok(deptRows.length, 'TDeptA 应存在默认部门 金恒晟科技');
    const defaultDeptId = deptRows[0].DeptID;

    const meta = await jsonFetch('/api/meta');
    assert.equal(meta.status, 200);
    assert.equal(meta.body.defaultDeptId, defaultDeptId);
    assert.equal(meta.body.nextEmployeeCode, nextBefore);

    const nextRes = await jsonFetch('/api/employees/next-code');
    assert.equal(nextRes.status, 200);
    assert.equal(nextRes.body.nextEmployeeCode, nextBefore);

    const maxLogRows = await query(`SELECT ISNULL(MAX(LogID), 0) AS maxLogId FROM TLog`);
    const logBefore = maxLogRows[0].maxLogId;

    const today = localToday();
    const endDate = expectedEndDate(today);
    const uniqueCard = await pickFreeCardNo();
    const activeIds = new Set();
    let testEmployeeId = null;

    try {
      // 只填卡号：工号自动生成、姓名缺省为空、部门默认、日期默认（登记今天、有效期 +5 年）
      const create1 = await postJson('/api/employees', { cardNo: uniqueCard });
      assert.equal(create1.status, 201, JSON.stringify(create1.body));
      const emp = create1.body;
      testEmployeeId = emp.employeeId;
      activeIds.add(emp.employeeId);
      assert.equal(emp.employeeName, '');
      assert.equal(emp.employeeCode, nextBefore);
      assert.equal(emp.deptId, defaultDeptId);
      assert.equal(emp.deptName, '金恒晟科技');
      assert.equal(emp.regDate, today);
      assert.equal(emp.endDate, endDate);
      assert.equal(emp.cardNo, uniqueCard);

      const rowRows = await query(
        `SELECT EmployeeID, EmployeeCode, EmployeeName, CardNo, DeptID, RegDate, EndDate, Deleted
         FROM TEmployee WHERE EmployeeID = @employeeId`,
        [{ name: 'employeeId', type: sql.Int, value: emp.employeeId }]
      );
      assert.equal(rowRows.length, 1);
      assert.equal(rowRows[0].EmployeeName, '');
      assert.equal(rowRows[0].EmployeeCode, nextBefore);
      assert.equal(rowRows[0].DeptID, defaultDeptId);
      assert.equal(rowRows[0].Deleted, false);
      assert.equal(rowRows[0].RegDate.toISOString(), `${today}T00:00:00.000Z`);
      assert.equal(rowRows[0].EndDate.toISOString(), `${endDate}T23:59:59.000Z`);

      const logs = await query(
        `SELECT LogID, Event, msg FROM TLog WHERE LogID > @logId ORDER BY LogID`,
        [{ name: 'logId', type: sql.Int, value: logBefore }]
      );
      assert.ok(logs.some((l) => l.Event === 'Employee' &&
        String(l.msg || '').includes(`工号: ${nextBefore}`) &&
        String(l.msg || '').includes('姓名: \r\n')));

      // 空姓名列表/概览不崩
      const list = await jsonFetch('/api/employees?q=' + encodeURIComponent(nextBefore));
      assert.equal(list.status, 200);
      const listed = list.body.rows.find((r) => r.employeeId === emp.employeeId);
      assert.ok(listed, '应能按工号查到新建空姓名员工');
      assert.equal(listed.employeeName, null);
      assert.equal((await jsonFetch('/api/overview')).status, 200);

      // 下一个工号升序 +1
      const nextAfter = await jsonFetch('/api/employees/next-code');
      assert.equal(nextAfter.status, 200);
      assert.equal(nextAfter.body.nextEmployeeCode, String(Number(nextBefore) + 1));

      // 重复工号 409（不新增记录）
      const dupCode = await postJson('/api/employees', { employeeCode: nextBefore, employeeName: '重复工号测试' });
      assert.equal(dupCode.status, 409);
      assert.match(dupCode.body.error, /工号/);

      // 重复卡号 409（保留卡号唯一性）
      const dupCard = await postJson('/api/employees', { employeeName: '重复卡号测试', cardNo: uniqueCard });
      assert.equal(dupCard.status, 409);
      assert.match(dupCard.body.error, /卡号/);

      // 24 位卡号范围校验（只操作自建测试员工）
      const badCreateHigh = await postJson('/api/employees', { cardNo: '16777216' });
      assert.equal(badCreateHigh.status, 400);
      assert.match(badCreateHigh.body.error, /24 位范围（最大 16777215）/);
      const badCreateFormat = await postJson('/api/employees', { cardNo: '12AB' });
      assert.equal(badCreateFormat.status, 400);
      assert.match(badCreateFormat.body.error, /纯数字/);
      const badPutHigh = await putJson(`/api/employees/${emp.employeeId}`, { cardNo: '16777216' });
      assert.equal(badPutHigh.status, 400);
      assert.match(badPutHigh.body.error, /24 位范围（最大 16777215）/);
      const badPutFormat = await putJson(`/api/employees/${emp.employeeId}`, { cardNo: '12 34' });
      assert.equal(badPutFormat.status, 400);
      assert.match(badPutFormat.body.error, /纯数字/);

      // 历史高卡号员工：仅改其它字段且卡号不变应允许
      await withTransaction(async (transaction) => {
        const req = transaction.request();
        req.input('employeeId', sql.Int, emp.employeeId);
        await req.query(`UPDATE TEmployee SET CardNo = N'16800000' WHERE EmployeeID = @employeeId`);
      });
      const keepLegacy = await putJson(`/api/employees/${emp.employeeId}`, {
        employeeName: '历史高卡号编辑',
        cardNo: '16800000'
      });
      assert.equal(keepLegacy.status, 200, JSON.stringify(keepLegacy.body));
      assert.equal(keepLegacy.body.cardNo, '16800000');
      assert.ok(keepLegacy.body.changedFields.includes('employeeName'));
      const legacyChangeHigh = await putJson(`/api/employees/${emp.employeeId}`, { cardNo: '16800001' });
      assert.equal(legacyChangeHigh.status, 400);
      assert.match(legacyChangeHigh.body.error, /24 位范围（最大 16777215）/);

      // 换卡/绑卡接口始终校验新卡号，16777215 边界可用，空卡号允许
      const bindHigh = await putJson(`/api/employees/${emp.employeeId}/card`, { cardNo: '16777216' });
      assert.equal(bindHigh.status, 400);
      assert.match(bindHigh.body.error, /24 位范围（最大 16777215）/);
      const bindFormat = await putJson(`/api/employees/${emp.employeeId}/card`, { cardNo: '1234A' });
      assert.equal(bindFormat.status, 400);
      assert.match(bindFormat.body.error, /纯数字/);
      const bindEmpty = await putJson(`/api/employees/${emp.employeeId}/card`, { cardNo: '' });
      assert.equal(bindEmpty.status, 400);
      const bindMax = await putJson(`/api/employees/${emp.employeeId}/card`, { cardNo: '16777215' });
      assert.equal(bindMax.status, 200, JSON.stringify(bindMax.body));
      assert.equal(bindMax.body.cardNo, '16777215');
      const clearCard = await putJson(`/api/employees/${emp.employeeId}`, { cardNo: '' });
      assert.equal(clearCard.status, 200, JSON.stringify(clearCard.body));
      assert.equal(clearCard.body.cardNo, null);
      assert.ok(clearCard.body.changedFields.includes('cardNo'));

      // 不存在的部门 400
      const badDept = await postJson('/api/employees', { deptId: 2147483000 });
      assert.equal(badDept.status, 400);

      // 清理第一条：软删除，清空字段，释放空白行槽位
      const del1 = await deleteJson(`/api/employees/${emp.employeeId}`);
      assert.equal(del1.status, 200);
      activeIds.delete(emp.employeeId);
      const deletedRows = await query(
        `SELECT EmployeeCode, EmployeeName, CardNo, DeptID, Deleted FROM TEmployee WHERE EmployeeID = @employeeId`,
        [{ name: 'employeeId', type: sql.Int, value: emp.employeeId }]
      );
      assert.equal(deletedRows[0].Deleted, true);
      assert.equal(deletedRows[0].EmployeeCode || '', '');
      assert.equal(deletedRows[0].EmployeeName || '', '');
      assert.equal(deletedRows[0].CardNo || '', '');
      assert.equal(deletedRows[0].DeptID, 0);

      // 传空字符串工号 + 空姓名：自动生成并复用刚才的软删空行
      const create2 = await postJson('/api/employees', { employeeCode: '', employeeName: '' });
      assert.equal(create2.status, 201, JSON.stringify(create2.body));
      activeIds.add(create2.body.employeeId);
      assert.equal(create2.body.employeeId, emp.employeeId);
      assert.equal(create2.body.employeeCode, nextBefore);
      assert.equal(create2.body.employeeName, '');
      assert.equal(create2.body.deptId, defaultDeptId);
      assert.equal(create2.body.regDate, today);
      assert.equal(create2.body.endDate, endDate);
      assert.equal(create2.body.mode, 'reuse-soft-deleted-row');
      assert.equal((await deleteJson(`/api/employees/${create2.body.employeeId}`)).status, 200);
      activeIds.delete(create2.body.employeeId);

      // 手动工号（非空）照旧唯一校验；显式 deptId=0 保留未分配
      const customCode = 'V4T' + Date.now();
      const create3 = await postJson('/api/employees', { employeeCode: customCode, employeeName: '', deptId: 0 });
      assert.equal(create3.status, 201, JSON.stringify(create3.body));
      activeIds.add(create3.body.employeeId);
      assert.equal(create3.body.employeeId, emp.employeeId);
      assert.equal(create3.body.employeeCode, customCode);
      assert.equal(create3.body.deptId, 0);
      assert.equal(create3.body.deptName, null);
      const dupCustom = await postJson('/api/employees', { employeeCode: customCode });
      assert.equal(dupCustom.status, 409);
      assert.equal((await deleteJson(`/api/employees/${create3.body.employeeId}`)).status, 200);
      activeIds.delete(create3.body.employeeId);
    } finally {
      for (const id of Array.from(activeIds)) {
        try { await deleteJson(`/api/employees/${encodeURIComponent(id)}`); } catch (err) { /* cleanup best effort */ }
      }
    }

    const finalRows = await loadEmployeeRows();
    const finalById = new Map(finalRows.map((r) => [r.EmployeeID, normalizeRow(r)]));
    for (const [id, snap] of baselineById) {
      if (snap.Deleted && !snap.EmployeeCode && !snap.EmployeeName) continue;
      assert.deepEqual(finalById.get(id), snap, `真实员工 EmployeeID=${id} 不应被改动`);
    }
    const extra = finalRows.filter((r) => !baselineById.has(r.EmployeeID));
    // 软删除不会删行；库内无空白软删行可复用时最多新增 1 行空白软删测试行。
    assert.equal(extra.length, blankBefore > 0 ? 0 : 1);
    for (const r of extra) {
      assert.equal(!!r.Deleted, true);
      assert.equal(r.EmployeeCode || '', '');
      assert.equal(r.EmployeeName || '', '');
      assert.equal(r.CardNo || '', '');
    }
    const activeBefore = baselineRows.filter((r) => !r.Deleted).length;
    const activeAfter = finalRows.filter((r) => !r.Deleted).length;
    assert.equal(activeAfter, activeBefore, '未删除人员数量应与测试前一致');
    assert.ok(testEmployeeId > 0);
  });
}
