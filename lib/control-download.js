'use strict';

const { query, sql, config } = require('./db');
const errorLog = require('./error-log');
const {
  ControlError,
  getControlStatus,
  sendControlCommand,
  sendControlCommandUnlocked,
  withControlLock
} = require('./control-udp');

const MAX_BATCH_CARDS = 50;
const MAX_BATCH_CONTROLLERS = 10;

// 记录下发失败（含校验/未启用/超时/应答失败）。批量操作只记录数量，不记录整批卡号列表。
function logDownloadFailure(operation, err, extra) {
  if (!(err instanceof ControlError) || err.errorLogged) return;
  const details = err.details || {};
  const status = err.status || 502;
  const context = Object.assign({
    operation,
    status,
    elapsedMs: details.elapsedMs === undefined ? 0 : details.elapsedMs
  }, extra || {});
  for (const k of Object.keys(context)) {
    if (context[k] === undefined) delete context[k];
  }
  if (context.cmd === undefined && details.cmd !== undefined) context.cmd = details.cmd;
  if (context.target === undefined && details.target !== undefined) context.target = details.target;
  if (context.controlId === undefined && details.controlId !== undefined) context.controlId = details.controlId;
  if (details.card !== undefined) context.cardNo = details.card;
  else if (context.cardNo === undefined && details.cardNo !== undefined) context.cardNo = details.cardNo;
  if (details.timedOut) context.timedOut = true;
  if (details.attempts !== undefined) context.attempts = details.attempts;
  if (details.busy) context.busy = true;
  errorLog.log({
    level: status === 502 || status === 500 ? 'error' : 'warn',
    source: 'control-download',
    message: `门禁数据下发失败（${operation}）：${err.message}`,
    stack: err.stack,
    context
  });
  err.errorLogged = true;
}

async function withDownloadFailureLog(operation, extra, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ControlError) {
      try {
        logDownloadFailure(operation, err, extra);
      } catch (logErr) { /* 日志失败不影响下发错误返回 */ }
    }
    throw err;
  }
}

// 仅查询 TUser 的账号标识列；绝不查询/返回/记录 UserPassWord。
async function loadAccounts() {
  const rows = await query('SELECT UserID, UserCode, UserName FROM TUser ORDER BY UserID');
  return rows.map((r) => ({
    userId: r.UserID,
    userCode: r.UserCode === null || r.UserCode === undefined ? '' : String(r.UserCode),
    userName: r.UserName === null || r.UserName === undefined ? null : String(r.UserName)
  }));
}

async function loadControllers() {
  const rows = await query('SELECT ControlID, Name, Enable, Online FROM TControl ORDER BY ControlID');
  return rows.map((r) => ({
    controlId: r.ControlID,
    name: r.Name === null || r.Name === undefined ? '' : String(r.Name),
    enable: !!r.Enable,
    online: !!r.Online
  }));
}

function selectAccount(accounts) {
  if (!accounts.length) {
    return { account: null, error: 'TUser 表中没有可用的门禁软件登录账号，无法下发' };
  }
  const c = (config && config.control) || {};
  const hasId = c.userId !== undefined && c.userId !== null && c.userId !== '';
  const hasCode = c.userCode !== undefined && c.userCode !== null && String(c.userCode).trim() !== '';
  if (!hasId && !hasCode) {
    return { account: { ...accounts[0], source: 'tuser' }, error: null };
  }
  let userId = null;
  if (hasId) {
    userId = Number(c.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return { account: null, error: 'config.json control.userId 必须是正整数' };
    }
  }
  const userCode = hasCode ? String(c.userCode) : null;
  const matched = accounts.filter((a) =>
    (!hasId || a.userId === userId) && (!hasCode || a.userCode === userCode));
  if (!matched.length) {
    return {
      account: null,
      error: `config.json 指定的门禁账号（userId=${hasId ? userId : '未指定'}, userCode=${hasCode ? userCode : '未指定'}）在 TUser 中不存在`
    };
  }
  return { account: { ...matched[0], source: 'config' }, error: null };
}

async function resolveAccountForCommand() {
  const accounts = await loadAccounts();
  const sel = selectAccount(accounts);
  if (!sel.account) throw new ControlError(503, sel.error || '未找到可用的门禁软件账号');
  return sel.account;
}

async function resolveController(controlId) {
  const rows = await query(
    'SELECT TOP 1 ControlID, Name FROM TControl WHERE ControlID = @controlId',
    [{ name: 'controlId', type: sql.Int, value: controlId }]
  );
  if (!rows.length) {
    throw new ControlError(404, `控制器不存在（ControlID=${controlId}）`);
  }
  const r = rows[0];
  return {
    controlId: r.ControlID,
    name: r.Name === null || r.Name === undefined ? '' : String(r.Name)
  };
}

