'use strict';

// 旧门禁软件/控制器卡号仅支持 24 位（最大 2^24-1 = 16777215）。
// 旧软件 DownloadCard 会按低 24 位截断后再与 TEmployee.CardNo 比对，
// 数据库里更大的卡号会导致下发返回“操作的对象不存在”。
const CARD_NO_MAX = 16777215;
const CARD_NO_RANGE_MESSAGE =
  '卡号超过 24 位范围（最大 16777215），旧门禁软件会截断导致无法下发';
const CARD_NO_FORMAT_MESSAGE = '卡号必须是纯数字（0-16777215，24 位范围）';

// 空卡号表示无卡，允许；非空必须是纯数字且数值在 0..16777215。
function cardNoValidationError(cardNo) {
  if (cardNo === undefined || cardNo === null || cardNo === '') return null;
  const value = String(cardNo);
  if (!/^\d+$/.test(value)) return CARD_NO_FORMAT_MESSAGE;
  if (BigInt(value) > BigInt(CARD_NO_MAX)) return CARD_NO_RANGE_MESSAGE;
  return null;
}

module.exports = {
  CARD_NO_MAX,
  CARD_NO_RANGE_MESSAGE,
  CARD_NO_FORMAT_MESSAGE,
  cardNoValidationError
};
