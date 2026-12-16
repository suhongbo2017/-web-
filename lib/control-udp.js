'use strict';

const fs = require('fs');
const dgram = require('dgram');
const { execFile } = require('child_process');
const { config } = require('./db');
const errorLog = require('./error-log');

const DEFAULT_CONTROL_PORT = 8005;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_BIND_HOST = '0.0.0.0';
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_RETRIES = 0;
const DEFAULT_RETRY_DELAY_MS = 200;
const DEFAULT_CONFIG_INI = 'D:\\Program Files\\access\\智能门禁管理系统\\Config.ini';

// 官方“门禁软件控制接口”中仅数据下发的三种命令；开门/关门/锁门/报警等控制命令不在本模块白名单内。
const ALLOWED_COMMANDS = Object.freeze(['DownloadCards', 'DownloadCard', 'Update']);
const ALLOWED_COMMAND_SET = new Set(ALLOWED_COMMANDS);

class ControlError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'ControlError';
    this.status = status;
    this.details = details || {};
  }
}

// 下发失败/超时/未启用等错误写入错误日志；不记录整批卡号，只保留单张 Card（如有）。
function logControlFailure(cmd, fields, err) {
  if (!(err instanceof ControlError) || err.errorLogged) return;
  const details = err.details || {};
  const status = err.status || 502;
  const context = {
    operation: 'control-command',
    cmd: cmd || null,
    status,
    elapsedMs: details.elapsedMs === undefined ? 0 : details.elapsedMs
  };
  if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
    if (fields.Target !== undefined) context.target = fields.Target;
    if (fields.ControlID !== undefined) context.controlId = fields.ControlID;
    if (fields.Card !== undefined) context.cardNo = fields.Card;
  }
  if (details.timedOut) context.timedOut = true;
  if (details.attempts !== undefined) context.attempts = details.attempts;
  if (details.busy) context.busy = true;
  if (details.port && typeof details.port === 'object') context.port = details.port.port;
  errorLog.log({
    level: status === 502 || status === 500 ? 'error' : 'warn',
    source: 'control-download',
    message: `门禁软件下发失败（${cmd || '未知指令'}）：${err.message}`,
    stack: err.stack,
    context
  });
  err.errorLogged = true;
}

function envValue(name) {
  const v = process.env[name];
  if (v === undefined || v === null || String(v).trim() === '') return null;
  return String(v).trim();
}

function parsePortValue(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 2 || n > 65535) return null;
  return n;
}

function intOption(raw, min, max, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function parseIniServerPort(text) {
  let section = '';
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'runconfig') continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (key !== 'serverport') continue;
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!/^\d+$/.test(val)) return null;
    const n = Number(val);
    return n >= 2 && n <= 65535 ? n : null;
  }
  return null;
}

// 只读取旧软件 Config.ini 的 [RUNCONFIG] ServerPort；不修改文件，不解析或输出其它配置项。
function readConfigIni(iniPath) {
  const result = { path: iniPath, exists: false, serverPort: null, error: null };
  let buf;
  try {
    buf = fs.readFileSync(iniPath);
    result.exists = true;
  } catch (err) {
    if (err && err.code !== 'ENOENT') result.error = err.code || '读取失败';
    return result;
  }
  let text;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    text = buf.slice(2).toString('utf16le');
  } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    text = buf.slice(3).toString('utf8');
  } else {
    text = buf.toString('utf8');
  }
  result.serverPort = parseIniServerPort(text);
  return result;
}

function resolveControlSettings() {
  const c = (config && config.control) || {};
  const iniPath = envValue('ACCESS_CONTROL_CONFIG_INI') || c.configIniPath || DEFAULT_CONFIG_INI;
  const configIni = readConfigIni(iniPath);

  // 优先级：环境变量（测试/临时覆盖） > config.json control.port（显式覆盖） > Config.ini [RUNCONFIG] ServerPort > 默认 8005
  let port;
  let source;
  const envPort = parsePortValue(envValue('ACCESS_CONTROL_PORT'));
  const cfgPort = parsePortValue(c.port);
  if (envPort) {
    port = envPort;
    source = 'env';
  } else if (cfgPort) {
    port = cfgPort;
    source = 'config';
  } else if (configIni.serverPort) {
    port = configIni.serverPort;
    source = 'config.ini';
  } else {
    port = DEFAULT_CONTROL_PORT;
    source = 'default';
  }

  const host = envValue('ACCESS_CONTROL_HOST') || (c.host ? String(c.host).trim() : '') || DEFAULT_HOST;
  const bindHost = envValue('ACCESS_CONTROL_BIND_HOST') || (c.bindHost ? String(c.bindHost).trim() : '') || DEFAULT_BIND_HOST;
  const timeoutMs = intOption(envValue('ACCESS_CONTROL_TIMEOUT_MS') || c.timeoutMs, 300, 30000, DEFAULT_TIMEOUT_MS);
  const retries = intOption(envValue('ACCESS_CONTROL_RETRIES') !== null ? envValue('ACCESS_CONTROL_RETRIES') : c.retries, 0, 5, DEFAULT_RETRIES);
  const retryDelayMs = intOption(envValue('ACCESS_CONTROL_RETRY_DELAY_MS') || c.retryDelayMs, 0, 5000, DEFAULT_RETRY_DELAY_MS);

  return {
    host,
    bindHost,
    port,
    responsePort: port - 1,
    timeoutMs,
    retries,
    retryDelayMs,
    source,
    configIni
  };
}

