'use strict';

const { query, sql, config } = require('./db');
const { ControlError, getControlStatus, sendControlCommand } = require('./control-udp');

// 仅查询 TUser 的账号标识列；绝不查询/返回 UserPassWord，也不写日志。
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

async function runCommand(cmd, fields, meta, messageOverride) {
  try {
    const result = await sendControlCommand(cmd, fields);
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
}

async function downloadCard(body) {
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
}

async function updateController(body) {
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
}

module.exports = {
  getDownloadStatus,
  downloadAllCards,
  downloadCard,
  updateController,
  selectAccount
};