async function resolveCard(cardNo) {
  const rows = await query(
    `SELECT TOP 1 EmployeeID, CardNo, EmployeeName, EmployeeCode, EmpEnable, isBlackCard
     FROM TEmployee
     WHERE CardNo = @cardNo AND Deleted = 0`,
    [{ name: 'cardNo', type: sql.NVarChar(50), value: cardNo }]
  );
  if (!rows.length) {
    throw new ControlError(404, `未在 TEmployee 中找到卡号 ${cardNo} 对应的有效员工卡片`);
  }
  const r = rows[0];
  return {
    cardNo: String(r.CardNo),
    employeeId: r.EmployeeID,
    employeeName: r.EmployeeName || null,
    employeeCode: r.EmployeeCode || null,
    empEnable: !!r.EmpEnable,
    blacklisted: !!r.isBlackCard
  };
}

function validateBatchBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ControlError(400, '请求体必须是 JSON 对象');
  }
  const allowed = ['cards', 'controlIds'];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new ControlError(400, `不支持的请求字段：${key}（仅接受 ${allowed.join('、')}）`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'cards')) {
    throw new ControlError(400, '缺少必填字段 cards');
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'controlIds')) {
    throw new ControlError(400, '缺少必填字段 controlIds');
  }
  if (!Array.isArray(body.cards)) {
    throw new ControlError(400, 'cards 必须是卡号字符串数组');
  }
  if (!Array.isArray(body.controlIds)) {
    throw new ControlError(400, 'controlIds 必须是控制器 ID 整数数组');
  }

  const cards = [];
  const seenCards = new Set();
  for (const item of body.cards) {
    if (typeof item !== 'string' || !/^\d{1,50}$/.test(item)) {
      throw new ControlError(400, 'cards 中的卡号必须是 1-50 位数字字符串');
    }
    if (!seenCards.has(item)) {
      seenCards.add(item);
      cards.push(item);
    }
  }
  if (!cards.length) {
    throw new ControlError(400, 'cards 不能为空，至少选择 1 张有效卡片');
  }
  if (cards.length > MAX_BATCH_CARDS) {
    throw new ControlError(400, `一次最多下发 ${MAX_BATCH_CARDS} 张卡片（去重后 ${cards.length} 张）`);
  }

  const controlIds = [];
  const seenControls = new Set();
  for (const item of body.controlIds) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 2147483647) {
      throw new ControlError(400, 'controlIds 中的控制器 ID 必须是非负整数');
    }
    if (item === 0) {
      throw new ControlError(400, 'controlIds 不支持 0：必须逐台列出具体控制器 ID（正整数），以便返回每台结果');
    }
    if (!seenControls.has(item)) {
      seenControls.add(item);
      controlIds.push(item);
    }
  }
  if (!controlIds.length) {
    throw new ControlError(400, 'controlIds 不能为空：不支持用空数组表示全部控制器，请逐台列出控制器 ID');
  }
  if (controlIds.length > MAX_BATCH_CONTROLLERS) {
    throw new ControlError(400, `一次最多下发 ${MAX_BATCH_CONTROLLERS} 台控制器（去重后 ${controlIds.length} 台）`);
  }
  return { cards, controlIds };
}

async function resolveCardsForBatch(cardNos) {
  const params = cardNos.map((cardNo, idx) => ({
    name: `card${idx}`,
    type: sql.NVarChar(50),
    value: cardNo
  }));
  const placeholders = params.map((p) => `@${p.name}`).join(', ');
  const rows = await query(
    `SELECT EmployeeID, CardNo, EmployeeName, EmployeeCode, EmpEnable, isBlackCard
     FROM TEmployee
     WHERE Deleted = 0 AND CardNo IN (${placeholders})
     ORDER BY EmployeeID`,
    params
  );
  const byCard = new Map();
  for (const r of rows) {
    const key = String(r.CardNo);
    if (byCard.has(key)) continue;
    byCard.set(key, {
      cardNo: key,
      employeeId: r.EmployeeID,
      employeeName: r.EmployeeName || null,
      employeeCode: r.EmployeeCode || null,
      empEnable: !!r.EmpEnable,
      blacklisted: !!r.isBlackCard
    });
  }
  const missing = cardNos.filter((c) => !byCard.has(c));
  if (missing.length) {
    throw new ControlError(400, `以下卡号不存在或已删除，未发送任何指令：${missing.join('、')}`, {
      missingCards: missing
    });
  }
  return cardNos.map((c) => byCard.get(c));
}

async function resolveControllersForBatch(controlIds) {
  const controllers = [];
  const missing = [];
  for (const controlId of controlIds) {
    try {
      controllers.push(await resolveController(controlId));
    } catch (err) {
      if (err instanceof ControlError && err.status === 404) missing.push(controlId);
      else throw err;
    }
  }
  if (missing.length) {
    throw new ControlError(404, `控制器不存在（ControlID=${missing.join('、')}）`, {
      missingControlIds: missing
    });
  }
  return controllers;
}

