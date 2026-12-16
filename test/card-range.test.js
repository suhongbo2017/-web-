'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CARD_NO_MAX,
  CARD_NO_RANGE_MESSAGE,
  CARD_NO_FORMAT_MESSAGE,
  cardNoValidationError
} = require('../lib/card-no');

test('卡号范围：空卡号允许，0 与 16777215 边界允许', () => {
  assert.equal(CARD_NO_MAX, 16777215);
  assert.equal(cardNoValidationError(''), null);
  assert.equal(cardNoValidationError(null), null);
  assert.equal(cardNoValidationError(undefined), null);
  assert.equal(cardNoValidationError('0'), null);
  assert.equal(cardNoValidationError('16566218'), null);
  assert.equal(cardNoValidationError('16777215'), null);
  assert.equal(cardNoValidationError('0000016777215'), null);
});

test('卡号范围：超过 24 位返回明确中文提示', () => {
  assert.equal(cardNoValidationError('16777216'), CARD_NO_RANGE_MESSAGE);
  assert.match(CARD_NO_RANGE_MESSAGE, /24 位/);
  assert.match(CARD_NO_RANGE_MESSAGE, /16777215/);
  assert.equal(cardNoValidationError('16800000'), CARD_NO_RANGE_MESSAGE);
  assert.equal(cardNoValidationError('99999999999999999999999999999999999999999999999999'), CARD_NO_RANGE_MESSAGE);
});

test('卡号范围：非纯数字返回 400 类格式错误', () => {
  assert.equal(cardNoValidationError('12A'), CARD_NO_FORMAT_MESSAGE);
  assert.equal(cardNoValidationError('-1'), CARD_NO_FORMAT_MESSAGE);
  assert.equal(cardNoValidationError('12 34'), CARD_NO_FORMAT_MESSAGE);
  assert.equal(cardNoValidationError('1.5'), CARD_NO_FORMAT_MESSAGE);
  assert.match(CARD_NO_FORMAT_MESSAGE, /纯数字/);
});

test('前端卡号输入提示 24 位范围且不限制历史值展示长度', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const createStart = html.indexOf('id="employee-create-form"');
  const createHtml = html.slice(createStart, html.indexOf('</form>', createStart));
  assert.match(createHtml, /name="cardNo"[^>]*max="16777215"/);
  assert.match(createHtml, /≤16777215（24位）/);
  assert.doesNotMatch(createHtml, /name="cardNo"[^>]*maxlength="8"/);

  const editStart = html.indexOf('id="employee-edit-form"');
  const editHtml = html.slice(editStart, html.indexOf('</form>', editStart));
  assert.match(editHtml, /name="cardNo"[^>]*max="16777215"/);
  assert.match(editHtml, /≤16777215（24位）/);
  assert.doesNotMatch(editHtml, /name="cardNo"[^>]*maxlength="8"/);

  const cardStart = html.indexOf('id="card-form"');
  const cardHtml = html.slice(cardStart, html.indexOf('</form>', cardStart));
  assert.match(cardHtml, /name="cardNo"[^>]*max="16777215"/);
  assert.match(cardHtml, /≤16777215（24位）/);
});
