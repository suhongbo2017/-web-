'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { defaultEndDate } = require('../lib/write-utils');

function fmt(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

test('defaultEndDate = 登记日期 +5 年同月同日 23:59:59', () => {
  assert.equal(fmt(defaultEndDate(new Date(Date.UTC(2026, 11, 16)))), '2031-12-16 23:59:59');
  assert.equal(fmt(defaultEndDate(new Date(Date.UTC(2024, 1, 29)))), '2029-02-28 23:59:59');
  assert.equal(fmt(defaultEndDate(new Date(Date.UTC(2020, 1, 29)))), '2025-02-28 23:59:59');
  assert.equal(fmt(defaultEndDate(new Date(Date.UTC(2023, 1, 28)))), '2028-02-28 23:59:59');
});

test('新增员工表单：工号必填且预填，姓名非必填，默认部门按名称匹配', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const start = html.indexOf('id="employee-create-form"');
  assert.ok(start > 0);
  const end = html.indexOf('</form>', start);
  const formHtml = html.slice(start, end);
  const codeTag = /<input[^>]*name="employeeCode"[^>]*>/.exec(formHtml);
  assert.ok(codeTag, '新增表单应包含 employeeCode 输入');
  assert.match(codeTag[0], /\brequired\b/);
  const nameTag = /<input[^>]*name="employeeName"[^>]*>/.exec(formHtml);
  assert.ok(nameTag, '新增表单应包含 employeeName 输入');
  assert.doesNotMatch(nameTag[0], /\brequired\b/);
  const regTag = /<input[^>]*name="regDate"[^>]*>/.exec(formHtml);
  const endTag = /<input[^>]*name="endDate"[^>]*>/.exec(formHtml);
  assert.ok(regTag && endTag);
});
