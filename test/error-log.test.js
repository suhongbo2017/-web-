'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { spawnSync } = require('node:child_process');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'access-control-errlog-test-'));
const logDir = path.join(tmpRoot, 'logs');
const configPath = path.join(tmpRoot, 'config.json');
fs.writeFileSync(configPath, JSON.stringify({
  server: { host: '127.0.0.1', port: 0 },
  database: {
    server: '127.0.0.1',
    port: 1688,
    user: 'test_user',
    password: 'ConfigDbSecretValue',
    database: 'AXData'
  }
}, null, 2));

process.env.ACCESS_CONFIG = configPath;
process.env.ACCESS_ERROR_LOG_DIR = logDir;

const { createErrorLog } = require('../lib/error-log');
const errorLog = require('../lib/error-log');
const app = require('../server');

let httpServer;
let baseUrl;

function jsonFetch(pathname, options) {
  return fetch(baseUrl + pathname, options).then(async (res) => {
    let body = null;
    try { body = await res.json(); } catch (err) { /* non-json */ }
    return { status: res.status, body, headers: res.headers };
  });
}

function postJson(pathname, body, extraHeaders) {
  return jsonFetch(pathname, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(extraHeaders || {})
    },
    body: JSON.stringify(body)
  });
}

function withSilencedWarn(fn) {
  const orig = console.warn;
  let calls = 0;
  const messages = [];
  console.warn = (...args) => {
    calls += 1;
    messages.push(args.join(' '));
  };
  try {
    return { result: fn(), calls, messages };
  } finally {
    console.warn = orig;
  }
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
  await require('../lib/db').closePool();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('error-log：递归脱敏密码/token/Cookie/Authorization/连接串与已登记密钥，保留单张卡号', () => {
  const dir = path.join(tmpRoot, 'unit-redact');
  const logger = createErrorLog({ dir });
  logger.addSecret('ConfigSecret-XYZ-123');
  const entry = logger.log({
    level: 'error',
    source: 'http',
    message: 'login password=msgpass123 token=msgtoken456 Authorization: Bearer header-token-789 config ConfigSecret-XYZ-123 ' +
      'DB Server=db;User Id=sa;Password=connpass999; url https://user:urlpass888@example.com',
    stack: 'Error: boom\n    at handler (/app.js?pwd=stackpwd777&token=stacktoken666)',
    context: {
      password: 'ctx-pass-1',
      nested: {
        AESPassword: 'ctx-aes-2',
        UserPassWord: 'ctx-user-3',
        pin: 'ctx-pin-4',
        passwordHash: 'ctx-hash-5',
        token: 'ctx-token-6',
        Cookie: 'session=ctx-cookie-7',
        Authorization: 'Bearer ctx-auth-8',
        connectionString: 'Server=x;Database=y;Uid=sa;Password=ctx-conn-9;',
        passBack: true
      },
      cardNo: '3940431393',
      normal: 'visible-value',
      configDbSecret: 'ConfigDbSecretValue'
    }
  });
  assert.ok(entry);
  assert.equal(entry.context.password, '[REDACTED]');
  assert.equal(entry.context.nested.AESPassword, '[REDACTED]');
  assert.equal(entry.context.nested.UserPassWord, '[REDACTED]');
  assert.equal(entry.context.nested.pin, '[REDACTED]');
  assert.equal(entry.context.nested.passwordHash, '[REDACTED]');
  assert.equal(entry.context.nested.token, '[REDACTED]');
  assert.equal(entry.context.nested.Cookie, '[REDACTED]');
  assert.equal(entry.context.nested.Authorization, '[REDACTED]');
  assert.equal(entry.context.nested.connectionString, '[REDACTED]');
  assert.equal(entry.context.nested.passBack, true);
  assert.equal(entry.context.cardNo, '3940431393');
  assert.equal(entry.context.normal, 'visible-value');
  assert.equal(entry.context.configDbSecret, '[REDACTED]');
  const all = JSON.stringify(entry);
  for (const leaked of [
    'msgpass123', 'msgtoken456', 'header-token-789', 'ConfigSecret-XYZ-123',
    'connpass999', 'urlpass888', 'stackpwd777', 'stacktoken666',
    'ctx-pass-1', 'ctx-aes-2', 'ctx-user-3', 'ctx-pin-4', 'ctx-hash-5',
    'ctx-token-6', 'ctx-cookie-7', 'ctx-auth-8', 'ctx-conn-9', 'ConfigDbSecretValue'
  ]) {
    assert.equal(all.includes(leaked), false, `日志泄露敏感值: ${leaked}`);
  }
  assert.match(entry.message, /\[REDACTED\]/);
  assert.match(entry.stack, /\[REDACTED\]/);
});

test('error-log：内存环形缓冲默认 500 条，超出丢弃最旧', () => {
  const dir = path.join(tmpRoot, 'unit-ring');
  const logger = createErrorLog({ dir });
  assert.equal(logger.opts.memorySize, 500);
  for (let i = 0; i < 510; i += 1) {
    logger.log({ level: 'error', source: 'server', message: `ring-${i}` });
  }
  const p1 = logger.query({ page: 1, pageSize: 200 });
  assert.equal(p1.total, 500);
  assert.equal(p1.rows[0].message, 'ring-509');
  const p3 = logger.query({ page: 3, pageSize: 200 });
  assert.equal(p3.rows.length, 100);
  assert.equal(p3.rows[p3.rows.length - 1].message, 'ring-10');
  const stats = logger.getStats();
  assert.equal(stats.memoryEntries, 500);
  assert.ok(stats.files.some((n) => /^error-\d{4}-\d{2}-\d{2}\.log$/.test(n)));
});

test('error-log：消息/堆栈/context 截断且单条总大小受限，context 仍为合法 JSON', () => {
  const dir = path.join(tmpRoot, 'unit-trunc');
  const logger = createErrorLog({ dir });
  const entry = logger.log({
    level: 'warn',
    source: 'server',
    message: 'M'.repeat(5000),
    stack: 'S'.repeat(9000),
    context: { big: 'C'.repeat(30000), list: Array.from({ length: 200 }, (_, i) => i) }
  });
  assert.ok(Buffer.byteLength(entry.message, 'utf8') <= 2048);
  assert.ok(entry.message.endsWith('...'));
  assert.ok(Buffer.byteLength(entry.stack, 'utf8') <= 4096);
  assert.ok(entry.context && typeof entry.context === 'object' && !Array.isArray(entry.context));
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(entry.context)));
  assert.ok(Buffer.byteLength(JSON.stringify(entry), 'utf8') <= 16384);
  const reread = createErrorLog({ dir });
  const q = reread.query({});
  assert.equal(q.total, 1);
  assert.ok(Buffer.byteLength(q.rows[0].message, 'utf8') <= 2048);
});