function publicPortInfo(settings) {
  return {
    host: settings.host,
    port: settings.port,
    responsePort: settings.responsePort,
    source: settings.source,
    timeoutMs: settings.timeoutMs,
    retries: settings.retries,
    retryDelayMs: settings.retryDelayMs
  };
}

function parseNetstatUdp(output) {
  const endpoints = [];
  for (const line of String(output).split(/\r?\n/)) {
    const m = /^\s*UDP\s+(\S+)\s+/i.exec(line);
    if (!m) continue;
    const local = m[1];
    const idx = local.lastIndexOf(':');
    if (idx <= 0) continue;
    const port = Number(local.slice(idx + 1));
    if (!Number.isInteger(port) || port <= 0) continue;
    const address = local.slice(0, idx).replace(/^\[|\]$/g, '');
    endpoints.push({ address, port, raw: local });
  }
  return endpoints;
}

async function listUdpEndpoints() {
  try {
    const stdout = await new Promise((resolve, reject) => {
      execFile('netstat', ['-ano', '-p', 'UDP'], {
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 2 * 1024 * 1024
      }, (err, out) => {
        if (err) reject(err);
        else resolve(out);
      });
    });
    return { available: true, endpoints: parseNetstatUdp(stdout), error: null };
  } catch (err) {
    return { available: false, endpoints: [], error: (err && (err.code || err.message)) || 'netstat 不可用' };
  }
}

function uniq(list) {
  return Array.from(new Set(list));
}

function endpointMatchesHost(address, targetHost) {
  const a = String(address).toLowerCase();
  const h = String(targetHost).toLowerCase();
  if (a === '0.0.0.0' || a === '::' || a === '*') return true;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') {
    return a === 'localhost' || a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  }
  return a === h;
}

async function inspectControlPort(settings) {
  const det = await listUdpEndpoints();
  const portEndpoints = det.endpoints.filter((e) => e.port === settings.port);
  const responseEndpoints = det.endpoints.filter((e) => e.port === settings.responsePort);
  const portListeners = uniq(portEndpoints.map((e) => e.raw));
  const responsePortListeners = uniq(responseEndpoints.map((e) => e.raw));
  const targetListening = det.available
    ? portEndpoints.some((e) => endpointMatchesHost(e.address, settings.host))
    : null;
  const responsePortInUse = det.available ? responseEndpoints.length > 0 : null;
  return {
    detectionAvailable: det.available,
    detectionError: det.error,
    portListeners,
    targetListening,
    responsePortListeners,
    responsePortInUse,
    enabled: det.available ? !!(targetListening && !responsePortInUse) : false
  };
}

function buildEnableHint(settings, inspection) {
  const ini = settings.configIni;
  let sourceText;
  if (ini.exists) {
    sourceText = ini.serverPort
      ? `Config.ini 的 [RUNCONFIG] ServerPort=${ini.serverPort}`
      : 'Config.ini 未配置有效的 [RUNCONFIG] ServerPort';
  } else if (ini.error) {
    sourceText = `无法读取 Config.ini（${ini.error}）`;
  } else {
    sourceText = '未找到旧软件 Config.ini';
  }
  let msg = `门禁软件控制接口未启用：未检测到 UDP 监听 ${settings.host}:${settings.port}` +
    `（${sourceText}；当前端口来源 ${settings.source}）。`;
  if (inspection && inspection.portListeners && inspection.portListeners.length) {
    msg += ` 端口 ${settings.port} 当前被其它地址监听：${inspection.portListeners.join('、')}；` +
      '若这就是门禁软件监听地址，请在 config.json 设置 control.host 指向该地址。';
  }
  if (inspection && inspection.responsePortInUse) {
    msg += ` 应答端口 ${settings.responsePort} 已被占用（${inspection.responsePortListeners.join('、')}），请先释放。`;
  }
  msg += ` 启用方法：在旧软件安装目录 Config.ini 的 [RUNCONFIG] 增加/修改 ServerPort=8005` +
    `（本服务动态读取该值，当前解析为 ${settings.port}），保存后重启 AccessMain；` +
    '本服务不修改旧软件配置，也不重启旧软件。';
  return msg;
}

