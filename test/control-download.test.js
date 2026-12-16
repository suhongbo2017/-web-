'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dgram = require('node:dgram');

const ROOT = path.resolve(__dirname, '..');
const realConfigPath = process.env.ACCESS_CONFIG || path.join(ROOT, 'config.json');

if (!fs.existsSync(realConfigPath)) {
  test('control download tests require local config.json', { skip: 'config.json not found' }, () => {});
} else {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-control-test-'));
  const realConfig = JSON.parse(fs.readFileSync(realConfigPath, 'utf8'));
  const testConfig = {
    ...realConfig,
    server: { ...(realConfig.server || {}), host: '127.0.0.1', port: 0 }
  };
  const tmpConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(tmpConfigPath, JSON.stringify(testConfig, null, 2));
  const missingIni = path.join(tmpDir, 'missing-Config.ini');

  // 所有测试均使用 18005/18004，不触碰真实 8004/8005/8002，不修改真实 config.json / Config.ini。
  process.env.ACCESS_CONFIG = tmpConfigPath;
  process.env.ACCESS_CONTROL_HOST = '127.0.0.1';
  process.env.ACCESS_CONTROL_BIND_HOST = '127.0.0.1';
  process.env.ACCESS_CONTROL_CONFIG_INI = missingIni;
  process.env.ACCESS_CONTROL_PORT = '18005';
  process.env.ACCESS_CONTROL_TIMEOUT_MS = '800';
  process.env.ACCESS_CONTROL_RETRIES = '0';
  process.env.ACCESS_CONTROL_RETRY_DELAY_MS = '50';

  const app = require('../server');
  const { query, closePool, config } = require('../lib/db');
  const { resolveControlSettings, parseIniServerPort, ALLOWED_COMMANDS } = require('../lib/control-udp');
  const { selectAccount } = require('../lib/control-download');

  let httpServer;
  let baseUrl;
  let controller;
  let account;
  let cardNo;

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

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitFor(fn, timeoutMs = 2500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return;
      await sleep(20);
    }
    throw new Error('waitFor timeout');
  }

  async function startMock(port, handler) {
    const socket = dgram.createSocket('udp4');
    const received = [];
    const reply = (rinfo, obj) => {
      const buf = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
      socket.send(buf, rinfo.port, rinfo.address);
    };
    socket.on('message', (msg, rinfo) => {
      const raw = msg.toString('utf8');
      let json = null;
      try { json = JSON.parse(raw); } catch (err) { /* keep raw */ }
      const entry = { raw, json, rinfo };
      received.push(entry);
      const out = handler ? handler(entry, received.length, reply) : { UID: '', Cmd: json && json.Cmd, Result: -1 };
      if (out !== undefined && out !== null && out !== 'no-reply') reply(rinfo, out);
    });
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(port, '127.0.0.1', resolve);
    });
    return { socket, received, reply, close: () => new Promise((resolve) => socket.close(resolve)) };
  }

  async function withMock(handler, fn) {
    const mock = await startMock(18005, handler);
    try {
      return await fn(mock);
    } finally {
      await mock.close();
    }
  }

  before(async () => {
    httpServer = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => httpServer.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

    const status = await jsonFetch('/api/download/status');
    assert.equal(status.status, 200);
    controller = status.body.controllers.find((c) => c.controlId > 0);
    assert.ok(controller, 'TControl 至少应有一个控制器');
    account = status.body.selectedAccount;
    assert.ok(account, 'TUser 至少应有一个账号');

    const cardRows = await query(
      `SELECT TOP 1 CardNo FROM TEmployee
       WHERE CardNo IS NOT NULL AND CardNo <> '' AND Deleted = 0 AND CardNo NOT LIKE '%[^0-9]%'
       ORDER BY EmployeeID`
    );
    assert.ok(cardRows.length, 'TEmployee 至少应有一个数字卡号');
    cardNo = String(cardRows[0].CardNo);
  });

  after(async () => {
    if (httpServer) {
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await closePool();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('config.ini ServerPort 解析与端口优先级', async () => {
    assert.equal(parseIniServerPort('\uFEFF[RUNCONFIG]\r\nServerPort=8005\r\n'), 8005);
    assert.equal(parseIniServerPort('[other]\nServerPort=9999\n[RUNCONFIG]\nserverport=18025\n'), 18025);
    assert.equal(parseIniServerPort('[RUNCONFIG]\nServerHost=.\n'), null);

    const iniPath = path.join(tmpDir, 'Config.ini');
    const text = '\uFEFF[RUNCONFIG]\r\nServerPort=18025\r\n';
    fs.writeFileSync(iniPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.slice(1), 'utf16le')]));
    const savedIni = process.env.ACCESS_CONTROL_CONFIG_INI;
    const savedPort = process.env.ACCESS_CONTROL_PORT;
    try {
      process.env.ACCESS_CONTROL_CONFIG_INI = iniPath;
      delete process.env.ACCESS_CONTROL_PORT;
      const fromIni = resolveControlSettings();
      assert.equal(fromIni.port, 18025);
      assert.equal(fromIni.source, 'config.ini');
      assert.equal(fromIni.configIni.serverPort, 18025);

      process.env.ACCESS_CONTROL_PORT = '18005';
      const fromEnv = resolveControlSettings();
      assert.equal(fromEnv.port, 18005);
      assert.equal(fromEnv.source, 'env');

      process.env.ACCESS_CONTROL_PORT = '';
      process.env.ACCESS_CONTROL_CONFIG_INI = missingIni;
      const savedControl = config.control;
      delete config.control;
      const fallback = resolveControlSettings();
      assert.equal(fallback.port, 8005);
      assert.equal(fallback.source, 'default');
      if (savedControl !== undefined) config.control = savedControl;
    } finally {
      process.env.ACCESS_CONTROL_CONFIG_INI = savedIni;
      process.env.ACCESS_CONTROL_PORT = savedPort;
    }
  });

  test('TUser 账号选择默认取第一行，支持 config.json control.userId/userCode 覆盖', () => {
    const accounts = [
      { userId: 1, userCode: 'admin', userName: 'administrator' },
      { userId: 2, userCode: 'operator', userName: '操作员' }
    ];
    const previous = config.control;
    try {
      assert.equal(selectAccount(accounts).account.userCode, 'admin');
      config.control = { userId: 2 };
      assert.equal(selectAccount(accounts).account.userCode, 'operator');
      config.control = { userCode: 'admin' };
      assert.equal(selectAccount(accounts).account.userId, 1);
      config.control = { userId: 2, userCode: 'admin' };
      assert.ok(selectAccount(accounts).error);
      config.control = { userId: 99 };
      assert.ok(selectAccount(accounts).error);
      assert.ok(selectAccount([]).error);
    } finally {
      if (previous === undefined) delete config.control;
      else config.control = previous;
    }
  });

  test('GET /api/download/status 未启用时返回端口、控制器与脱敏账号摘要', async () => {
    const res = await jsonFetch('/api/download/status');
    assert.equal(res.status, 200);
    const body = res.body;
    assert.equal(body.ok, true);
    assert.equal(body.enabled, false);
    assert.equal(body.port.port, 18005);
    assert.equal(body.port.responsePort, 18004);
    assert.equal(body.port.host, '127.0.0.1');
    assert.ok(Array.isArray(body.controllers));
    assert.ok(body.controllers.some((c) => c.controlId === controller.controlId));
    assert.ok(Array.isArray(body.accounts));
    for (const a of body.accounts) {
      assert.deepEqual(Object.keys(a).sort(), ['userCode', 'userId', 'userName']);
    }
    const rawStatus = JSON.stringify(body);
    assert.equal(/pass(word)?|pwd/i.test(rawStatus), false);
    assert.equal(body.selectedAccount.userId, account.userId);
    assert.equal(body.selectedAccount.userCode, account.userCode);
    assert.ok(body.enableHint && body.enableHint.includes('Config.ini'));
    assert.ok(body.enableHint.includes('AccessMain'));
    assert.ok(body.enableHint.includes('ServerPort=8005'));
    assert.deepEqual(ALLOWED_COMMANDS, ['DownloadCards', 'DownloadCard', 'Update']);
  });

  test('未启用时下发返回 503 且服务不崩溃', async () => {
    const res = await postJson('/api/download/all-cards', { controlId: controller.controlId });
    assert.equal(res.status, 503);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.cmd, 'DownloadCards');
    assert.ok(res.body.error.includes('未启用'));
    assert.ok(res.body.hint && res.body.hint.includes('ServerPort'));

    const status = await jsonFetch('/api/download/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.enabled, false);
  });

  test('DownloadCards 模拟成功：JSON 字段、应答解析、HTTP 200', async () => {
    await withMock((entry) => ({ UID: '', Cmd: entry.json.Cmd, Result: -1 }), async (mock) => {
      const res = await postJson('/api/download/all-cards', { controlId: controller.controlId });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.cmd, 'DownloadCards');
      assert.equal(res.body.target, controller.name);
      assert.equal(res.body.result, -1);
      assert.deepEqual(res.body.reply, { UID: '', Cmd: 'DownloadCards', Result: -1 });
      assert.equal(typeof res.body.elapsedMs, 'number');
      assert.ok(res.body.message.includes('Result=-1'));

      assert.equal(mock.received.length, 1);
      const sent = mock.received[0].json;
      assert.deepEqual(Object.keys(sent).sort(), ['Cmd', 'ControlID', 'Target', 'UserCode', 'UserID']);
      assert.equal(sent.Cmd, 'DownloadCards');
      assert.equal(sent.ControlID, controller.controlId);
      assert.equal(sent.Target, controller.name);
      assert.equal(sent.UserCode, account.userCode);
      assert.equal(sent.UserID, account.userId);
      assert.equal(mock.received[0].rinfo.port, 18004);
    });
  });

  test('DownloadCard 模拟成功：指定控制器与 ControlID=0 全部控制器', async () => {
    await withMock((entry) => ({ UID: '', Cmd: 'DownloadCard', Result: -1 }), async (mock) => {
      const one = await postJson('/api/download/card', { controlId: controller.controlId, cardNo });
      assert.equal(one.status, 200);
      assert.equal(one.body.ok, true);
      assert.equal(one.body.cmd, 'DownloadCard');
      assert.equal(one.body.card, cardNo);
      assert.equal(one.body.target, controller.name);
      let sent = mock.received[0].json;
      assert.deepEqual(Object.keys(sent).sort(), ['Card', 'Cmd', 'ControlID', 'Target', 'UserCode', 'UserID']);
      assert.equal(sent.Cmd, 'DownloadCard');
      assert.equal(sent.Card, cardNo);
      assert.equal(sent.ControlID, controller.controlId);
      assert.equal(sent.Target, controller.name);
      assert.equal(sent.UserCode, account.userCode);
      assert.equal(sent.UserID, account.userId);

      const all = await postJson('/api/download/card', { controlId: 0, cardNo });
      assert.equal(all.status, 200);
      assert.equal(all.body.ok, true);
      assert.equal(all.body.target, '');
      sent = mock.received[1].json;
      assert.deepEqual(Object.keys(sent).sort(), ['Card', 'Cmd', 'ControlID', 'Target', 'UserCode', 'UserID']);
      assert.equal(sent.Cmd, 'DownloadCard');
      assert.equal(sent.Card, cardNo);
      assert.equal(sent.ControlID, 0);
      assert.equal(sent.Target, '');
      assert.equal(sent.UserCode, account.userCode);
      assert.equal(sent.UserID, account.userId);
    });
  });

  test('Update 模拟成功：仅发送 Update 字段', async () => {
    await withMock((entry) => ({ UID: '', Cmd: 'Update', Result: -1 }), async (mock) => {
      const res = await postJson('/api/download/update', { controlId: controller.controlId });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.cmd, 'Update');
      assert.equal(res.body.target, controller.name);
      assert.equal(res.body.result, -1);
      const sent = mock.received[0].json;
      assert.deepEqual(Object.keys(sent).sort(), ['Cmd', 'ControlID', 'Target', 'UserCode', 'UserID']);
      assert.equal(sent.Cmd, 'Update');
      assert.equal(sent.ControlID, controller.controlId);
      assert.equal(sent.Target, controller.name);
      assert.equal(sent.UserCode, account.userCode);
      assert.equal(sent.UserID, account.userId);
    });
  });

  test('Result != -1 返回 502 并保留原始应答', async () => {
    await withMock((entry) => ({ UID: '', Cmd: entry.json.Cmd, Result: 0 }), async () => {
      const res = await postJson('/api/download/all-cards', { controlId: controller.controlId });
      assert.equal(res.status, 502);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.cmd, 'DownloadCards');
      assert.equal(res.body.result, 0);
      assert.deepEqual(res.body.reply, { UID: '', Cmd: 'DownloadCards', Result: 0 });
      assert.ok(res.body.rawReply.includes('"Result":0'));
      assert.ok(res.body.error.includes('Result=0'));
    });
  });

  test('超时返回 502，默认不重试（仅发送一次）', async () => {
    await withMock(() => null, async (mock) => {
      const res = await postJson('/api/download/all-cards', { controlId: controller.controlId });
      assert.equal(res.status, 502);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.timedOut, true);
      assert.equal(res.body.result, null);
      assert.equal(res.body.reply, null);
      assert.equal(res.body.attempts, 1);
      assert.ok(res.body.elapsedMs >= 700, `elapsedMs=${res.body.elapsedMs}`);
      assert.ok(res.body.error.includes('超时'));
      assert.equal(mock.received.length, 1);
    });
  });

  test('重试策略可配置：retries=1 时第二次应答复成功', async () => {
    process.env.ACCESS_CONTROL_RETRIES = '1';
    try {
      await withMock((entry, count) => (count === 1 ? null : { UID: '', Cmd: entry.json.Cmd, Result: -1 }), async (mock) => {
        const res = await postJson('/api/download/all-cards', { controlId: controller.controlId });
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.attempts, 2);
        assert.equal(mock.received.length, 2);
      });
    } finally {
      process.env.ACCESS_CONTROL_RETRIES = '0';
    }
  });

  test('参数校验、404 与 405 白名单（不暴露控制命令）', async () => {
    assert.equal((await postJson('/api/download/all-cards', {})).status, 400);
    assert.equal((await postJson('/api/download/all-cards', { controlId: '8' })).status, 400);
    assert.equal((await postJson('/api/download/all-cards', { controlId: 0 })).status, 400);
    assert.equal((await postJson('/api/download/all-cards', { controlId: controller.controlId, Cmd: 'OpenDoor' })).status, 400);
    assert.equal((await postJson('/api/download/update', { controlId: controller.controlId, cardNo })).status, 400);
    assert.equal((await postJson('/api/download/card', { controlId: 0 })).status, 400);
    assert.equal((await postJson('/api/download/card', { controlId: 0, cardNo: '12ab' })).status, 400);
    assert.equal((await postJson('/api/download/card', { controlId: 0, cardNo: '000000000000000001' })).status, 404);
    assert.equal((await postJson('/api/download/card', { controlId: 0, cardNo, cmd: 'OpenDoor' })).status, 400);
    assert.equal((await postJson('/api/download/all-cards', { controlId: 2147483000 })).status, 404);
    assert.equal((await postJson('/api/download/update', { controlId: 2147483000 })).status, 404);

    assert.equal((await jsonFetch('/api/download/opendoor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 405);
    assert.equal((await jsonFetch('/api/opendoor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 405);
    assert.equal((await jsonFetch('/api/doors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 405);
    assert.equal((await jsonFetch('/api/download/opendoor')).status, 404);
  });

  test('并发加锁：进行中时第二条返回 409，一次只发一条', async () => {
    let firstRinfo = null;
    let resolveReceived;
    const receivedPromise = new Promise((resolve) => { resolveReceived = resolve; });
    let manualPending = true;
    const mock = await startMock(18005, (entry) => {
      if (entry.json && entry.json.Cmd === 'DownloadCards' && manualPending) {
        manualPending = false;
        firstRinfo = entry.rinfo;
        resolveReceived();
        return null; // 首次手动延后应答
      }
      return { UID: '', Cmd: entry.json && entry.json.Cmd, Result: -1 };
    });
    try {
      const firstPromise = postJson('/api/download/all-cards', { controlId: controller.controlId });
      await receivedPromise;
      assert.ok(firstRinfo);
      await waitFor(() => mock.received.length === 1);

      const second = await postJson('/api/download/all-cards', { controlId: controller.controlId });
      assert.equal(second.status, 409);
      assert.equal(second.body.ok, false);
      assert.equal(second.body.busy, true);
      assert.equal(mock.received.length, 1);

      mock.reply(firstRinfo, { UID: '', Cmd: 'DownloadCards', Result: -1 });
      const first = await firstPromise;
      assert.equal(first.status, 200);
      assert.equal(first.body.ok, true);
      assert.equal(mock.received.length, 1);

      const third = await postJson('/api/download/all-cards', { controlId: controller.controlId });
      assert.equal(third.status, 200);
      assert.equal(mock.received.length, 2);
    } finally {
      await mock.close();
    }
  });

  test('status 能检测模拟 UDP 服务监听与启用状态', async () => {
    const mock = await startMock(18005, (entry) => ({ UID: '', Cmd: entry.json.Cmd, Result: -1 }));
    try {
      const enabled = await jsonFetch('/api/download/status');
      assert.equal(enabled.status, 200);
      assert.equal(enabled.body.enabled, true);
      assert.equal(enabled.body.listening.targetListening, true);
      assert.equal(enabled.body.listening.responsePortInUse, false);
      assert.equal(enabled.body.enableHint, null);
      assert.ok(enabled.body.listening.portListeners.some((x) => x.includes(':18005')));
    } finally {
      await mock.close();
    }
    const disabled = await jsonFetch('/api/download/status');
    assert.equal(disabled.body.enabled, false);
    assert.equal(disabled.body.listening.targetListening, false);
  });

  test('人员/卡片排序非法参数返回 400（白名单与方向校验，不查询数据库）', async () => {
    const badUrls = [
      '/api/employees?sort=employeeId',
      '/api/employees?sort=1%3B%20DROP%20TABLE%20TEmployee',
      '/api/employees?sort=employeeName%20DESC',
      '/api/employees?sort=employeeName&order=sideways',
      '/api/employees?sort=employeeName&order=desc%3B--',
      '/api/employees?sort=employeeCode&sort=employeeName',
      '/api/cards?sort=employeeId',
      '/api/cards?sort=deptName%20ASC',
      '/api/cards?sort=cardNo&order=up',
      '/api/cards?sort=cardNo&order=1'
    ];
    for (const url of badUrls) {
      const res = await jsonFetch(url);
      assert.equal(res.status, 400, url);
      assert.ok(res.body && typeof res.body.error === 'string' && res.body.error.length > 0, url);
    }
    const badEmpSort = await jsonFetch('/api/employees?sort=foo');
    assert.ok(badEmpSort.body.error.includes('employeeCode'));
    const badCardSort = await jsonFetch('/api/cards?sort=foo');
    assert.ok(badCardSort.body.error.includes('cardNo'));
  });

  test('人员/卡片排序白名单可用、默认仍按 EmployeeID 升序（只读）', async () => {
    const employeeSorts = ['employeeCode', 'employeeName', 'cardNo', 'deptName', 'jobName', 'state', 'regDate', 'endDate'];
    for (const sort of employeeSorts) {
      for (const order of ['asc', 'desc']) {
        const res = await jsonFetch(`/api/employees?pageSize=5&sort=${sort}&order=${order}`);
        assert.equal(res.status, 200, `${sort}/${order}`);
        assert.ok(Array.isArray(res.body.rows));
        assert.equal(res.body.rows.length, Math.min(5, res.body.total));
      }
    }

    const cardSorts = ['cardNo', 'employeeName', 'employeeCode', 'deptName', 'state', 'endDate'];
    for (const sort of cardSorts) {
      for (const order of ['asc', 'desc']) {
        const res = await jsonFetch(`/api/cards?pageSize=5&sort=${sort}&order=${order}`);
        assert.equal(res.status, 200, `${sort}/${order}`);
        assert.ok(Array.isArray(res.body.rows));
        assert.equal(res.body.rows.length, Math.min(5, res.body.total));
      }
    }

    const empDefault = await jsonFetch('/api/employees?pageSize=10');
    assert.equal(empDefault.status, 200);
    const empDefaultIds = empDefault.body.rows.map((r) => r.employeeId);
    assert.deepEqual(empDefaultIds, [...empDefaultIds].sort((a, b) => a - b));

    const empOrderOnly = await jsonFetch('/api/employees?pageSize=10&order=desc');
    assert.equal(empOrderOnly.status, 200);
    const empDescIds = empOrderOnly.body.rows.map((r) => r.employeeId);
    assert.deepEqual(empDescIds, [...empDescIds].sort((a, b) => b - a));

    const cardDefault = await jsonFetch('/api/cards?pageSize=10');
    assert.equal(cardDefault.status, 200);
    const cardDefaultIds = cardDefault.body.rows.map((r) => r.employeeId);
    assert.deepEqual(cardDefaultIds, [...cardDefaultIds].sort((a, b) => a - b));

    const empFiltered = await jsonFetch('/api/employees?pageSize=5&page=1&sort=employeeName&order=asc&status=active');
    assert.equal(empFiltered.status, 200);
    for (const row of empFiltered.body.rows) assert.equal(row.stateCode, 'active');
  });
}