function extractReplyNote(reply) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  for (const key of ['Note', 'note', 'Message', 'message', 'Msg']) {
    const v = reply[key];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return null;
}

function validateBody(body, { allowCard, allowZero }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ControlError(400, '请求体必须是 JSON 对象');
  }
  const allowed = allowCard ? ['controlId', 'cardNo'] : ['controlId'];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new ControlError(400, `不支持的请求字段：${key}（仅接受 ${allowed.join('、')}）`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'controlId')) {
    throw new ControlError(400, '缺少必填字段 controlId');
  }
  const controlId = body.controlId;
  if (typeof controlId !== 'number' || !Number.isInteger(controlId) || controlId < 0 || controlId > 2147483647) {
    throw new ControlError(400, 'controlId 必须是非负整数');
  }
  if (!allowZero && controlId === 0) {
    throw new ControlError(400, '该命令必须指定具体控制器（controlId 必须为正整数）；全部控制器请使用“下发指定卡”或由页面逐台下发');
  }
  let cardNo = null;
  if (allowCard) {
    if (!Object.prototype.hasOwnProperty.call(body, 'cardNo')) {
      throw new ControlError(400, '缺少必填字段 cardNo');
    }
    if (typeof body.cardNo !== 'string' || !/^\d{1,50}$/.test(body.cardNo)) {
      throw new ControlError(400, 'cardNo 必须是 1-50 位数字字符串');
    }
    cardNo = body.cardNo;
  }
  return { controlId, cardNo };
}

async function runCommand(cmd, fields, meta, messageOverride, sender) {
  try {
    const result = await (sender || sendControlCommand)(cmd, fields);
    return {
      ok: true,
      cmd,
      target: fields.Target,
      controlId: fields.ControlID,
      ...(fields.Card !== undefined ? { card: fields.Card } : {}),
      result: result.result,
      reply: result.reply,
      rawReply: result.rawReply,
      elapsedMs: result.elapsedMs,
      attempts: result.attempts,
      message: messageOverride || result.message,
      ...meta
    };
  } catch (err) {
    if (err instanceof ControlError) {
      const details = err.details || {};
      err.details = {
        ok: false,
        cmd,
        target: fields.Target,
        controlId: fields.ControlID,
        ...(fields.Card !== undefined ? { card: fields.Card } : {}),
        result: details.result === undefined ? null : details.result,
        reply: details.reply === undefined ? null : details.reply,
        rawReply: details.rawReply === undefined ? null : details.rawReply,
        elapsedMs: details.elapsedMs === undefined ? 0 : details.elapsedMs,
        ...details,
        ...meta
      };
      err.expose = true;
    }
    throw err;
  }
}

async function getDownloadStatus() {
  const [status, controllers, accounts] = await Promise.all([
    getControlStatus(),
    loadControllers(),
    loadAccounts()
  ]);
  const sel = selectAccount(accounts);
  return {
    ok: true,
    ...status,
    commands: ['DownloadCards', 'DownloadCard', 'Update'],
    controllers,
    accounts,
    selectedAccount: sel.account,
    accountError: sel.error
  };
}

async function downloadAllCards(body) {
  return withDownloadFailureLog('downloadAllCards', {
    cmd: 'DownloadCards',
    controlId: body && typeof body === 'object' ? body.controlId : undefined
  }, async () => {
    const { controlId } = validateBody(body, { allowCard: false, allowZero: false });
    const [controller, account] = await Promise.all([
      resolveController(controlId),
      resolveAccountForCommand()
    ]);
    return runCommand('DownloadCards', {
      ControlID: controller.controlId,
      Target: controller.name,
      UserCode: account.userCode,
      UserID: account.userId
    }, { controllerName: controller.name });
  });
}

async function downloadCard(body) {
  return withDownloadFailureLog('downloadCard', {
    cmd: 'DownloadCard',
    controlId: body && typeof body === 'object' ? body.controlId : undefined,
    cardNo: body && typeof body === 'object' && typeof body.cardNo === 'string' ? body.cardNo.slice(0, 50) : undefined
  }, async () => {
    const { controlId, cardNo } = validateBody(body, { allowCard: true, allowZero: true });
    const card = await resolveCard(cardNo);
    let controller = null;
    if (controlId > 0) controller = await resolveController(controlId);
    const account = await resolveAccountForCommand();
    const target = controller ? controller.name : '';
    const meta = {
      card: cardNo,
      ...(controller ? { controllerName: controller.name } : { allControllers: true }),
      ...(card.empEnable ? {} : { warning: '该员工当前为停用状态，仍按卡号下发' })
    };
    const message = controlId === 0
      ? '下发成功（Result=-1，ControlID=0 表示全部控制器）'
      : undefined;
    return runCommand('DownloadCard', {
      ControlID: controlId,
      Target: target,
      UserCode: account.userCode,
      UserID: account.userId,
      Card: cardNo
    }, meta, message);
  });
}