async function getControlStatus() {
  const settings = resolveControlSettings();
  const inspection = await inspectControlPort(settings);
  return {
    enabled: !!inspection.enabled,
    port: publicPortInfo(settings),
    configIni: {
      path: settings.configIni.path,
      found: settings.configIni.exists,
      serverPort: settings.configIni.serverPort,
      error: settings.configIni.error
    },
    listening: inspection,
    enableHint: inspection.enabled ? null : buildEnableHint(settings, inspection)
  };
}

function buildCommandPayload(cmd, fields) {
  if (!ALLOWED_COMMAND_SET.has(cmd)) {
    throw new ControlError(400, '不允许的控制指令');
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new ControlError(500, '内部指令字段无效');
  }
  const allowedKeys = ['ControlID', 'Target', 'UserCode', 'UserID'];
  if (cmd === 'DownloadCard') allowedKeys.push('Card');
  for (const key of Object.keys(fields)) {
    if (!allowedKeys.includes(key)) {
      throw new ControlError(500, `内部指令包含未允许字段 ${key}`);
    }
  }
  const payload = { Cmd: cmd };
  for (const key of allowedKeys) {
    if (fields[key] === undefined || fields[key] === null) {
      throw new ControlError(500, `内部指令缺少字段 ${key}`);
    }
    payload[key] = fields[key];
  }
  return payload;
}

function exchangeUdp(settings, rawText, cmd) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const startedAt = Date.now();
    let finished = false;
    let attempts = 0;
    let timer = null;
    let retryTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(retryTimer);
      timer = null;
      retryTimer = null;
      try { socket.close(); } catch (err) { /* 已关闭 */ }
    };
    const fail = (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    };
    const done = (val) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(val);
    };

    socket.on('error', (err) => {
      const elapsedMs = Date.now() - startedAt;
      if (err && err.code === 'EADDRINUSE') {
        fail(new ControlError(503,
          `门禁软件应答端口 ${settings.responsePort} 已被占用，无法绑定接收应答`, {
            port: publicPortInfo(settings),
            elapsedMs
          }));
        return;
      }
      if (err && err.code === 'ECONNREFUSED') {
        const hint = buildEnableHint(settings, null);
        fail(new ControlError(503, hint, { hint, port: publicPortInfo(settings), elapsedMs }));
        return;
      }
      fail(new ControlError(502, `门禁软件 UDP 通信失败：${(err && (err.code || err.message)) || '未知错误'}`, {
        elapsedMs,
        attempts
      }));
    });

    socket.on('message', (msg, rinfo) => {
      if (finished) return;
      const rawReply = msg.toString('utf8');
      let parsed;
      try {
        parsed = JSON.parse(rawReply);
      } catch (err) {
        fail(new ControlError(502, '门禁软件应答不是有效 JSON', {
          result: null,
          reply: null,
          rawReply,
          elapsedMs: Date.now() - startedAt,
          attempts,
          from: `${rinfo.address}:${rinfo.port}`
        }));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(new ControlError(502, '门禁软件应答不是 JSON 对象', {
          result: null,
          reply: null,
          rawReply,
          elapsedMs: Date.now() - startedAt,
          attempts,
          from: `${rinfo.address}:${rinfo.port}`
        }));
        return;
      }
      done({
        reply: parsed,
        rawReply,
        attempts,
        from: `${rinfo.address}:${rinfo.port}`,
        cmd
      });
    });

    const sendAttempt = () => {
      attempts += 1;
      timer = setTimeout(() => {
        if (attempts <= settings.retries) {
          retryTimer = setTimeout(sendAttempt, settings.retryDelayMs);
        } else {
          fail(new ControlError(502,
            `等待门禁软件应答超时（${settings.timeoutMs}ms，共尝试 ${attempts} 次）`, {
              timedOut: true,
              result: null,
              reply: null,
              rawReply: null,
              elapsedMs: Date.now() - startedAt,
              attempts
            }));
        }
      }, settings.timeoutMs);
      socket.send(Buffer.from(rawText, 'utf8'), settings.port, settings.host, (err) => {
        if (err) {
          fail(new ControlError(502,
            `向 ${settings.host}:${settings.port} 发送 UDP 失败：${err.code || err.message}`, {
              elapsedMs: Date.now() - startedAt,
              attempts
            }));
        }
      });
    };

    socket.bind({ port: settings.responsePort, address: settings.bindHost, exclusive: true }, () => {
      sendAttempt();
    });
  });
}