test('error-log：按天 JSONL、保留天数清理、单文件上限跳过并告警、写入失败不抛出', () => {
  const baseNow = new Date(2026, 11, 16, 10, 0, 0);
  const dir = path.join(tmpRoot, 'unit-file');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'error-2026-12-06.log'), '{"id":1,"time":"2026-12-06T00:00:00.000Z","message":"old"}\n');
  fs.writeFileSync(path.join(dir, 'error-2026-12-07.log'), '{"id":2,"time":"2026-12-07T00:00:00.000Z","message":"keep"}\n');
  fs.writeFileSync(path.join(dir, 'other-2026-12-01.log'), 'unrelated\n');
  const logger = createErrorLog({ dir, retentionDays: 10, maxFileBytes: 1024, now: () => baseNow });
  assert.equal(fs.existsSync(path.join(dir, 'error-2026-12-06.log')), false, '超过 10 天应删除');
  assert.equal(fs.existsSync(path.join(dir, 'error-2026-12-07.log')), true, '10 天内保留');
  assert.equal(fs.existsSync(path.join(dir, 'other-2026-12-01.log')), true, '非受管文件不动');

  const entry = logger.log({ level: 'error', source: 'db', message: '今日写入' });
  assert.ok(entry);
  const todayFile = path.join(dir, 'error-2026-12-16.log');
  assert.equal(fs.existsSync(todayFile), true);
  const lines = fs.readFileSync(todayFile, 'utf8').trim().split(/\r?\n/);
  assert.equal(JSON.parse(lines[lines.length - 1]).message, '今日写入');

  // 超过单文件上限：跳过写文件 + console 警告 + 内存告警条目
  const silenced = withSilencedWarn(() => {
    for (let i = 0; i < 10; i += 1) logger.log({ level: 'error', source: 'server', message: 'X'.repeat(400) + i });
    return null;
  });
  assert.ok(silenced.calls >= 1, '应输出一次文件上限警告');
  const qOverflow = logger.query({ q: 'file-size-limit' });
  assert.equal(qOverflow.total, 1, '内存中应有一条文件上限告警');
  const qAll = logger.query({ pageSize: 200 });
  assert.ok(qAll.rows.length >= 2);

  // 日志目录无法创建（指向已有文件）时仍返回记录且不抛出
  const notDir = path.join(tmpRoot, 'not-a-dir');
  fs.writeFileSync(notDir, 'x');
  const brokenInit = withSilencedWarn(() => createErrorLog({ dir: notDir }));
  const broken = brokenInit.result;
  const brokenSilenced = withSilencedWarn(() => broken.log({ level: 'error', source: 'server', message: '写入失败也不影响请求' }));
  assert.ok(brokenSilenced.result);
  assert.equal(broken.query({}).total, 1);
  assert.ok(brokenInit.calls >= 1);
});