async function downloadCards(body) {
  return withDownloadFailureLog('downloadCards', {
    cmd: 'DownloadCard',
    cardCount: body && typeof body === 'object' && Array.isArray(body.cards) ? body.cards.length : undefined,
    controllerCount: body && typeof body === 'object' && Array.isArray(body.controlIds) ? body.controlIds.length : undefined
  }, async () => {
    const { cards, controlIds } = validateBatchBody(body);
    const [resolvedCards, controllers, account] = await Promise.all([
      resolveCardsForBatch(cards),
      resolveControllersForBatch(controlIds),
      resolveAccountForCommand()
    ]);

    return withControlLock(async () => {
      const status = await getControlStatus();
      if (status.listening && status.listening.detectionAvailable && !status.enabled) {
        const hint = status.enableHint || '门禁软件控制接口未启用';
        throw new ControlError(503, hint, {
          hint,
          port: status.port,
          listening: status.listening
        });
      }

      const results = [];
      let successCount = 0;
      let failureCount = 0;
      for (const card of resolvedCards) {
        for (const controller of controllers) {
          const meta = {
            card: card.cardNo,
            cardNo: card.cardNo,
            employeeName: card.employeeName,
            controlId: controller.controlId,
            controllerName: controller.name,
            ...(card.empEnable ? {} : { warning: '该员工当前为停用状态，仍按卡号下发' })
          };
          try {
            const data = await runCommand('DownloadCard', {
              ControlID: controller.controlId,
              Target: controller.name,
              UserCode: account.userCode,
              UserID: account.userId,
              Card: card.cardNo
            }, meta, undefined, (cmd, fields) => sendControlCommandUnlocked(cmd, fields, { suppressLog: true }));
            results.push({
              cardNo: card.cardNo,
              employeeName: card.employeeName,
              controlId: controller.controlId,
              controllerName: controller.name,
              ok: true,
              cmd: 'DownloadCard',
              result: data.result,
              note: extractReplyNote(data.reply) || data.message,
              message: data.message,
              elapsedMs: data.elapsedMs,
              reply: data.reply,
              rawReply: data.rawReply,
              ...(data.warning ? { warning: data.warning } : {})
            });
            successCount += 1;
          } catch (err) {
            if (!(err instanceof ControlError)) throw err;
            const details = err.details || {};
            const elapsedMs = details.elapsedMs === undefined ? 0 : details.elapsedMs;
            const reply = details.reply === undefined ? null : details.reply;
            results.push({
              cardNo: card.cardNo,
              employeeName: card.employeeName,
              controlId: controller.controlId,
              controllerName: controller.name,
              ok: false,
              cmd: 'DownloadCard',
              result: details.result === undefined ? null : details.result,
              note: extractReplyNote(reply) || err.message,
              message: err.message,
              elapsedMs,
              reply,
              rawReply: details.rawReply === undefined ? null : details.rawReply,
              ...(details.warning ? { warning: details.warning } : {})
            });
            failureCount += 1;
          }
        }
      }

      if (failureCount > 0) {
        try {
          errorLog.log({
            level: successCount === 0 ? 'error' : 'warn',
            source: 'control-download',
            message: `批量下发完成但存在失败：共 ${results.length} 条，成功 ${successCount} 条，失败 ${failureCount} 条`,
            context: {
              operation: 'downloadCards',
              cmd: 'DownloadCard',
              cardCount: resolvedCards.length,
              controllerCount: controllers.length,
              total: results.length,
              successCount,
              failureCount
            }
          });
        } catch (logErr) { /* 日志失败不影响返回结果 */ }
      }

      return {
        ok: failureCount === 0,
        total: results.length,
        cardCount: resolvedCards.length,
        controllerCount: controllers.length,
        successCount,
        failureCount,
        results
      };
    });
  });
}

async function updateController(body) {
  return withDownloadFailureLog('updateController', {
    cmd: 'Update',
    controlId: body && typeof body === 'object' ? body.controlId : undefined
  }, async () => {
    const { controlId } = validateBody(body, { allowCard: false, allowZero: false });
    const [controller, account] = await Promise.all([
      resolveController(controlId),
      resolveAccountForCommand()
    ]);
    return runCommand('Update', {
      ControlID: controller.controlId,
      Target: controller.name,
      UserCode: account.userCode,
      UserID: account.userId
    }, { controllerName: controller.name });
  });
}

module.exports = {
  getDownloadStatus,
  downloadAllCards,
  downloadCard,
  downloadCards,
  updateController,
  selectAccount
};