let inFlight = false;

// 进程内互斥锁：单条下发与批量下发共用；批量为整批持锁，避免指令交错。
async function withControlLock(fn) {
  if (inFlight) {
    throw new ControlError(409, '已有下发指令正在执行，请稍后再试（一次只允许一条）', { busy: true });
  }
  inFlight = true;
  try {
    return await fn();
  } finally {
    inFlight = false;
  }
}

// 调用方必须已持有 withControlLock（或由 sendControlCommand 包装）。
// options.suppressLog=true 供批量下发聚合记录使用，避免逐条刷屏。
async function sendControlCommandUnlocked(cmd, fields, options = {}) {
  if (!ALLOWED_COMMAND_SET.has(cmd)) {
    const invalid = new ControlError(400, '不允许的控制指令');
    if (!options.suppressLog) logControlFailure(cmd, fields, invalid);
    throw invalid;
  }
  const startedAt = Date.now();
  try {
    const settings = resolveControlSettings();
    if (settings.responsePort < 1) {
      throw new ControlError(400, `控制端口 ${settings.port} 无效，无法绑定应答端口`);
    }
    const payload = buildCommandPayload(cmd, fields);
    const inspection = await inspectControlPort(settings);
    if (inspection.detectionAvailable) {
      if (!inspection.targetListening) {
        const hint = buildEnableHint(settings, inspection);
        throw new ControlError(503, hint, {
          hint,
          port: publicPortInfo(settings),
          listening: inspection,
          elapsedMs: Date.now() - startedAt
        });
      }
      if (inspection.responsePortInUse) {
        const hint = buildEnableHint(settings, inspection);
        throw new ControlError(503, hint, {
          hint,
          port: publicPortInfo(settings),
          listening: inspection,
          elapsedMs: Date.now() - startedAt
        });
      }
    }

    const raw = JSON.stringify(payload);
    const exchange = await exchangeUdp(settings, raw, cmd);
    const elapsedMs = Date.now() - startedAt;
    const parsed = exchange.reply;
    const result = parsed.Result === undefined ? null : parsed.Result;
    if (parsed.Cmd !== undefined && parsed.Cmd !== null && parsed.Cmd !== '' && parsed.Cmd !== cmd) {
      throw new ControlError(502,
        `门禁软件应答指令不匹配（期望 ${cmd}，收到 ${parsed.Cmd}）`, {
          result,
          reply: parsed,
          rawReply: exchange.rawReply,
          elapsedMs,
          attempts: exchange.attempts,
          from: exchange.from
        });
    }
    if (result === -1) {
      return {
        ok: true,
        cmd,
        target: payload.Target,
        result: -1,
        reply: parsed,
        rawReply: exchange.rawReply,
        elapsedMs,
        attempts: exchange.attempts,
        from: exchange.from,
        message: '下发成功（Result=-1）'
      };
    }
    throw new ControlError(502,
      `门禁软件返回失败（Result=${result === null ? '空' : result}）`, {
        result,
        reply: parsed,
        rawReply: exchange.rawReply,
        elapsedMs,
        attempts: exchange.attempts,
        from: exchange.from
      });
  } catch (err) {
    let outErr;
    if (err instanceof ControlError) {
      if (err.details.elapsedMs === undefined) err.details.elapsedMs = Date.now() - startedAt;
      outErr = err;
    } else {
      outErr = new ControlError(502, '门禁软件 UDP 通信失败：' + ((err && err.message) || '未知错误'), {
        elapsedMs: Date.now() - startedAt
      });
    }
    if (!options.suppressLog) {
      try {
        logControlFailure(cmd, fields, outErr);
      } catch (logErr) { /* 日志失败不影响下发错误返回 */ }
    }
    throw outErr;
  }
}

async function sendControlCommand(cmd, fields) {
  if (!ALLOWED_COMMAND_SET.has(cmd)) {
    throw new ControlError(400, '不允许的控制指令');
  }
  return withControlLock(() => sendControlCommandUnlocked(cmd, fields));
}

module.exports = {
  ALLOWED_COMMANDS,
  ControlError,
  resolveControlSettings,
  getControlStatus,
  inspectControlPort,
  buildEnableHint,
  sendControlCommand,
  sendControlCommandUnlocked,
  withControlLock,
  parseIniServerPort
};