test('error-log：查询过滤、时间范围与分页（时间倒序）', () => {
  const dir = path.join(tmpRoot, 'unit-query');
  let i = 0;
  const base = Date.parse('2026-12-16T00:00:00.000Z');
  const logger = createErrorLog({ dir, now: () => new Date(base + (i++) * 60000) });
  i = 0; // init/prune 已消耗一次 now()
  logger.log({ level: 'error', source: 'db', message: 'alpha 第一条' });
  logger.log({ level: 'warn', source: 'http', message: 'beta 第二条' });
  logger.log({ level: 'error', source: 'client', message: 'gamma 第三条 token=hidden-token' });
  logger.log({ level: 'warn', source: 'db', message: 'delta 第四条' });

  const all = logger.query({});
  assert.equal(all.total, 4);
  assert.equal(all.rows[0].message, 'delta 第四条');
  assert.equal(all.rows[3].message, 'alpha 第一条');

  assert.equal(logger.query({ level: 'error' }).total, 2);
  assert.equal(logger.query({ source: 'db' }).total, 2);
  assert.equal(logger.query({ level: 'error', source: 'db' }).total, 1);
  assert.equal(logger.query({ q: 'gamma' }).total, 1);
  assert.equal(logger.query({ q: 'hidden-token' }).total, 0, '关键字不应命中已脱敏原值');

  const fromIso = new Date(base + 60000).toISOString();
  const toIso = new Date(base + 120000).toISOString();
  const ranged = logger.query({ from: fromIso, to: toIso });
  assert.equal(ranged.total, 2);
  assert.equal(ranged.rows[0].message, 'gamma 第三条 token=[REDACTED]');

  const p1 = logger.query({ page: 1, pageSize: 2 });
  assert.equal(p1.total, 4);
  assert.equal(p1.rows.length, 2);
  assert.equal(p1.totalPages, 2);
  const p2 = logger.query({ page: 2, pageSize: 2 });
  assert.equal(p2.rows.length, 2);
  assert.equal(p2.rows[1].message, 'alpha 第一条');
});

test('API /api/error-logs：筛选分页、脱敏、CSV 导出与注入转义', async () => {
  errorLog.clear();
  errorLog.log({
    level: 'error', source: 'db', message: '数据库查询失败：password=dbsecret999',
    stack: 'Error: db fail\n    at query', context: { operation: 'query', password: 'dbsecret999', cardNo: '123456' }
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  errorLog.log({
    level: 'warn', source: 'control-download', message: '批量下发失败 cardCount=2',
    context: { operation: 'downloadCards', cardCount: 2 }
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const post = await postJson('/api/client-errors', {
    message: '前端异常 token=clienttoken888', stack: 'Error: front\n    at app.js:1:2',
    url: 'http://127.0.0.1:8099/', line: 12, col: 3, source: 'client'
  });
  assert.equal(post.status, 204);

  const list = await jsonFetch('/api/error-logs');
  assert.equal(list.status, 200);
  assert.equal(typeof list.body.total, 'number');
  assert.equal(list.body.page, 1);
  assert.equal(list.body.pageSize, 50);
  assert.ok(Array.isArray(list.body.rows));
  assert.ok(list.body.total >= 3);
  const newest = list.body.rows[0];
  assert.equal(newest.source, 'client');
  assert.equal(newest.level, 'error');
  assert.ok(newest.time && newest.id !== undefined);
  assert.ok(newest.stack.includes('app.js'));
  assert.equal(newest.context.line, 12);
  assert.equal(newest.context.col, 3);
  assert.equal(JSON.stringify(list.body).includes('clienttoken888'), false);
  assert.equal(JSON.stringify(list.body).includes('dbsecret999'), false);

  const byLevel = await jsonFetch('/api/error-logs?level=warn');
  assert.equal(byLevel.status, 200);
  assert.ok(byLevel.body.rows.every((r) => r.level === 'warn'));
  const bySource = await jsonFetch('/api/error-logs?source=control-download');
  assert.ok(bySource.body.total >= 1);
  assert.ok(bySource.body.rows.every((r) => r.source === 'control-download'));
  const byQ = await jsonFetch('/api/error-logs?q=' + encodeURIComponent('批量下发'));
  assert.ok(byQ.body.total >= 1);
  assert.ok(byQ.body.rows.every((r) => r.message.includes('批量下发')));
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const byDate = await jsonFetch(`/api/error-logs?from=${today}&to=${today}`);
  assert.equal(byDate.status, 200);
  assert.ok(byDate.body.total >= 3);
  const future = await jsonFetch('/api/error-logs?from=2099-01-01');
  assert.equal(future.body.total, 0);
  const page1 = await jsonFetch('/api/error-logs?page=1&pageSize=1');
  assert.equal(page1.body.rows.length, 1);
  assert.equal(page1.body.pageSize, 1);
  const page2 = await jsonFetch('/api/error-logs?page=2&pageSize=1');
  assert.equal(page2.body.rows.length, 1);
  assert.notEqual(page1.body.rows[0].id, page2.body.rows[0].id);

  for (const bad of [
    '/api/error-logs?level=debug',
    '/api/error-logs?source=unknown',
    '/api/error-logs?from=not-a-date',
    '/api/error-logs?page=0',
    '/api/error-logs?pageSize=201',
    '/api/error-logs?format=xml',
    '/api/error-logs?level=error&level=warn'
  ]) {
    const res = await jsonFetch(bad);
    assert.equal(res.status, 400, bad);
    assert.ok(res.body && typeof res.body.error === 'string');
  }

  errorLog.log({ level: 'error', source: 'server', message: '=SUM(A1:A2)', context: { formula: '+cmd|calc' } });
  const csv = await fetch(baseUrl + '/api/error-logs/export.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type') || '', /text\/csv/);
  assert.equal(csv.headers.get('x-export-rows'), String((await jsonFetch('/api/error-logs')).body.total));
  const csvBytes = Buffer.from(await csv.arrayBuffer());
  assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'CSV 应带 UTF-8 BOM');
  const csvText = csvBytes.toString('utf8');
  assert.ok(csvText.includes("'=SUM(A1:A2)"), 'CSV 公式注入应加前缀单引号');
  assert.ok(csvText.includes('ID,时间,级别,来源,消息'));
  const csv2 = await fetch(baseUrl + '/api/error-logs?format=csv&level=warn');
  assert.equal(csv2.status, 200);
  const csv2Text = await csv2.text();
  assert.ok(csv2Text.includes('warn'));
  assert.equal(csv2Text.includes('front'), false);
});

test('API /api/error-logs：清空（内存+受管文件）并记录操作、非白名单方法 405', async () => {
  errorLog.log({ level: 'error', source: 'server', message: 'await clear' });
  const dummyOld = path.join(logDir, 'error-2020-01-01.log');
  fs.writeFileSync(dummyOld, '{"id":1,"message":"old"}\n');

  assert.equal((await jsonFetch('/api/error-logs', { method: 'PUT' })).status, 405);
  assert.equal((await postJson('/api/error-logs', {})).status, 405);

  const cleared = await jsonFetch('/api/error-logs', { method: 'DELETE' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.ok, true);
  assert.ok(cleared.body.clearedEntries >= 1);
  assert.ok(cleared.body.deletedFiles >= 1);
  assert.equal(fs.existsSync(dummyOld), false, '清空应删除全部受管日志文件');

  const afterClear = await jsonFetch('/api/error-logs');
  assert.equal(afterClear.status, 200);
  assert.equal(afterClear.body.total, 0);
  assert.deepEqual(afterClear.body.rows, []);

  const managedFiles = fs.readdirSync(logDir).filter((n) => /^error-\d{4}-\d{2}-\d{2}\.log$/.test(n));
  assert.equal(managedFiles.length, 1, '清空后仅保留当日一条操作记录文件');
  const opText = fs.readFileSync(path.join(logDir, managedFiles[0]), 'utf8');
  assert.ok(opText.includes('错误日志已清空'));
  assert.ok(opText.includes('"operation":"clear"'));

  const cleared2 = await postJson('/api/error-logs/clear', {});
  assert.equal(cleared2.status, 200);
  assert.equal((await jsonFetch('/api/error-logs')).body.total, 0);
});

test('POST /api/client-errors：只接受 JSON、字段与长度校验、限流 30 条/分钟', async () => {
  app.resetClientErrorRateLimit();
  const text = await fetch(baseUrl + '/api/client-errors', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'not json'
  });
  assert.equal(text.status, 415);

  const badCases = [
    {},
    { message: '   ' },
    { message: 'ok', extra: 1 },
    { message: 'a'.repeat(2049) },
    { message: 'ok', stack: 's'.repeat(4097) },
    { message: 'ok', url: 'u'.repeat(1025) },
    { message: 'ok', line: -1 },
    { message: 'ok', col: 'x' },
    { message: 'ok', source: 'server' }
  ];
  for (const body of badCases) {
    const res = await postJson('/api/client-errors', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }

  app.resetClientErrorRateLimit();
  const ok = await postJson('/api/client-errors', {
    message: '限流测试 message', stack: 'Error: rate', url: 'http://127.0.0.1/app.js', line: 1, col: 2, source: 'client'
  }, { 'X-Request-Id': 'req-client-1' });
  assert.equal(ok.status, 204);
  const row = (await jsonFetch('/api/error-logs?source=client&q=' + encodeURIComponent('限流测试'))).body.rows[0];
  assert.ok(row);
  assert.equal(row.requestId, 'req-client-1');
  assert.equal(row.context.line, 1);
  assert.equal(row.context.col, 2);
  assert.equal(row.context.url, 'http://127.0.0.1/app.js');

  app.resetClientErrorRateLimit();
  for (let i = 0; i < 30; i += 1) {
    const res = await postJson('/api/client-errors', { message: `rate-${i}` });
    assert.equal(res.status, 204, `第 ${i + 1} 条应通过`);
  }
  const limited = await postJson('/api/client-errors', { message: 'rate-over-limit' });
  assert.equal(limited.status, 429);
  assert.match(limited.body.error, /频繁/);
  app.resetClientErrorRateLimit();
});

test('500 捕获：全局错误中间件记录 err/stack/context（脱敏），4xx 默认不记录', async () => {
  errorLog.clear();
  const mini = express();
  mini.use((req, res, next) => { req._startedAt = Date.now(); next(); });
  mini.get('/boom', (req, res) => {
    const err = new Error('boom password=super-secret-value token=url-token-should-redact');
    err.status = 500;
    throw err;
  });
  mini.get('/bad', (req, res) => {
    const err = new Error('bad request password=bad-secret');
    err.status = 400;
    throw err;
  });
  mini.use(app.errorMiddleware);
  const miniServer = mini.listen(0, '127.0.0.1');
  await new Promise((resolve) => miniServer.once('listening', resolve));
  const miniUrl = `http://127.0.0.1:${miniServer.address().port}`;
  try {
    const boom = await fetch(miniUrl + '/boom?token=querysecret123&ok=1', {
      headers: { 'X-Request-Id': 'req-500-test' }
    });
    assert.equal(boom.status, 500);
    const boomBody = await boom.json();
    assert.equal(boomBody.error, '查询失败，请检查服务日志或数据库连接');

    const bad = await fetch(miniUrl + '/bad');
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.error, 'bad request password=bad-secret');
  } finally {
    if (typeof miniServer.closeAllConnections === 'function') miniServer.closeAllConnections();
    await new Promise((resolve) => miniServer.close(resolve));
  }

  const logs = await jsonFetch('/api/error-logs?source=http');
  assert.equal(logs.status, 200);
  assert.equal(logs.body.total, 1, '默认仅记录 500，4xx 不记录');
  const entry = logs.body.rows[0];
  assert.equal(entry.level, 'error');
  assert.equal(entry.requestId, 'req-500-test');
  assert.equal(entry.context.method, 'GET');
  assert.equal(entry.context.status, 500);
  assert.equal(entry.context.query.ok, '1');
  assert.equal(entry.context.query.token, '[REDACTED]');
  assert.ok(entry.stack.includes('boom password='));
  assert.ok(entry.stack.includes('Error'));
  const all = JSON.stringify(entry);
  for (const leaked of ['super-secret-value', 'url-token-should-redact', 'querysecret123', 'bad-secret']) {
    assert.equal(all.includes(leaked), false, `500 日志泄露: ${leaked}`);
  }
  assert.ok(entry.context.url.includes('token=[REDACTED]'));
});

test('进程异常：uncaughtException/unhandledRejection 记录 source=uncaught 后保持非零退出（exit 1）', () => {
  const root = path.resolve(__dirname, '..');
  const runChild = (name, code) => {
    const childDir = path.join(tmpRoot, `child-${name}`);
    const res = spawnSync(process.execPath, ['-e', code], {
      cwd: root,
      env: { ...process.env, ACCESS_ERROR_LOG_DIR: childDir },
      encoding: 'utf8',
      timeout: 10000
    });
    const files = fs.existsSync(childDir)
      ? fs.readdirSync(childDir).filter((n) => /^error-\d{4}-\d{2}-\d{2}\.log$/.test(n))
      : [];
    const text = files.length ? fs.readFileSync(path.join(childDir, files[0]), 'utf8') : '';
    return { status: res.status, stderr: res.stderr, text };
  };

  const uncaught = runChild('uncaught', `
    const { installProcessHandlers } = require('./lib/error-log');
    installProcessHandlers();
    setTimeout(() => { throw new Error('child-uncaught password=childsecret123'); }, 10);
  `);
  assert.equal(uncaught.status, 1, 'uncaughtException 应保持 exit code 1');
  assert.match(uncaught.stderr, /child-uncaught/);
  assert.ok(uncaught.text.includes('"source":"uncaught"'));
  assert.ok(uncaught.text.includes('未捕获异常'));
  assert.equal(uncaught.text.includes('childsecret123'), false);

  const rejection = runChild('rejection', `
    const { installProcessHandlers } = require('./lib/error-log');
    installProcessHandlers();
    Promise.reject(new Error('child-rejection token=childtoken456'));
  `);
  assert.equal(rejection.status, 1, 'unhandledRejection 应保持 exit code 1');
  assert.ok(rejection.text.includes('"source":"uncaught"'));
  assert.ok(rejection.text.includes('未处理的 Promise 拒绝'));
  assert.equal(rejection.text.includes('childtoken456'), false);
});

test('control-download 校验失败记录 warn；批量仅记录数量不记录卡号列表', async () => {
  errorLog.clear();
  const r1 = await postJson('/api/download/card', { controlId: 0 });
  assert.equal(r1.status, 400);
  const logs1 = await jsonFetch('/api/error-logs?source=control-download');
  assert.ok(logs1.body.total >= 1);
  const single = logs1.body.rows[0];
  assert.equal(single.level, 'warn');
  assert.equal(single.source, 'control-download');
  assert.equal(single.context.operation, 'downloadCard');
  assert.equal(single.context.cmd, 'DownloadCard');
  assert.equal(single.context.controlId, 0);

  const r2 = await postJson('/api/download/cards', { cards: ['111111', '222222'], controlIds: [] });
  assert.equal(r2.status, 400);
  const logs2 = await jsonFetch('/api/error-logs?source=control-download&q=' + encodeURIComponent('downloadCards'));
  assert.ok(logs2.body.total >= 1);
  const batch = logs2.body.rows[0];
  assert.equal(batch.context.operation, 'downloadCards');
  assert.equal(batch.context.cardCount, 2);
  assert.equal(batch.context.controllerCount, 0);
  assert.equal('cards' in batch.context, false);
  assert.equal(JSON.stringify(batch).includes('111111'), false);
  assert.equal(JSON.stringify(batch).includes('222222'), false);
});
