'use strict';

(function () {
  const state = {
    view: 'overview',
    meta: null,
    events: { page: 1, filters: {} },
    employees: { page: 1, filters: {}, sort: null, order: null, rows: [] },
    cards: { page: 1, filters: {}, sort: null, order: null, rows: [] },
    reports: { page: 1, filters: {} },
    alarms: { page: 1, filters: {} },
    errors: { page: 1, filters: {}, expandedId: null, data: null },
    departments: [],
    jobs: [],
    doortimeIncludeDeleted: false,
    controls: [],
    downloadStatus: null,
    downloadBusy: false,
    downloadBatch: {
      selectedCards: new Map(),
      selectedControlIds: new Set(),
      controllersInitialized: false,
      searchRows: [],
      searchTotal: 0,
      searchSeq: 0
    }
  };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function esc(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString('zh-CN');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function localDateStr(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  const DEFAULT_DEPT_NAME = '金恒晟科技';

  function defaultEndDateStr(regDateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(regDateStr || '').trim());
    if (!m) return '';
    const year = Number(m[1]) + 5;
    const month = Number(m[2]);
    const day = Number(m[3]);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${pad2(month)}-${pad2(Math.min(day, lastDay))}`;
  }

  function showError(msg) {
    const el = $('#alert');
    el.className = 'alert';
    el.textContent = msg;
  }

  function showNotice(msg) {
    const el = $('#alert');
    el.className = 'alert success';
    el.textContent = msg;
  }

  function clearError() {
    const el = $('#alert');
    el.className = 'alert hidden';
    el.textContent = '';
  }

  async function doAction(label, fn) {
    try {
      clearError();
      await fn();
    } catch (err) {
      showError(label + '：' + err.message);
    }
  }

  function setFormError(el, msg) {
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  async function doFormAction(label, errorEl, fn) {
    try {
      clearError();
      setFormError(errorEl, '');
      await fn();
    } catch (err) {
      showError(label + '：' + err.message);
      setFormError(errorEl, err.message);
    }
  }

  function isCardNoOutOfRange(cardNo) {
    const s = String(cardNo || '').trim();
    if (!/^\d+$/.test(s)) return false;
    const digits = s.replace(/^0+/, '') || '0';
    return digits.length > 8 || (digits.length === 8 && digits > '16777215');
  }

  function cardNoRangeBadge(cardNo) {
    if (!isCardNoOutOfRange(cardNo)) return '';
    return ' <span class="badge warn" title="超过 24 位范围（最大 16777215），旧门禁软件会截断导致无法下发">超范围</span>';
  }

  async function run(fn) {
    try {
      clearError();
      await fn();
    } catch (err) {
      showError('加载失败：' + err.message);
    }
  }

  // ---------------- 前端错误上报（window.onerror / unhandledrejection / API 失败） ----------------
  const clientReportTimes = [];

  function truncateUtf8(s, maxBytes) {
    const str = String(s === null || s === undefined ? '' : s);
    if (maxBytes <= 0) return '';
    let size;
    try { size = new Blob([str]).size; } catch (err) { size = str.length; }
    if (size <= maxBytes) return str;
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const partSize = new Blob([str.slice(0, mid)]).size;
      if (partSize <= Math.max(0, maxBytes - 3)) lo = mid;
      else hi = mid - 1;
    }
    return str.slice(0, lo) + '...';
  }

  // 防递归：只用 sendBeacon/原始 fetch，失败静默不重试；不经过 api()/fetchWithReport()。
  function reportClientError(payload) {
    try {
      const now = Date.now();
      while (clientReportTimes.length && now - clientReportTimes[0] >= 60000) clientReportTimes.shift();
      if (clientReportTimes.length >= 30) return;
      clientReportTimes.push(now);
      const p = payload && typeof payload === 'object' ? payload : {};
      const message = truncateUtf8((p.message && String(p.message)) || '前端错误', 2048);
      if (!message.trim()) return;
      const data = {
        message,
        stack: truncateUtf8(p.stack || '', 4096),
        url: truncateUtf8(p.url || location.href || '', 1024),
        line: Number.isFinite(Number(p.line)) ? Math.max(0, Math.trunc(Number(p.line))) : 0,
        col: Number.isFinite(Number(p.col)) ? Math.max(0, Math.trunc(Number(p.col))) : 0,
        source: 'client'
      };
      const body = JSON.stringify(data);
      if (navigator.sendBeacon) {
        const blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon('/api/client-errors', blob)) return;
      }
      fetch('/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true
      }).catch(() => { /* 上报失败不重试，避免递归 */ });
    } catch (err) { /* 上报失败不影响页面 */ }
  }

  async function fetchWithReport(url, options) {
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      reportClientError({
        message: `接口网络错误：${(err && err.message) || err}（${url}）`,
        stack: err && err.stack,
        url: location.href,
        line: 0,
        col: 0
      });
      throw err;
    }
    // 仅上报网络/5xx；4xx 属于业务校验错误，不记录。
    if (res.status >= 500) {
      reportClientError({
        message: `接口请求失败 HTTP ${res.status}：${url}`,
        stack: '',
        url: location.href,
        line: 0,
        col: 0
      });
    }
    return res;
  }

  window.onerror = function (message, source, lineno, colno, error) {
    reportClientError({
      message: (error && error.message) || String(message || 'window.onerror'),
      stack: error && error.stack,
      url: source || location.href,
      line: Number.isFinite(Number(lineno)) ? Number(lineno) : 0,
      col: Number.isFinite(Number(colno)) ? Number(colno) : 0
    });
    return false;
  };

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    reportClientError({
      message: (reason && reason.message) || ('unhandledrejection: ' + String(reason)),
      stack: reason && reason.stack,
      url: location.href,
      line: 0,
      col: 0
    });
  });

  async function apiSend(path, method, body) {
    const res = await fetchWithReport(path, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch (err) { /* ignore */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function api(path, params) {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== '' && v !== null && v !== undefined) qs.set(k, v);
      }
    }
    const url = qs.toString() ? path + '?' + qs.toString() : path;
    const res = await fetchWithReport(url, { headers: { Accept: 'application/json' } });
    let body = null;
    try { body = await res.json(); } catch (err) { /* ignore */ }
    if (!res.ok) {
      const err = new Error((body && body.error) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = body;
      throw err;
    }
    return body;
  }

  function readForm(form) {
    const data = {};
    for (const el of form.elements) {
      if (!el.name) continue;
      const v = String(el.value || '').trim();
      if (v !== '') data[el.name] = v;
    }
    return data;
  }

  function renderPager(containerId, data, onPage) {
    const el = document.getElementById(containerId);
    el.innerHTML = '';
    const info = document.createElement('span');
    info.textContent = `第 ${data.page} / ${data.totalPages} 页 · 共 ${fmtNum(data.total)} 条`;
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'btn';
    prev.textContent = '上一页';
    prev.disabled = data.page <= 1;
    prev.addEventListener('click', () => onPage(data.page - 1));
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'btn';
    next.textContent = '下一页';
    next.disabled = data.page >= data.totalPages;
    next.addEventListener('click', () => onPage(data.page + 1));
    el.append(prev, info, next);
  }

  function emptyRow(cols, msg) {
    return `<tr><td colspan="${cols}" class="empty">${esc(msg || '暂无数据')}</td></tr>`;
  }

  function stateBadge(code, label) {
    const cls = code === 'active' ? 'ok' : code === 'disabled' ? 'warn' : code === 'blacklist' ? 'bad' : 'muted';
    return `<span class="badge ${cls}">${esc(label)}</span>`;
  }

  function employeeCell(r) {
    if (r.employeeName) return esc(r.employeeName);
    if (r.employeeId) return `<span class="badge muted">ID:${esc(r.employeeId)}</span>`;
    return '<span class="badge muted">未匹配</span>';
  }

  function fillSelect(sel, items, valueFn, labelFn) {
    if (!sel) return;
    const prev = sel.value;
    while (sel.options.length > 1) sel.remove(1);
    for (const item of items || []) {
      const o = document.createElement('option');
      o.value = valueFn(item);
      o.textContent = labelFn(item);
      sel.appendChild(o);
    }
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
  }

  async function loadMeta() {
    try {
      state.meta = await api('/api/meta');
      const meta = state.meta;
      const doors = meta.doors || [];
      const eventTypes = meta.eventTypes || [];
      const departments = meta.departments || [];
      const jobs = meta.jobs || [];
      const alarmTypes = meta.alarmTypes || [];

      const doorLabel = (d) => `${d.name} (#${d.doorId})`;
      const doorVal = (d) => String(d.doorId);
      fillSelect($('#filter-door'), doors, doorVal, doorLabel);
      fillSelect($('#report-door'), doors, doorVal, doorLabel);
      fillSelect($('#alarm-door'), doors, doorVal, doorLabel);

      const typeLabel = (t) => `${t.name} (#${t.eventType})`;
      const typeVal = (t) => String(t.eventType);
      fillSelect($('#filter-event-type'), eventTypes, typeVal, typeLabel);
      fillSelect($('#report-event-type'), eventTypes, typeVal, typeLabel);

      const deptLabel = (d) => `${d.name} (#${d.deptId})`;
      const deptVal = (d) => String(d.deptId);
      fillSelect($('#filter-dept'), departments, deptVal, deptLabel);
      fillSelect($('#create-dept'), departments, deptVal, deptLabel);
      fillSelect($('#cards-filter-dept'), departments, deptVal, deptLabel);
      fillSelect($('#edit-dept'), departments, deptVal, deptLabel);

      fillSelect($('#edit-job'), jobs, (j) => String(j.jobId), (j) => `${j.name} (#${j.jobId})`);

      fillSelect($('#alarm-type'), alarmTypes,
        (a) => String(a.alarmType),
        (a) => `${a.name} (#${a.alarmType})`);
    } catch (err) {
      showError('加载筛选项失败：' + err.message);
    }
  }

  // ---------------- 概览 ----------------
  async function loadOverview() {
    const [ov, recent] = await Promise.all([
      api('/api/overview'),
      api('/api/events', { pageSize: 10 })
    ]);

    const stats = [
      {
        label: '人员总数',
        value: fmtNum(ov.employees.total),
        sub: `正常 ${fmtNum(ov.employees.active)} · 停用 ${fmtNum(ov.employees.disabled)} · 已删除 ${fmtNum(ov.employees.deleted)}`
      },
      {
        label: '卡片数',
        value: fmtNum(ov.cards.total),
        sub: '未删除人员的卡号去重'
      },
      {
        label: '今日进出条数',
        value: fmtNum(ov.today.events),
        sub: `${ov.today.date} · 最新 ${ov.today.latestEventTime || '—'}`
      },
      {
        label: '在线控制器',
        value: `${ov.devices.controlsOnline} <small>/ ${ov.devices.controlsTotal}</small>`,
        sub: '库内 Online 字段（非实时探测）'
      },
      {
        label: '门',
        value: `${ov.devices.doorsEnabled} <small>/ ${ov.devices.doorsTotal}</small>`,
        sub: '启用 / 总数'
      }
    ];

    $('#overview-stats').innerHTML = stats.map((s) => `
      <div class="stat">
        <div class="label">${esc(s.label)}</div>
        <div class="value">${s.value}</div>
        <div class="sub">${esc(s.sub)}</div>
      </div>`).join('');

    const tbody = $('#overview-recent');
    if (!recent.rows.length) {
      tbody.innerHTML = emptyRow(7, '暂无进出记录');
      return;
    }
    tbody.innerHTML = recent.rows.map((r) => `
      <tr>
        <td class="mono">${esc(r.time || '')}</td>
        <td>${employeeCell(r)}</td>
        <td class="mono">${esc(r.employeeCode || '—')}</td>
        <td class="mono">${esc(r.cardNo || '—')}</td>
        <td>${esc(r.doorName || '—')}</td>
        <td><span class="badge event">${esc(r.eventTypeName || r.eventType)}</span></td>
        <td class="mono path" title="${esc(r.photo || '')}">${esc(r.photo || '—')}</td>
      </tr>`).join('');
  }

  // ---------------- 进出记录 ----------------
  async function loadEvents() {
    const st = state.events;
    const data = await api('/api/events', Object.assign({}, st.filters, { page: st.page }));
    $('#events-meta').textContent = `共 ${fmtNum(data.total)} 条`;
    const tbody = $('#events-body');
    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(8, '没有符合条件的记录');
    } else {
      tbody.innerHTML = data.rows.map((r) => `
        <tr>
          <td class="mono">${esc(r.time || '')}</td>
          <td>${employeeCell(r)}</td>
          <td class="mono">${esc(r.employeeCode || '—')}</td>
          <td class="mono">${esc(r.cardNo || '—')}</td>
          <td>${esc(r.doorName || '—')}${r.controlName ? ` <span class="meta">· ${esc(r.controlName)}</span>` : ''}</td>
          <td><span class="badge event">${esc(r.eventTypeName || r.eventType)}</span></td>
          <td class="mono path" title="${esc(r.photo || '')}">${esc(r.photo || '—')}</td>
          <td class="mono num">${esc(r.eventId)}</td>
        </tr>`).join('');
    }
    renderPager('events-pager', data, (p) => {
      st.page = p;
      run(loadEvents);
    });
  }

  async function downloadCsv(url, noteEl, btn, defaultName, idleText) {
    btn.disabled = true;
    btn.textContent = '导出中…';
    if (noteEl) noteEl.textContent = '';
    try {
      const res = await fetchWithReport(url);
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try {
          const body = await res.json();
          if (body && body.error) msg = body.error;
        } catch (err) { /* ignore */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const m = /filename="([^"]+)"/.exec(cd);
      const a = document.createElement('a');
      const objectUrl = URL.createObjectURL(blob);
      a.href = objectUrl;
      a.download = m ? m[1] : defaultName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
      const truncated = res.headers.get('X-Export-Truncated') === 'true';
      const rows = res.headers.get('X-Export-Rows') || '0';
      if (noteEl) {
        noteEl.textContent = truncated
          ? `已导出 ${fmtNum(rows)} 条（超过上限，结果已截断）`
          : `已导出 ${fmtNum(rows)} 条`;
      }
    } catch (err) {
      showError('导出失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = idleText;
    }
  }

  function exportEvents() {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(state.events.filters)) {
      if (v !== '' && v !== null && v !== undefined) qs.set(k, v);
    }
    const url = '/api/events.csv' + (qs.toString() ? '?' + qs.toString() : '');
    return downloadCsv(url, $('#export-note'), $('#events-export'), 'events.csv', '导出 CSV');
  }

  // ---------------- 人员 ----------------
  async function loadEmployees() {
    const st = state.employees;
    const params = Object.assign({}, st.filters, { page: st.page });
    if (st.sort) {
      params.sort = st.sort;
      params.order = st.order;
    }
    const data = await api('/api/employees', params);
    st.rows = data.rows;
    $('#employees-meta').textContent = `共 ${fmtNum(data.total)} 人`;
    const tbody = $('#employees-body');
    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(9, '没有符合条件的人员');
    } else {
      tbody.innerHTML = data.rows.map((r) => {
        const actions = r.stateCode === 'deleted'
          ? '<span class="meta">已删除</span>'
          : `<div class="row-actions">` +
            `<button type="button" class="btn sm" data-edit-id="${esc(r.employeeId)}">编辑</button>` +
            `<button type="button" class="btn danger sm" data-delete-id="${esc(r.employeeId)}" ` +
            `data-employee-name="${esc(r.employeeName || '')}" data-employee-code="${esc(r.employeeCode || '')}" ` +
            `data-card-no="${esc(r.cardNo || '')}">删除</button></div>`;
        return `
        <tr>
          <td class="mono">${esc(r.employeeCode || '—')}</td>
          <td>${esc(r.employeeName || '—')}</td>
          <td class="mono">${esc(r.cardNo || '—')}${cardNoRangeBadge(r.cardNo)}</td>
          <td>${esc(r.deptName || '—')}</td>
          <td>${esc(r.jobName || '—')}</td>
          <td>${stateBadge(r.stateCode, r.state)}</td>
          <td class="mono">${esc(r.regDate || '—')}</td>
          <td class="mono">${esc(r.endDate || '—')}</td>
          <td>${actions}</td>
        </tr>`;
      }).join('');
    }
    renderPager('employees-pager', data, (p) => {
      st.page = p;
      run(loadEmployees);
    });
  }

  function updateEmployeeModalState(row) {
    const statusBtn = $('#employee-toggle-status');
    const blackBtn = $('#employee-toggle-blacklist');
    const stateEl = $('#employee-edit-state');
    statusBtn.textContent = row.empEnable ? '停用' : '启用';
    blackBtn.textContent = row.blacklisted ? '移出黑名单' : '移入黑名单';
    stateEl.textContent = `当前：${row.state} · EmpEnable=${row.empEnable ? 1 : 0} · isBlackCard=${row.blacklisted ? 1 : 0}`;
  }

  function openEmployeeEdit(id) {
    const row = state.employees.rows.find((r) => String(r.employeeId) === String(id));
    if (!row) return;
    const form = $('#employee-edit-form');
    form.elements.employeeId.value = row.employeeId;
    form.elements.employeeName.value = row.employeeName || '';
    form.elements.employeeCode.value = row.employeeCode || '';
    form.elements.cardNo.value = row.cardNo || '';
    form.elements.deptId.value = String(row.deptId || 0);
    form.elements.jobId.value = String(row.jobId || 0);
    form.elements.sex.value = String(row.sex || 0);
    form.elements.birthday.value = row.birthday || '';
    form.elements.endDate.value = row.endDate || '';
    form.elements.note.value = row.note || '';
    setFormError($('#employee-edit-error'), '');
    updateEmployeeModalState(row);
    $('#employee-edit-title').textContent = `编辑员工 #${row.employeeId}`;
    $('#employee-edit-modal').hidden = false;
  }

  function closeEmployeeEdit() {
    $('#employee-edit-modal').hidden = true;
  }

  // ---------------- 卡片 ----------------
  async function loadCards() {
    const st = state.cards;
    const params = Object.assign({}, st.filters, { page: st.page });
    if (st.sort) {
      params.sort = st.sort;
      params.order = st.order;
    }
    const data = await api('/api/cards', params);
    st.rows = data.rows;
    $('#cards-meta').textContent = `共 ${fmtNum(data.total)} 张`;
    const tbody = $('#cards-body');
    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(7, '没有符合条件的卡片');
    } else {
      tbody.innerHTML = data.rows.map((r) => `
        <tr>
          <td class="mono">${esc(r.cardNo || '—')}${cardNoRangeBadge(r.cardNo)}</td>
          <td>${esc(r.employeeName || '—')}</td>
          <td class="mono">${esc(r.employeeCode || '—')}</td>
          <td>${esc(r.deptName || '—')}</td>
          <td>${stateBadge(r.stateCode, r.state)}</td>
          <td class="mono">${esc(r.endDate || '—')}</td>
          <td><div class="row-actions">
            <button type="button" class="btn sm" data-card-change-id="${esc(r.employeeId)}">换卡</button>
            <button type="button" class="btn danger sm" data-card-unbind-id="${esc(r.employeeId)}"
              data-employee-name="${esc(r.employeeName || '')}" data-card-no="${esc(r.cardNo || '')}">解绑</button>
          </div></td>
        </tr>`).join('');
    }
    renderPager('cards-pager', data, (p) => {
      st.page = p;
      run(loadCards);
    });
  }

  function openCardModal(id) {
    const row = state.cards.rows.find((r) => String(r.employeeId) === String(id));
    if (!row) return;
    const form = $('#card-form');
    form.reset();
    form.elements.employeeId.value = row.employeeId;
    $('#card-modal-info').textContent =
      `员工 #${row.employeeId} · ${row.employeeName || '（无姓名）'} · 工号 ${row.employeeCode || '—'} · 当前卡号 ${row.cardNo || '无'}`;
    setFormError($('#card-form-error'), '');
    $('#card-modal-title').textContent = row.cardNo ? '换卡' : '绑卡';
    $('#card-modal').hidden = false;
    form.elements.cardNo.focus();
  }

  function closeCardModal() {
    $('#card-modal').hidden = true;
  }

  // ---------------- 报表 ----------------
  function defaultReportRange() {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0);
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);
    return {
      from: `${localDateStr(start)}T00:00:00`,
      to: `${localDateStr(end)}T23:59:59`
    };
  }

  function applyDefaultReportFilters() {
    const form = $('#reports-form');
    const range = defaultReportRange();
    form.elements.from.value = range.from;
    form.elements.to.value = range.to;
    form.elements.groupBy.value = 'day';
    state.reports.filters = { groupBy: 'day', from: range.from, to: range.to };
  }

  async function loadReports() {
    const st = state.reports;
    const data = await api('/api/reports/events', Object.assign({}, st.filters, { page: st.page }));
    $('#reports-meta').textContent = `${data.groupLabel} · 共 ${fmtNum(data.total)} 组`;

    const head = $('#reports-head');
    const tbody = $('#reports-body');
    const cols = data.groupBy === 'day' ? 9 : data.groupBy === 'employee' ? 10 : 9;
    let headers;
    if (data.groupBy === 'day') {
      headers = ['日期', '记录数', '进门', '出门', '其他', '涉及人员数', '涉及门数', '最早时间', '最晚时间'];
    } else if (data.groupBy === 'employee') {
      headers = ['人员ID', '姓名', '工号', '记录数', '进门', '出门', '其他', '涉及门数', '最早时间', '最晚时间'];
    } else {
      headers = ['门ID', '门名称', '记录数', '进门', '出门', '其他', '涉及人员数', '最早时间', '最晚时间'];
    }
    head.innerHTML = `<tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>`;

    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(cols, '没有符合条件的统计数据');
    } else {
      tbody.innerHTML = data.rows.map((r) => {
        if (data.groupBy === 'day') {
          return `<tr>
            <td class="mono">${esc(r.day)}</td>
            <td class="mono num">${fmtNum(r.total)}</td>
            <td class="mono num">${fmtNum(r.inCount)}</td>
            <td class="mono num">${fmtNum(r.outCount)}</td>
            <td class="mono num">${fmtNum(r.otherCount)}</td>
            <td class="mono num">${fmtNum(r.employeeCount)}</td>
            <td class="mono num">${fmtNum(r.doorCount)}</td>
            <td class="mono">${esc(r.firstTime || '—')}</td>
            <td class="mono">${esc(r.lastTime || '—')}</td>
          </tr>`;
        }
        if (data.groupBy === 'employee') {
          return `<tr>
            <td class="mono num">${esc(r.employeeId)}</td>
            <td>${esc(r.employeeName || '—')}</td>
            <td class="mono">${esc(r.employeeCode || '—')}</td>
            <td class="mono num">${fmtNum(r.total)}</td>
            <td class="mono num">${fmtNum(r.inCount)}</td>
            <td class="mono num">${fmtNum(r.outCount)}</td>
            <td class="mono num">${fmtNum(r.otherCount)}</td>
            <td class="mono num">${fmtNum(r.doorCount)}</td>
            <td class="mono">${esc(r.firstTime || '—')}</td>
            <td class="mono">${esc(r.lastTime || '—')}</td>
          </tr>`;
        }
        return `<tr>
          <td class="mono num">${esc(r.doorId)}</td>
          <td>${esc(r.doorName || '—')}</td>
          <td class="mono num">${fmtNum(r.total)}</td>
          <td class="mono num">${fmtNum(r.inCount)}</td>
          <td class="mono num">${fmtNum(r.outCount)}</td>
          <td class="mono num">${fmtNum(r.otherCount)}</td>
          <td class="mono num">${fmtNum(r.employeeCount)}</td>
          <td class="mono">${esc(r.firstTime || '—')}</td>
          <td class="mono">${esc(r.lastTime || '—')}</td>
        </tr>`;
      }).join('');
    }
    renderPager('reports-pager', data, (p) => {
      st.page = p;
      run(loadReports);
    });
  }

  function exportReports() {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(state.reports.filters)) {
      if (v !== '' && v !== null && v !== undefined) qs.set(k, v);
    }
    const url = '/api/reports/events.csv' + (qs.toString() ? '?' + qs.toString() : '');
    return downloadCsv(url, $('#reports-export-note'), $('#reports-export'), 'reports.csv', '导出 CSV');
  }

  // ---------------- 报警 ----------------
  async function loadAlarms() {
    const st = state.alarms;
    const data = await api('/api/alarms', Object.assign({}, st.filters, { page: st.page }));
    $('#alarms-meta').textContent = `共 ${fmtNum(data.total)} 条`;
    const tbody = $('#alarms-body');
    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(8, '没有符合条件的报警记录');
    } else {
      tbody.innerHTML = data.rows.map((r) => `
        <tr>
          <td class="mono">${esc(r.time || '')}</td>
          <td class="mono num">${esc(r.eventId)}</td>
          <td>${esc(r.doorName || '—')}</td>
          <td>${esc(r.controlName || '—')}</td>
          <td><span class="badge event">${esc(r.alarmTypeName || r.alarmType)}</span> <span class="meta">#${esc(r.alarmType)}</span></td>
          <td class="mono path" title="${esc(r.photo || '')}">${esc(r.photo || '—')}</td>
          <td class="mono">${esc(r.arFormTime || '—')}</td>
          <td class="wrap">${esc(r.note || '—')}</td>
        </tr>`).join('');
    }
    renderPager('alarms-pager', data, (p) => {
      st.page = p;
      run(loadAlarms);
    });
  }

  // ---------------- 权限组 ----------------
  async function loadAccess() {
    const data = await api('/api/access-groups');
    $('#access-groups-meta').textContent = `${data.totalGroups} 个权限组 · ${data.totalItems} 条门关联`;
    $('#access-items-meta').textContent = `${data.totalItems} 条`;

    const groupsBody = $('#access-groups-body');
    groupsBody.innerHTML = data.groups.length ? data.groups.map((g) => `
      <tr>
        <td class="mono num">${esc(g.accessId)}</td>
        <td>${esc(g.accessName || '—')}</td>
        <td>${esc(g.note || '—')}</td>
        <td class="mono">${g.upAccessId === null ? '—' : esc(g.upAccessId)}</td>
        <td class="mono num">${esc(g.items.length)}</td>
      </tr>`).join('') : emptyRow(5, '暂无权限组');

    const itemRows = [];
    for (const g of data.groups) {
      for (const it of g.items) itemRows.push(Object.assign({ accessId: g.accessId, accessName: g.accessName }, it));
    }
    $('#access-items-body').innerHTML = itemRows.length ? itemRows.map((it) => `
      <tr>
        <td class="mono num">${esc(it.accessId || '')}</td>
        <td>${esc(it.accessName || '—')}</td>
        <td class="mono num">${esc(it.doorId)}</td>
        <td>${esc(it.doorName || '—')}</td>
        <td class="mono num">${it.controlId === null || it.controlId === undefined ? '—' : esc(it.controlId)}</td>
        <td>${esc(it.controlName || '—')}</td>
        <td class="mono num">${esc(it.doorIndex)}</td>
        <td class="mono num">${esc(it.tzItem)}</td>
        <td class="mono num">${esc(it.type)}</td>
        <td>${it.forgive ? '<span class="badge warn">是</span>' : '<span class="badge muted">否</span>'}</td>
      </tr>`).join('') : emptyRow(10, '暂无权限组门关联');
  }

  // ---------------- 门开放时段 / 节假日 ----------------
  async function loadSchedule() {
    const [doorTimes, holidays] = await Promise.all([
      api('/api/door-times', { includeDeleted: state.doortimeIncludeDeleted ? '1' : '' }),
      api('/api/holidays')
    ]);
    $('#doortime-meta').textContent =
      `共 ${doorTimes.total} 条 · 有效 ${doorTimes.activeCount} · 已删除 ${doorTimes.deletedCount}`;
    const weekNames = ['一', '二', '三', '四', '五', '六', '日'];
    const dtBody = $('#doortime-body');
    if (!doorTimes.rows.length) {
      dtBody.innerHTML = emptyRow(11, '暂无门开放时段');
    } else {
      dtBody.innerHTML = doorTimes.rows.map((r) => {
        const weeks = r.weeks.map((on, i) => (on ? weekNames[i] : null)).filter(Boolean).join(' ') || '—';
        return `<tr>
          <td class="mono num">${esc(r.id)}</td>
          <td>${esc(r.doorName || '—')}</td>
          <td>${esc(r.controlName || '—')}</td>
          <td class="mono num">${esc(r.item)}</td>
          <td>${esc(r.name || '—')}</td>
          <td class="mono">${esc(r.frmTime || '—')}</td>
          <td class="mono">${esc(r.toTime || '—')}</td>
          <td class="mono">${esc(weeks)}</td>
          <td>${r.holiday ? '<span class="badge warn">是</span>' : '<span class="badge muted">否</span>'}</td>
          <td>${r.passBack ? '<span class="badge warn">是</span>' : '<span class="badge muted">否</span>'}</td>
          <td>${r.deleted ? '<span class="badge muted">已删除</span>' : '<span class="badge ok">有效</span>'}</td>
        </tr>`;
      }).join('');
    }

    $('#holidays-meta').textContent = `共 ${holidays.total} 条`;
    const hBody = $('#holidays-body');
    hBody.innerHTML = holidays.rows.length ? holidays.rows.map((h) => `
      <tr>
        <td class="mono num">${esc(h.holidayId)}</td>
        <td>${esc(h.name || '—')}</td>
        <td class="mono">${esc(h.frmTime || '—')}</td>
        <td class="mono">${esc(h.toTime || '—')}</td>
        <td class="mono num">${esc(h.group)}</td>
        <td>${h.enableKq ? '<span class="badge ok">是</span>' : '<span class="badge muted">否</span>'}</td>
        <td>${h.enableAc ? '<span class="badge ok">是</span>' : '<span class="badge muted">否</span>'}</td>
        <td class="wrap">${esc(h.note || '—')}</td>
      </tr>`).join('') : emptyRow(8, '暂无节假日记录（THoliday 当前 0 行）');
  }

  // ---------------- 部门 / 职位维护 ----------------
  async function loadDict() {
    const [depts, jobs] = await Promise.all([api('/api/departments'), api('/api/jobs')]);
    state.departments = depts.rows;
    state.jobs = jobs.rows;

    $('#departments-meta').textContent = `共 ${fmtNum(depts.total)} 个部门`;
    $('#departments-body').innerHTML = depts.rows.length ? depts.rows.map((r) => `
      <tr>
        <td class="mono num">${esc(r.deptId)}</td>
        <td>${esc(r.deptName || '—')}</td>
        <td class="mono">${esc(r.deptCode || '—')}</td>
        <td>${esc(r.note || '—')}</td>
        <td class="mono num" title="含已删除共 ${esc(r.employeeCount)} 人">${fmtNum(r.activeEmployeeCount)}${r.employeeCount !== r.activeEmployeeCount ? `（总 ${fmtNum(r.employeeCount)}）` : ''}</td>
        <td><div class="row-actions">
          <button type="button" class="btn sm" data-dept-edit-id="${esc(r.deptId)}">编辑</button>
          <button type="button" class="btn danger sm" data-dept-delete-id="${esc(r.deptId)}" data-dept-name="${esc(r.deptName || '')}">删除</button>
        </div></td>
      </tr>`).join('') : emptyRow(6, '暂无部门');

    $('#jobs-meta').textContent = `共 ${fmtNum(jobs.total)} 个职位`;
    $('#jobs-body').innerHTML = jobs.rows.length ? jobs.rows.map((r) => `
      <tr>
        <td class="mono num">${esc(r.jobId)}</td>
        <td>${esc(r.jobName || '—')}</td>
        <td class="mono">${esc(r.jobCode || '—')}</td>
        <td>${esc(r.note || '—')}</td>
        <td class="mono num" title="含已删除共 ${esc(r.employeeCount)} 人">${fmtNum(r.activeEmployeeCount)}${r.employeeCount !== r.activeEmployeeCount ? `（总 ${fmtNum(r.employeeCount)}）` : ''}</td>
        <td><div class="row-actions">
          <button type="button" class="btn sm" data-job-edit-id="${esc(r.jobId)}">编辑</button>
          <button type="button" class="btn danger sm" data-job-delete-id="${esc(r.jobId)}" data-job-name="${esc(r.jobName || '')}">删除</button>
        </div></td>
      </tr>`).join('') : emptyRow(6, '暂无职位');
  }

  function openDeptEdit(id) {
    const row = state.departments.find((r) => String(r.deptId) === String(id));
    if (!row) return;
    const form = $('#dept-edit-form');
    form.elements.deptId.value = row.deptId;
    form.elements.deptName.value = row.deptName || '';
    form.elements.deptCode.value = row.deptCode || '';
    form.elements.note.value = row.note || '';
    $('#dept-edit-modal').hidden = false;
  }

  function openJobEdit(id) {
    const row = state.jobs.find((r) => String(r.jobId) === String(id));
    if (!row) return;
    const form = $('#job-edit-form');
    form.elements.jobId.value = row.jobId;
    form.elements.jobName.value = row.jobName || '';
    form.elements.jobCode.value = row.jobCode || '';
    form.elements.note.value = row.note || '';
    $('#job-edit-modal').hidden = false;
  }

  // ---------------- 门 / 设备 / 数据下发 ----------------
  function downloadReady() {
    return !!(state.downloadStatus && state.downloadStatus.enabled && state.downloadStatus.selectedAccount && !state.downloadStatus.accountError) && !state.downloadBusy;
  }

  function syncDownloadButtons() {
    const disabled = !downloadReady();
    $$('[data-dl-cards], [data-dl-update], #download-all-cards-all, #download-update-all, #download-card-submit')
      .forEach((b) => { b.disabled = disabled; });
    syncBatchButtons();
  }

  function batchControllers() {
    const st = state.downloadStatus;
    return st && Array.isArray(st.controllers) ? st.controllers : [];
  }

  function isBatchCardSelectable(row) {
    return !!(row && row.cardNo && row.stateCode === 'active');
  }

  function syncBatchButtons() {
    const batch = state.downloadBatch;
    const submit = $('#download-batch-submit');
    if (submit) submit.disabled = !downloadReady() || batch.selectedCards.size === 0 || batch.selectedControlIds.size === 0;
    const cardCount = $('#download-batch-card-count');
    if (cardCount) cardCount.textContent = String(batch.selectedCards.size);
    const controlCount = $('#download-batch-control-count');
    if (controlCount) controlCount.textContent = String(batch.selectedControlIds.size);
    const clearBtn = $('#download-batch-clear-cards');
    if (clearBtn) clearBtn.hidden = batch.selectedCards.size === 0;
    const selectAllBtn = $('#download-batch-select-all-results');
    if (selectAllBtn) selectAllBtn.disabled = !batch.searchRows.some(isBatchCardSelectable);
    const master = $('#download-batch-control-all');
    if (master) {
      const controllers = batchControllers();
      const total = controllers.length;
      const selected = controllers.filter((c) => batch.selectedControlIds.has(Number(c.controlId))).length;
      master.checked = total > 0 && selected === total;
      master.indeterminate = selected > 0 && selected < total;
      master.disabled = total === 0;
    }
  }

  function renderBatchControllers(controllers) {
    const batch = state.downloadBatch;
    const listEl = $('#download-batch-controllers');
    if (!listEl) return;
    const ids = new Set((controllers || []).map((c) => Number(c.controlId)));
    if (!batch.controllersInitialized) {
      batch.controllersInitialized = true;
      for (const id of ids) batch.selectedControlIds.add(id);
    } else {
      for (const id of Array.from(batch.selectedControlIds)) {
        if (!ids.has(id)) batch.selectedControlIds.delete(id);
      }
    }
    if (!controllers || !controllers.length) {
      listEl.innerHTML = '<span class="meta">TControl 中没有可用控制器</span>';
      syncBatchButtons();
      return;
    }
    listEl.innerHTML = controllers.map((c) => {
      const id = Number(c.controlId);
      return `<label class="checkbox-label batch-controller">
        <input type="checkbox" data-batch-control="${esc(id)}" ${batch.selectedControlIds.has(id) ? 'checked' : ''}>
        <span>${esc(c.name || '未命名控制器')} <span class="meta">(#${esc(id)})</span></span>
        ${c.enable ? '' : '<span class="badge warn">停用</span>'}
      </label>`;
    }).join('');
    syncBatchButtons();
  }

  function renderBatchTags() {
    const batch = state.downloadBatch;
    const el = $('#download-batch-tags');
    if (!el) return;
    const cards = Array.from(batch.selectedCards.values());
    if (!cards.length) {
      el.innerHTML = '<span class="meta">尚未选择卡片，请先搜索并勾选</span>';
    } else {
      el.innerHTML = cards.map((c) => `
        <span class="batch-tag">
          <span>${esc(c.employeeName || '未命名')}${c.employeeCode ? ` <span class="meta">${esc(c.employeeCode)}</span>` : ''} · <span class="mono">${esc(c.cardNo)}</span></span>
          <button type="button" class="batch-tag-remove" data-batch-remove-card="${esc(c.cardNo)}" aria-label="移除卡片 ${esc(c.cardNo)}" title="移除">×</button>
        </span>`).join('');
    }
    syncBatchButtons();
  }

  function renderBatchSearchResults() {
    const batch = state.downloadBatch;
    const el = $('#download-batch-search-results');
    const metaEl = $('#download-batch-search-meta');
    if (!el) return;
    el.hidden = false;
    if (!batch.searchRows.length) {
      el.innerHTML = '<div class="meta batch-empty">未找到匹配的持卡人员（仅显示未删除人员；停用/黑名单不可选）</div>';
    } else {
      el.innerHTML = batch.searchRows.map((r) => {
        const selectable = isBatchCardSelectable(r);
        const checked = batch.selectedCards.has(r.cardNo);
        return `<label class="batch-result-item${selectable ? '' : ' disabled'}">
          <input type="checkbox" data-batch-card="${esc(r.cardNo)}" ${checked ? 'checked' : ''} ${selectable ? '' : 'disabled'}>
          <span class="batch-result-main">
            <span>${esc(r.employeeName || '未匹配')}</span>
            <span class="meta">工号 ${esc(r.employeeCode || '—')} · 卡号 <span class="mono">${esc(r.cardNo)}</span>${r.deptName ? ` · ${esc(r.deptName)}` : ''}</span>
          </span>
          ${stateBadge(r.stateCode, r.state || r.stateCode || '—')}
          ${selectable ? '' : '<span class="badge muted">不可选</span>'}
        </label>`;
      }).join('');
    }
    if (metaEl) {
      metaEl.textContent = batch.searchRows.length
        ? `共 ${batch.searchTotal} 条，显示前 ${batch.searchRows.length} 条；仅“正常”状态可勾选`
        : '';
    }
    syncBatchButtons();
  }

  async function searchBatchCards() {
    const input = $('#download-batch-search');
    const q = input ? input.value.trim() : '';
    const seq = ++state.downloadBatch.searchSeq;
    clearError();
    try {
      const data = await api('/api/cards', { q, pageSize: 20 });
      if (seq !== state.downloadBatch.searchSeq) return;
      state.downloadBatch.searchRows = Array.isArray(data.rows) ? data.rows : [];
      state.downloadBatch.searchTotal = Number(data.total) || state.downloadBatch.searchRows.length;
      renderBatchSearchResults();
    } catch (err) {
      if (seq !== state.downloadBatch.searchSeq) return;
      state.downloadBatch.searchRows = [];
      state.downloadBatch.searchTotal = 0;
      renderBatchSearchResults();
      showError('搜索人员/卡片失败：' + err.message);
    }
  }

  function selectAllBatchSearchResults() {
    const batch = state.downloadBatch;
    const selectable = batch.searchRows.filter(isBatchCardSelectable);
    if (!selectable.length) return;
    const toAdd = selectable.filter((r) => !batch.selectedCards.has(r.cardNo));
    if (!toAdd.length) {
      showNotice('当前搜索结果中的可选卡片已全部选中');
      return;
    }
    if (batch.selectedCards.size + toAdd.length > 50) {
      showError(`一次最多选择 50 张卡片；当前已选 ${batch.selectedCards.size} 张，当前结果还有 ${toAdd.length} 张可选，请缩小搜索范围`);
      return;
    }
    clearError();
    for (const r of toAdd) {
      batch.selectedCards.set(r.cardNo, {
        cardNo: r.cardNo,
        employeeName: r.employeeName || null,
        employeeCode: r.employeeCode || null
      });
    }
    renderBatchTags();
    renderBatchSearchResults();
  }

  function syncBatchControllerChecks() {
    const batch = state.downloadBatch;
    $$('#download-batch-controllers input[data-batch-control]').forEach((cb) => {
      cb.checked = batch.selectedControlIds.has(Number(cb.dataset.batchControl));
    });
    syncBatchButtons();
  }

  function renderBatchMessage(kind, text) {
    const box = $('#download-batch-result');
    if (!box) return;
    box.hidden = false;
    box.className = 'download-result' + (kind === true ? ' dl-ok' : kind === false ? ' dl-bad' : ' dl-wait');
    box.innerHTML = `<div>${esc(text)}</div>`;
  }

  function renderBatchOutcome(data) {
    const box = $('#download-batch-result');
    if (!box) return;
    box.hidden = false;
    const failed = data.failureCount > 0 || data.ok === false;
    box.className = 'download-result' + (failed ? ' dl-bad' : ' dl-ok');
    const rows = Array.isArray(data.results) ? data.results : [];
    const html = [
      `<div class="batch-summary"><span class="badge ${failed ? 'bad' : 'ok'}">${failed ? '部分/全部失败' : '全部成功'}</span>`,
      `<span class="meta">共 ${esc(data.total)} 条（${esc(data.cardCount === undefined ? '?' : data.cardCount)} 张卡 × ${esc(data.controllerCount === undefined ? '?' : data.controllerCount)} 台控制器）· 成功 ${esc(data.successCount)} · 失败 ${esc(data.failureCount)}</span></div>`,
      '<div class="table-wrap"><table class="batch-result-table"><thead><tr>',
      '<th>#</th><th>卡号</th><th>姓名</th><th>控制器</th><th>结果</th><th>Result</th><th>Note / 错误</th><th>耗时</th>',
      '</tr></thead><tbody>'
    ];
    if (!rows.length) {
      html.push('<tr><td colspan="8" class="empty">无逐条结果</td></tr>');
    } else {
      rows.forEach((r, idx) => {
        const note = r.note || r.message || '';
        html.push(`<tr>
          <td class="num">${idx + 1}</td>
          <td class="mono">${esc(r.cardNo || '')}</td>
          <td>${esc(r.employeeName || '—')}</td>
          <td>${esc(r.controllerName || '未命名')} <span class="meta">(#${esc(r.controlId)})</span></td>
          <td>${r.ok ? '<span class="badge ok">成功</span>' : '<span class="badge bad">失败</span>'}</td>
          <td class="mono num">${r.result === null || r.result === undefined ? '—' : esc(r.result)}</td>
          <td class="wrap">${esc(note)}${r.warning ? `<div class="meta">${esc(r.warning)}</div>` : ''}</td>
          <td class="num">${esc(r.elapsedMs)}ms</td>
        </tr>`);
      });
    }
    html.push('</tbody></table></div>');
    box.innerHTML = html.join('');
  }

  async function executeBatchDownload() {
    if (state.downloadBusy) {
      showError('已有下发指令正在执行，请稍后再试');
      return;
    }
    if (!downloadReady()) {
      showError('门禁软件控制接口未启用或账号不可用，请先查看上方状态提示');
      return;
    }
    const batch = state.downloadBatch;
    const selectedCards = Array.from(batch.selectedCards.values());
    const controllers = batchControllers().filter((c) => batch.selectedControlIds.has(Number(c.controlId)));
    if (!selectedCards.length) {
      showError('请先搜索并勾选至少 1 张卡片');
      return;
    }
    if (selectedCards.length > 50) {
      showError('一次最多下发 50 张卡片');
      return;
    }
    if (!controllers.length) {
      showError('请至少勾选 1 台控制器');
      return;
    }
    if (controllers.length > 10) {
      showError('一次最多下发 10 台控制器');
      return;
    }
    const names = controllers.map((c) => `${c.name || '未命名控制器'} (#${c.controlId})`).join('、');
    const cardPreview = selectedCards.slice(0, 10)
      .map((c) => `${c.cardNo}${c.employeeName ? `(${c.employeeName})` : ''}`).join('、') +
      (selectedCards.length > 10 ? ` 等共 ${selectedCards.length} 张` : '');
    const ok = window.confirm(
      `确认向实体控制器批量下发卡数据？\n\n` +
      `命令：DownloadCard（每张卡 × 每台控制器逐条发送，共 ${selectedCards.length * controllers.length} 条）\n` +
      `卡片数：${selectedCards.length} 张（${cardPreview}）\n` +
      `控制器（${controllers.length} 台）：${names}\n\n` +
      '该操作将经旧门禁软件 UDP 接口依次向实体控制器写入卡数据，可能覆盖控制器内既有卡；不包含开门/关门/锁门/报警控制。'
    );
    if (!ok) return;
    state.downloadBusy = true;
    syncDownloadButtons();
    clearError();
    renderBatchMessage(null, '正在批量下发，等待旧软件逐条应答…');
    try {
      const data = await apiSend('/api/download/cards', 'POST', {
        cards: selectedCards.map((c) => c.cardNo),
        controlIds: controllers.map((c) => Number(c.controlId))
      });
      renderBatchOutcome(data);
      const msg = `批量下发完成：共 ${data.total} 条，成功 ${data.successCount} 条，失败 ${data.failureCount} 条`;
      if (data.ok) showNotice(msg);
      else showError(msg);
    } catch (err) {
      renderBatchMessage(false, `批量下发失败：${err.message}`);
      showError(`批量下发失败：${err.message}`);
    } finally {
      state.downloadBusy = false;
      syncDownloadButtons();
    }
  }

  function renderDownloadStatus() {
    const st = state.downloadStatus;
    const statusEl = $('#download-status');
    const hintEl = $('#download-hint');
    if (!statusEl) return;
    if (!st) {
      statusEl.textContent = '下发状态不可用，请点击“刷新状态”重试';
      hintEl.hidden = true;
      syncDownloadButtons();
      return;
    }
    const p = st.port || {};
    const listen = st.listening || {};
    const account = st.selectedAccount;
    statusEl.innerHTML =
      `<span class="badge ${st.enabled ? 'ok' : 'warn'}">${st.enabled ? 'UDP 接口已就绪' : '未启用'}</span>` +
      `<span class="meta">目标 ${esc(p.host || '—')}:${esc(p.port || '—')} · 应答端口 ${esc(p.responsePort || '—')} · 来源 ${esc(p.source || '—')} · 超时 ${esc(p.timeoutMs || '—')}ms · 重试 ${esc(p.retries === undefined ? '—' : p.retries)} 次</span>` +
      `<span class="meta">监听检测：${listen.targetListening ? '已检测到' : '未检测到'}` +
      `${listen.portListeners && listen.portListeners.length ? `（${esc(listen.portListeners.join('、'))}）` : ''}</span>` +
      `<span class="meta">账号：${account ? esc(`${account.userCode} (UserID=${account.userId})`) : '—'} · 控制器 ${st.controllers ? st.controllers.length : 0} 台</span>`;
    if (st.accountError) {
      statusEl.innerHTML += ` <span class="badge bad">账号配置错误</span> <span class="meta">${esc(st.accountError)}</span>`;
    }
    if (!st.enabled) {
      hintEl.hidden = false;
      hintEl.textContent = st.enableHint || '门禁软件控制接口未启用';
    } else {
      hintEl.hidden = true;
      hintEl.textContent = '';
    }
    if (st.controllers) {
      fillSelect($('#download-card-control'), st.controllers,
        (c) => String(c.controlId),
        (c) => `${c.name || '未命名'} (#${c.controlId})`);
      renderBatchControllers(st.controllers);
    }
    syncDownloadButtons();
  }

  async function loadDownloadStatus() {
    try {
      state.downloadStatus = await api('/api/download/status');
    } catch (err) {
      state.downloadStatus = null;
      renderDownloadStatus();
      throw err;
    }
    renderDownloadStatus();
  }

  function renderDoors(data) {
    $('#doors-meta').textContent = `${data.doors.length} 扇门 · ${data.controls.length} 台控制器`;
    const doorsBody = $('#doors-body');
    doorsBody.innerHTML = data.doors.length ? data.doors.map((d) => `
      <tr>
        <td class="mono num">${esc(d.doorId)}</td>
        <td>${esc(d.name || '—')}</td>
        <td>${esc(d.controlName || '—')}</td>
        <td class="mono">${esc(d.ip || '—')}${d.port !== null && d.port !== undefined ? ':' + esc(d.port) : ''}</td>
        <td>${d.doorEnable ? '<span class="badge ok">启用</span>' : '<span class="badge muted">停用</span>'}</td>
        <td>${d.online ? '<span class="badge ok">在线</span>' : '<span class="badge bad">离线</span>'}</td>
        <td>${d.passBack ? '<span class="badge warn">是</span>' : '<span class="badge muted">否</span>'}</td>
        <td class="mono">${esc(d.lastUpdate || '—')}</td>
      </tr>`).join('') : emptyRow(8, '暂无门记录');

    const controlsBody = $('#controls-body');
    controlsBody.innerHTML = data.controls.length ? data.controls.map((c) => `
      <tr>
        <td class="mono num">${esc(c.controlId)}</td>
        <td>${esc(c.name || '—')}</td>
        <td class="mono">${esc(c.serial || '—')}</td>
        <td class="mono num">${esc(c.type)}</td>
        <td class="mono">${esc(c.ip || '—')}${c.port !== null && c.port !== undefined ? ':' + esc(c.port) : ''}</td>
        <td>${c.enable ? '<span class="badge ok">启用</span>' : '<span class="badge muted">停用</span>'}</td>
        <td>${c.online ? '<span class="badge ok">在线</span>' : '<span class="badge bad">离线</span>'}</td>
        <td class="mono">${esc(c.lastUpdate || '—')}</td>
        <td><div class="row-actions">
          <button type="button" class="btn sm" data-dl-cards="${esc(c.controlId)}" disabled title="DownloadCards：向该控制器下发全部卡">下发全部卡</button>
          <button type="button" class="btn sm" data-dl-update="${esc(c.controlId)}" disabled title="Update：更新该控制器参数">更新参数</button>
        </div></td>
      </tr>`).join('') : emptyRow(9, '暂无控制器记录');
  }

  function renderDownloadResult(kind, text, data) {
    const box = $('#download-result');
    if (!box) return;
    box.hidden = false;
    box.className = 'download-result' + (kind === true ? ' dl-ok' : kind === false ? ' dl-bad' : ' dl-wait');
    const parts = [];
    if (data) {
      if (data.cmd) parts.push(`指令 ${data.cmd}`);
      if (data.target !== undefined && data.target !== null && data.target !== '') parts.push(`Target ${data.target}`);
      if (data.result !== undefined && data.result !== null) parts.push(`Result ${data.result}`);
      if (data.elapsedMs !== undefined && data.elapsedMs !== null) parts.push(`耗时 ${data.elapsedMs}ms`);
    }
    let html = `<div>${esc(text)}</div>`;
    if (parts.length) html += `<div class="meta">${esc(parts.join(' · '))}</div>`;
    if (data && data.reply) {
      html += `<div class="meta">应答：<code>${esc(JSON.stringify(data.reply))}</code></div>`;
    } else if (data && data.rawReply) {
      html += `<div class="meta">原始应答：<code>${esc(data.rawReply)}</code></div>`;
    }
    box.innerHTML = html;
  }

  async function executeSingleDownload(path, body, label) {
    if (state.downloadBusy) {
      showError('已有下发指令正在执行，请稍后再试');
      return;
    }
    state.downloadBusy = true;
    syncDownloadButtons();
    clearError();
    renderDownloadResult(null, `${label}：正在等待旧软件应答…`);
    try {
      const data = await apiSend(path, 'POST', body);
      const targetText = data.target ? ` · Target=${data.target}` : '';
      renderDownloadResult(true,
        `${label}成功：${data.message || 'Result=-1'}（${data.cmd}，Result=${data.result}，耗时 ${data.elapsedMs}ms${targetText}）`, data);
      showNotice(`${label}成功（${data.cmd}，Result=${data.result}，耗时 ${data.elapsedMs}ms）`);
    } catch (err) {
      renderDownloadResult(false, `${label}失败：${err.message}`, err.data);
      showError(`${label}失败：${err.message}`);
    } finally {
      state.downloadBusy = false;
      syncDownloadButtons();
    }
  }

  async function executeControllerAction(controlId, cmd) {
    const controller = (state.controls || []).find((c) => String(c.controlId) === String(controlId));
    if (!controller) {
      showError('未找到控制器 #' + controlId);
      return;
    }
    const isCards = cmd === 'DownloadCards';
    const label = isCards ? '下发全部卡' : '更新参数';
    const name = controller.name || '未命名控制器';
    const ok = window.confirm(
      `确认向实体控制器下发数据？\n\n` +
      `命令：${cmd}（${isCards ? '下发全部卡到指定控制器' : '更新指定控制器参数'}）\n` +
      `控制器：${name} (ControlID=${controller.controlId})\n` +
      `Target：${name}\n\n` +
      '该操作将经旧门禁软件 UDP 接口向实体控制器写入数据，可能覆盖控制器内既有卡/参数；不包含开门/关门/锁门/报警控制。'
    );
    if (!ok) return;
    await executeSingleDownload(isCards ? '/api/download/all-cards' : '/api/download/update',
      { controlId: controller.controlId }, `${label} [${name} #${controller.controlId}]`);
  }

  async function executeAllControllersAction(cmd) {
    const controllers = state.controls || [];
    if (!controllers.length) {
      showError('没有可用控制器');
      return;
    }
    if (state.downloadBusy) {
      showError('已有下发指令正在执行，请稍后再试');
      return;
    }
    const isCards = cmd === 'DownloadCards';
    const label = isCards ? '下发全部卡' : '更新参数';
    const listText = controllers.map((c) => `${c.name || '未命名'} (#${c.controlId})`).join('、');
    const ok = window.confirm(
      `确认向全部实体控制器逐台${label}？\n\n` +
      `命令：${cmd}（每台控制器发送一条，共 ${controllers.length} 条）\n` +
      `控制器：${listText}\n\n` +
      '该操作将依次经旧门禁软件 UDP 接口向实体控制器写入数据，可能覆盖控制器内既有卡/参数；不包含开门/关门/锁门/报警控制。'
    );
    if (!ok) return;
    state.downloadBusy = true;
    syncDownloadButtons();
    clearError();
    const path = isCards ? '/api/download/all-cards' : '/api/download/update';
    const succeeded = [];
    let failed = null;
    try {
      for (const c of controllers) {
        const name = c.name || '未命名控制器';
        renderDownloadResult(null, `全部控制器${label}：正在向 ${name} (#${c.controlId}) 下发，等待旧软件应答…`);
        try {
          const data = await apiSend(path, 'POST', { controlId: c.controlId });
          succeeded.push({ controller: c, data });
        } catch (err) {
          failed = { controller: c, err };
          break;
        }
      }
    } finally {
      state.downloadBusy = false;
      syncDownloadButtons();
    }
    if (failed) {
      const name = failed.controller.name || '未命名控制器';
      const doneText = succeeded.length
        ? succeeded.map((s) => `${s.controller.name || '未命名'} (#${s.controller.controlId}) Result=${s.data.result}`).join('；')
        : '无';
      const msg = `${label}在 ${name} (#${failed.controller.controlId}) 失败：${failed.err.message}（已成功：${doneText}）`;
      renderDownloadResult(false, msg, failed.err.data);
      showError(msg);
      return;
    }
    const summary = succeeded.map((s) =>
      `${s.controller.name || '未命名'} (#${s.controller.controlId}) ${s.data.cmd} Result=${s.data.result} ${s.data.elapsedMs}ms`).join('；');
    const last = succeeded[succeeded.length - 1].data;
    renderDownloadResult(true, `全部控制器${label}完成（${succeeded.length} 台）：${summary}`, last);
    showNotice(`全部控制器${label}完成（${succeeded.length} 台）`);
  }

  async function loadDoors() {
    const data = await api('/api/doors');
    state.controls = data.controls;
    renderDoors(data);
    try {
      await loadDownloadStatus();
    } catch (err) {
      showError('加载门禁下发状态失败：' + err.message);
    }
  }

  // ---------------- 错误日志 ----------------
  function fmtLogTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || '');
    return `${localDateStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function errorLevelBadge(level) {
    return level === 'warn'
      ? '<span class="badge warn">warn</span>'
      : '<span class="badge bad">error</span>';
  }

  function renderErrorLogs() {
    const st = state.errors;
    const data = st.data;
    if (!data) return;
    $('#error-logs-meta').textContent = `共 ${fmtNum(data.total)} 条（内存最近 500 条）`;
    const tbody = $('#error-logs-body');
    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(4, '暂无错误日志');
    } else {
      tbody.innerHTML = data.rows.map((r) => {
        const id = String(r.id);
        const expanded = st.expandedId === id;
        let ctxText;
        try {
          ctxText = JSON.stringify(r.context || {}, null, 2);
        } catch (err) {
          ctxText = '（上下文无法序列化）';
        }
        let html = `
        <tr class="error-row${expanded ? ' expanded' : ''}" data-error-id="${esc(id)}" tabindex="0" title="点击展开/收起详情">
          <td class="mono">${esc(fmtLogTime(r.time))}</td>
          <td>${errorLevelBadge(r.level)}</td>
          <td class="mono">${esc(r.source)}</td>
          <td class="wrap error-msg"><span class="error-ind" aria-hidden="true">${expanded ? '▾' : '▸'}</span>${esc(r.message)}</td>
        </tr>`;
        if (expanded) {
          html += `
        <tr class="error-detail-row" data-detail-for="${esc(id)}">
          <td colspan="4">
            <div class="error-detail">
              <div class="error-detail-meta">
                <span>ID ${esc(r.id)}</span>
                <span>原始时间 ${esc(r.time)}</span>
                ${r.requestId ? `<span>请求ID ${esc(r.requestId)}</span>` : ''}
              </div>
              <div class="error-detail-label">堆栈（只读）</div>
              <pre class="error-pre">${esc(r.stack || '（无堆栈）')}</pre>
              <div class="error-detail-label">上下文 context（只读 JSON）</div>
              <pre class="error-pre">${esc(ctxText)}</pre>
            </div>
          </td>
        </tr>`;
        }
        return html;
      }).join('');
    }
    renderPager('error-logs-pager', data, (p) => {
      st.page = p;
      run(loadErrorLogs);
    });
  }

  async function loadErrorLogs() {
    const st = state.errors;
    const data = await api('/api/error-logs', Object.assign({}, st.filters, { page: st.page }));
    st.data = data;
    if (st.expandedId !== null && !data.rows.some((r) => String(r.id) === String(st.expandedId))) {
      st.expandedId = null;
    }
    renderErrorLogs();
  }

  function exportErrorLogs() {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(state.errors.filters)) {
      if (v !== '' && v !== null && v !== undefined) qs.set(k, v);
    }
    const url = '/api/error-logs/export.csv' + (qs.toString() ? '?' + qs.toString() : '');
    return downloadCsv(url, $('#error-logs-export-note'), $('#error-logs-export'), 'error-logs.csv', '导出 CSV');
  }

  function toggleErrorDetail(id) {
    const st = state.errors;
    st.expandedId = String(st.expandedId) === String(id) ? null : String(id);
    renderErrorLogs();
  }

  // ---------------- 导航 / 表单 ----------------
  const loaders = {
    overview: loadOverview,
    events: loadEvents,
    employees: loadEmployees,
    cards: loadCards,
    reports: loadReports,
    alarms: loadAlarms,
    access: loadAccess,
    schedule: loadSchedule,
    dict: loadDict,
    doors: loadDoors,
    errors: loadErrorLogs
  };

  function switchView(view) {
    if (!loaders[view]) return;
    state.view = view;
    $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $$('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + view));
    run(loaders[view]);
  }

  function updateSortHeaders(tableId, st) {
    for (const th of $$(`#${tableId} thead th[data-sort]`)) {
      const active = st.sort === th.dataset.sort;
      const label = th.dataset.label || th.textContent.trim();
      const ind = th.querySelector('.sort-ind');
      th.setAttribute('aria-sort', active ? (st.order === 'desc' ? 'descending' : 'ascending') : 'none');
      th.classList.toggle('sorted', active);
      if (ind) ind.textContent = active ? (st.order === 'desc' ? '▼' : '▲') : '↕';
      th.title = active
        ? `按${label}${st.order === 'desc' ? '降序' : '升序'}排列，点击${st.order === 'desc' ? '恢复默认排序' : '切换为降序'}`
        : `点击按${label}升序排序`;
    }
  }

  function wireSortableTable(tableId, stateKey, loader) {
    const thead = document.querySelector(`#${tableId} thead`);
    if (!thead) return;
    const toggle = (th) => {
      const st = state[stateKey];
      if (st.sort !== th.dataset.sort) {
        st.sort = th.dataset.sort;
        st.order = 'asc';
      } else if (st.order === 'asc') {
        st.order = 'desc';
      } else {
        st.sort = null;
        st.order = null;
      }
      st.page = 1;
      updateSortHeaders(tableId, st);
      run(loader);
    };
    thead.addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]');
      if (!th) return;
      e.preventDefault();
      toggle(th);
    });
    thead.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const th = e.target.closest('th[data-sort]');
      if (!th) return;
      e.preventDefault();
      toggle(th);
    });
  }

  function wireFilterForm(formId, stateKey, resetId, onReset) {
    const form = document.getElementById(formId);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      state[stateKey].filters = readForm(form);
      state[stateKey].page = 1;
      run(loaders[stateKey]);
    });
    const resetBtn = document.getElementById(resetId);
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        form.reset();
        state[stateKey].filters = {};
        state[stateKey].page = 1;
        if (onReset) onReset();
        run(loaders[stateKey]);
      });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    $$('#tabs button').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
    $$('[data-goto]').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.goto)));

    wireFilterForm('events-form', 'events', 'events-reset');
    wireFilterForm('employees-form', 'employees', 'employees-reset');
    wireFilterForm('cards-form', 'cards', 'cards-reset');
    wireSortableTable('employees-table', 'employees', loadEmployees);
    wireSortableTable('cards-table', 'cards', loadCards);
    updateSortHeaders('employees-table', state.employees);
    updateSortHeaders('cards-table', state.cards);
    wireFilterForm('alarms-form', 'alarms', 'alarms-reset');
    wireFilterForm('reports-form', 'reports', 'reports-reset', applyDefaultReportFilters);
    wireFilterForm('error-logs-form', 'errors', 'error-logs-reset');

    $('#error-logs-refresh').addEventListener('click', () => run(loadErrorLogs));
    $('#error-logs-export').addEventListener('click', () => run(exportErrorLogs));
    $('#error-logs-clear').addEventListener('click', () => {
      const ok = window.confirm(
        '确认清空全部错误日志？\n\n' +
        '此操作不可恢复：将清空内存中的最近 500 条日志，并删除 logs/ 目录下全部受管 error-YYYY-MM-DD.log 文件。\n' +
        '清空动作会在当日日志文件中保留一条操作记录（不在当前页面列表中显示）。'
      );
      if (!ok) return;
      run(async () => {
        const data = await apiSend('/api/error-logs', 'DELETE');
        showNotice(data.message || '错误日志已清空');
        state.errors.expandedId = null;
        state.errors.page = 1;
        await loadErrorLogs();
      });
    });
    $('#error-logs-test-client').addEventListener('click', () => {
      reportClientError({
        message: '前端测试错误上报（人工触发）',
        stack: 'Error: 前端测试错误上报（人工触发）\n    at test-client-button',
        url: location.href,
        line: 0,
        col: 0
      });
      showNotice('已发送一条前端测试错误，请稍后点击“刷新”查看（页面不会崩溃）');
    });
    $('#error-logs-body').addEventListener('click', (e) => {
      const tr = e.target.closest('tr.error-row[data-error-id]');
      if (!tr) return;
      toggleErrorDetail(tr.dataset.errorId);
    });
    $('#error-logs-body').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest('tr.error-row[data-error-id]');
      if (!tr) return;
      e.preventDefault();
      toggleErrorDetail(tr.dataset.errorId);
    });

    $('#events-export').addEventListener('click', () => run(exportEvents));
    $('#events-reset').addEventListener('click', () => {
      const note = $('#export-note');
      if (note) note.textContent = '';
    });
    $('#reports-export').addEventListener('click', () => run(exportReports));

    // 人员新增
    const createPanel = $('#employee-create-panel');
    const createForm = $('#employee-create-form');
    const createError = $('#employee-create-error');
    let createEndDateManual = false;

    function setCreateDeptDefault() {
      const sel = createForm.elements.deptId;
      if (!sel) return true;
      const meta = state.meta || {};
      let defId = meta.defaultDeptId;
      if (defId === null || defId === undefined) {
        const found = (meta.departments || []).find((d) => d.name === DEFAULT_DEPT_NAME);
        if (found) defId = found.deptId;
      }
      if (defId !== null && defId !== undefined &&
          Array.from(sel.options).some((o) => o.value === String(defId))) {
        sel.value = String(defId);
        return true;
      }
      sel.value = '0';
      return false;
    }

    async function refreshNextEmployeeCode() {
      const codeInput = createForm.elements.employeeCode;
      const before = codeInput ? codeInput.value : '';
      const data = await api('/api/employees/next-code');
      const code = data && data.nextEmployeeCode ? String(data.nextEmployeeCode) : '';
      // 请求期间用户若已手动改/清空工号，不覆盖；打开/重置/提交后默认写入最新自动工号。
      if (codeInput && codeInput.value === before) {
        codeInput.value = code;
        codeInput.setCustomValidity('');
      }
      return code;
    }

    async function initCreateFormDefaults() {
      if (!state.meta) await loadMeta();
      const today = localDateStr(new Date());
      createForm.elements.regDate.value = today;
      createForm.elements.endDate.value = defaultEndDateStr(today);
      createEndDateManual = false;
      const codeInput = createForm.elements.employeeCode;
      if (codeInput) codeInput.setCustomValidity('');
      if (!setCreateDeptDefault()) {
        showError(`未找到默认部门「${DEFAULT_DEPT_NAME}」，请先维护部门字典或手动选择部门`);
      }
      try {
        await refreshNextEmployeeCode();
      } catch (err) {
        showError('加载下一个工号失败：' + err.message);
      }
    }

    function syncCreateEndDate() {
      if (createEndDateManual) return;
      createForm.elements.endDate.value = defaultEndDateStr(createForm.elements.regDate.value);
    }
    createForm.elements.regDate.addEventListener('input', syncCreateEndDate);
    createForm.elements.regDate.addEventListener('change', syncCreateEndDate);
    const markEndDateManual = () => { createEndDateManual = true; };
    createForm.elements.endDate.addEventListener('input', markEndDateManual);
    createForm.elements.endDate.addEventListener('change', markEndDateManual);
    createForm.elements.employeeCode.addEventListener('input', (e) => {
      e.target.setCustomValidity('');
    });

    $('#employee-create-toggle').addEventListener('click', () => {
      createPanel.hidden = !createPanel.hidden;
      if (!createPanel.hidden) {
        setFormError(createError, '');
        initCreateFormDefaults();
        const first = createForm.querySelector('input[name="employeeName"]');
        if (first) first.focus();
      }
    });
    $('#employee-create-cancel').addEventListener('click', () => {
      createForm.reset();
      createEndDateManual = false;
      createPanel.hidden = true;
      setFormError(createError, '');
    });
    createForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const codeInput = createForm.elements.employeeCode;
      if (!codeInput.value.trim()) {
        codeInput.setCustomValidity('工号不能为空');
        codeInput.reportValidity();
        return;
      }
      codeInput.setCustomValidity('');
      doFormAction('新增失败', createError, async () => {
        const btn = $('#employee-create-submit');
        btn.disabled = true;
        try {
          const data = await apiSend('/api/employees', 'POST', readForm(createForm));
          showNotice(`已新增员工 #${data.employeeId}（工号 ${data.employeeCode}，姓名 ${data.employeeName || '（无姓名）'}）` +
            (data.reusedDeletedRow ? '，复用了软删除空行' : '') + `；${data.log || '已写 TLog'}`);
          createForm.reset();
          createPanel.hidden = true;
          createEndDateManual = false;
          const q = data.employeeName || '';
          const filterForm = document.getElementById('employees-form');
          if (filterForm) {
            filterForm.reset();
            const qInput = filterForm.querySelector('input[name="q"]');
            if (qInput) qInput.value = q;
          }
          state.employees.filters = q ? { q } : {};
          state.employees.page = 1;
          await Promise.all([loadEmployees(), loadOverview(), refreshNextEmployeeCode()]);
        } finally {
          btn.disabled = false;
        }
      });
    });

    // 人员行操作：编辑 / 删除
    $('#employees-body').addEventListener('click', (e) => {
      const editBtn = e.target.closest('button[data-edit-id]');
      if (editBtn) {
        openEmployeeEdit(editBtn.dataset.editId);
        return;
      }
      const btn = e.target.closest('button[data-delete-id]');
      if (!btn) return;
      const id = btn.dataset.deleteId;
      const name = btn.dataset.employeeName || '（空）';
      const code = btn.dataset.employeeCode || '（空）';
      const card = btn.dataset.cardNo || '（无）';
      const ok = window.confirm(
        `确认删除该员工？\n\n姓名：${name}\n工号：${code}\n卡号：${card}\n员工ID：${id}\n\n` +
        '方式：软删除（Deleted=1、EmpEnable=0，清空工号/姓名/卡号/部门/备注并写入 TLog），不会物理删除，也不会修改门禁设备。'
      );
      if (!ok) return;
      doAction('删除失败', async () => {
        btn.disabled = true;
        try {
          const data = await apiSend('/api/employees/' + encodeURIComponent(id), 'DELETE');
          showNotice(data.message || `已删除员工 #${id}`);
          await loadEmployees();
        } finally {
          btn.disabled = false;
        }
      });
    });

    // 人员编辑弹窗
    const editForm = $('#employee-edit-form');
    const editModal = $('#employee-edit-modal');
    $('#employee-edit-close').addEventListener('click', closeEmployeeEdit);
    $('#employee-edit-cancel').addEventListener('click', closeEmployeeEdit);
    editModal.addEventListener('click', (e) => {
      if (e.target === editModal) closeEmployeeEdit();
    });
    editForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doFormAction('保存失败', $('#employee-edit-error'), async () => {
        const id = editForm.elements.employeeId.value;
        const body = {
          employeeName: editForm.elements.employeeName.value.trim(),
          employeeCode: editForm.elements.employeeCode.value.trim(),
          cardNo: editForm.elements.cardNo.value.trim(),
          deptId: Number(editForm.elements.deptId.value || 0),
          jobId: Number(editForm.elements.jobId.value || 0),
          sex: Number(editForm.elements.sex.value || 0),
          birthday: editForm.elements.birthday.value.trim() || null,
          endDate: editForm.elements.endDate.value.trim(),
          note: editForm.elements.note.value.trim()
        };
        const btn = $('#employee-edit-submit');
        btn.disabled = true;
        try {
          const data = await apiSend('/api/employees/' + encodeURIComponent(id), 'PUT', body);
          showNotice((data.message || `已更新员工 #${id}`) + (data.changed ? `；${data.log || ''}` : '；未检测到变化'));
          closeEmployeeEdit();
          await loadEmployees();
        } finally {
          btn.disabled = false;
        }
      });
    });
    $('#employee-toggle-status').addEventListener('click', () => {
      const row = state.employees.rows.find((r) => String(r.employeeId) === String(editForm.elements.employeeId.value));
      if (!row) return;
      const target = !row.empEnable;
      doAction(target ? '启用失败' : '停用失败', async () => {
        const data = await apiSend(`/api/employees/${encodeURIComponent(row.employeeId)}/status`, 'POST', { enabled: target });
        showNotice(data.message || '状态已更新');
        closeEmployeeEdit();
        await loadEmployees();
      });
    });
    $('#employee-toggle-blacklist').addEventListener('click', () => {
      const row = state.employees.rows.find((r) => String(r.employeeId) === String(editForm.elements.employeeId.value));
      if (!row) return;
      const target = !row.blacklisted;
      doAction(target ? '移入黑名单失败' : '移出黑名单失败', async () => {
        const data = await apiSend(`/api/employees/${encodeURIComponent(row.employeeId)}/blacklist`, 'POST', { blacklisted: target });
        showNotice(data.message || '黑名单状态已更新');
        closeEmployeeEdit();
        await loadEmployees();
      });
    });

    // 卡片操作
    $('#cards-body').addEventListener('click', (e) => {
      const changeBtn = e.target.closest('button[data-card-change-id]');
      if (changeBtn) {
        openCardModal(changeBtn.dataset.cardChangeId);
        return;
      }
      const unbindBtn = e.target.closest('button[data-card-unbind-id]');
      if (!unbindBtn) return;
      const id = unbindBtn.dataset.cardUnbindId;
      const name = unbindBtn.dataset.employeeName || '（空）';
      const card = unbindBtn.dataset.cardNo || '';
      const ok = window.confirm(`确认解绑员工 #${id}（${name}）的卡片 ${card}？\n\n将清空 TEmployee.CardNo 并写入 TLog，不会修改门禁设备。`);
      if (!ok) return;
      doAction('解绑失败', async () => {
        unbindBtn.disabled = true;
        try {
          const data = await apiSend(`/api/employees/${encodeURIComponent(id)}/card`, 'DELETE');
          showNotice(data.message || '已解绑卡片');
          await loadCards();
        } finally {
          unbindBtn.disabled = false;
        }
      });
    });

    const cardForm = $('#card-form');
    const cardModal = $('#card-modal');
    $('#card-modal-close').addEventListener('click', closeCardModal);
    $('#card-cancel').addEventListener('click', closeCardModal);
    cardModal.addEventListener('click', (e) => {
      if (e.target === cardModal) closeCardModal();
    });
    cardForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doFormAction('换卡失败', $('#card-form-error'), async () => {
        const id = cardForm.elements.employeeId.value;
        const btn = $('#card-submit');
        btn.disabled = true;
        try {
          const data = await apiSend(`/api/employees/${encodeURIComponent(id)}/card`, 'PUT', {
            cardNo: cardForm.elements.cardNo.value.trim()
          });
          showNotice(data.message || '卡片已更新');
          closeCardModal();
          await loadCards();
        } finally {
          btn.disabled = false;
        }
      });
    });

    // 门 / 设备：数据下发（仅 DownloadCards / DownloadCard / Update）
    $('#controls-body').addEventListener('click', (e) => {
      const cardsBtn = e.target.closest('button[data-dl-cards]');
      if (cardsBtn) {
        executeControllerAction(cardsBtn.dataset.dlCards, 'DownloadCards');
        return;
      }
      const updateBtn = e.target.closest('button[data-dl-update]');
      if (updateBtn) {
        executeControllerAction(updateBtn.dataset.dlUpdate, 'Update');
      }
    });
    $('#download-all-cards-all').addEventListener('click', () => {
      executeAllControllersAction('DownloadCards');
    });
    $('#download-update-all').addEventListener('click', () => {
      executeAllControllersAction('Update');
    });
    $('#download-refresh').addEventListener('click', () => {
      run(async () => {
        await loadDownloadStatus();
      });
    });
    $('#download-card-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const cardNo = form.elements.cardNo.value.trim();
      if (!/^\d{1,50}$/.test(cardNo)) {
        showError('卡号必须是 1-50 位数字字符串');
        return;
      }
      const controlId = Number(form.elements.controlId.value);
      if (!Number.isInteger(controlId) || controlId < 0) {
        showError('控制器选择无效');
        return;
      }
      let targetText;
      if (controlId === 0) {
        targetText = '全部控制器 (ControlID=0, Target="")';
      } else {
        const controller = (state.controls || []).find((c) => c.controlId === controlId);
        if (!controller) {
          showError('未找到控制器 #' + controlId);
          return;
        }
        targetText = `${controller.name || '未命名控制器'} (ControlID=${controlId}, Target=${controller.name || ''})`;
      }
      const ok = window.confirm(
        `确认向实体控制器下发数据？\n\n` +
        `命令：DownloadCard（下发指定卡）\n` +
        `卡号：${cardNo}\n` +
        `控制器：${targetText}\n\n` +
        '该操作将经旧门禁软件 UDP 接口向实体控制器写入卡数据；不包含开门/关门/锁门/报警控制。'
      );
      if (!ok) return;
      executeSingleDownload('/api/download/card', { controlId, cardNo },
        `下发指定卡 ${cardNo} [${controlId === 0 ? '全部控制器' : targetText}]`);
    });
    $('#download-batch-search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      searchBatchCards();
    });
    $('#download-batch-select-all-results').addEventListener('click', () => {
      selectAllBatchSearchResults();
    });
    $('#download-batch-clear-cards').addEventListener('click', () => {
      state.downloadBatch.selectedCards.clear();
      renderBatchTags();
      renderBatchSearchResults();
    });
    $('#download-batch-search-results').addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-batch-card]');
      if (!cb) return;
      const batch = state.downloadBatch;
      const cardNo = cb.dataset.batchCard;
      const row = batch.searchRows.find((r) => r.cardNo === cardNo);
      if (cb.checked) {
        if (!row || !isBatchCardSelectable(row)) {
          cb.checked = false;
          return;
        }
        if (batch.selectedCards.size >= 50 && !batch.selectedCards.has(cardNo)) {
          cb.checked = false;
          showError('一次最多选择 50 张卡片');
          return;
        }
        batch.selectedCards.set(cardNo, {
          cardNo,
          employeeName: row.employeeName || null,
          employeeCode: row.employeeCode || null
        });
      } else {
        batch.selectedCards.delete(cardNo);
      }
      renderBatchTags();
      renderBatchSearchResults();
    });
    $('#download-batch-tags').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-batch-remove-card]');
      if (!btn) return;
      state.downloadBatch.selectedCards.delete(btn.dataset.batchRemoveCard);
      renderBatchTags();
      renderBatchSearchResults();
    });
    $('#download-batch-controllers').addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-batch-control]');
      if (!cb) return;
      const batch = state.downloadBatch;
      const id = Number(cb.dataset.batchControl);
      if (cb.checked) {
        if (batch.selectedControlIds.size >= 10 && !batch.selectedControlIds.has(id)) {
          cb.checked = false;
          showError('一次最多选择 10 台控制器');
          return;
        }
        batch.selectedControlIds.add(id);
      } else {
        batch.selectedControlIds.delete(id);
      }
      syncBatchButtons();
    });
    $('#download-batch-control-all').addEventListener('change', (e) => {
      const batch = state.downloadBatch;
      const controllers = batchControllers();
      if (e.target.checked) {
        if (controllers.length > 10) {
          batch.selectedControlIds.clear();
          for (const c of controllers.slice(0, 10)) batch.selectedControlIds.add(Number(c.controlId));
          showError('一次最多选择 10 台控制器，已选择前 10 台');
        } else {
          for (const c of controllers) batch.selectedControlIds.add(Number(c.controlId));
        }
      } else {
        batch.selectedControlIds.clear();
      }
      syncBatchControllerChecks();
    });
    $('#download-batch-submit').addEventListener('click', () => {
      executeBatchDownload();
    });

    // 门开放时段过滤
    $('#doortime-include-deleted').addEventListener('change', (e) => {
      state.doortimeIncludeDeleted = !!e.target.checked;
      run(loadSchedule);
    });

    // 部门新增 / 编辑 / 删除
    const deptCreateForm = $('#dept-create-form');
    deptCreateForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doAction('新增部门失败', async () => {
        const data = await apiSend('/api/departments', 'POST', readForm(deptCreateForm));
        showNotice((data.message || '已新增部门') + `；${data.log || ''}`);
        deptCreateForm.reset();
        await loadMeta();
        await loadDict();
      });
    });
    $('#departments-body').addEventListener('click', (e) => {
      const editBtn = e.target.closest('button[data-dept-edit-id]');
      if (editBtn) {
        openDeptEdit(editBtn.dataset.deptEditId);
        return;
      }
      const delBtn = e.target.closest('button[data-dept-delete-id]');
      if (!delBtn) return;
      const id = delBtn.dataset.deptDeleteId;
      const name = delBtn.dataset.deptName || '';
      if (!window.confirm(`确认删除部门 #${id}（${name}）？\n\n仅当未被员工/用户部门范围引用时允许物理删除（TDeptA 无软删除列），并写入 TLog。`)) return;
      doAction('删除部门失败', async () => {
        const data = await apiSend('/api/departments/' + encodeURIComponent(id), 'DELETE');
        showNotice((data.message || '已删除部门') + `；${data.log || ''}`);
        await loadMeta();
        await loadDict();
      });
    });
    const deptEditForm = $('#dept-edit-form');
    const deptModal = $('#dept-edit-modal');
    $('#dept-edit-close').addEventListener('click', () => { deptModal.hidden = true; });
    $('#dept-edit-cancel').addEventListener('click', () => { deptModal.hidden = true; });
    deptModal.addEventListener('click', (e) => { if (e.target === deptModal) deptModal.hidden = true; });
    deptEditForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doAction('修改部门失败', async () => {
        const id = deptEditForm.elements.deptId.value;
        const body = {
          deptName: deptEditForm.elements.deptName.value.trim(),
          deptCode: deptEditForm.elements.deptCode.value.trim(),
          note: deptEditForm.elements.note.value.trim()
        };
        const data = await apiSend('/api/departments/' + encodeURIComponent(id), 'PUT', body);
        showNotice((data.message || '已更新部门') + (data.changed ? `；${data.log || ''}` : '；未检测到变化'));
        deptModal.hidden = true;
        await loadMeta();
        await loadDict();
      });
    });

    // 职位新增 / 编辑 / 删除
    const jobCreateForm = $('#job-create-form');
    jobCreateForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doAction('新增职位失败', async () => {
        const data = await apiSend('/api/jobs', 'POST', readForm(jobCreateForm));
        showNotice((data.message || '已新增职位') + `；${data.log || ''}`);
        jobCreateForm.reset();
        await loadMeta();
        await loadDict();
      });
    });
    $('#jobs-body').addEventListener('click', (e) => {
      const editBtn = e.target.closest('button[data-job-edit-id]');
      if (editBtn) {
        openJobEdit(editBtn.dataset.jobEditId);
        return;
      }
      const delBtn = e.target.closest('button[data-job-delete-id]');
      if (!delBtn) return;
      const id = delBtn.dataset.jobDeleteId;
      const name = delBtn.dataset.jobName || '';
      if (!window.confirm(`确认删除职位 #${id}（${name}）？\n\n仅当未被员工引用时允许物理删除（TJob 无软删除列），并写入 TLog。`)) return;
      doAction('删除职位失败', async () => {
        const data = await apiSend('/api/jobs/' + encodeURIComponent(id), 'DELETE');
        showNotice((data.message || '已删除职位') + `；${data.log || ''}`);
        await loadMeta();
        await loadDict();
      });
    });
    const jobEditForm = $('#job-edit-form');
    const jobModal = $('#job-edit-modal');
    $('#job-edit-close').addEventListener('click', () => { jobModal.hidden = true; });
    $('#job-edit-cancel').addEventListener('click', () => { jobModal.hidden = true; });
    jobModal.addEventListener('click', (e) => { if (e.target === jobModal) jobModal.hidden = true; });
    jobEditForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doAction('修改职位失败', async () => {
        const id = jobEditForm.elements.jobId.value;
        const body = {
          jobName: jobEditForm.elements.jobName.value.trim(),
          jobCode: jobEditForm.elements.jobCode.value.trim(),
          note: jobEditForm.elements.note.value.trim()
        };
        const data = await apiSend('/api/jobs/' + encodeURIComponent(id), 'PUT', body);
        showNotice((data.message || '已更新职位') + (data.changed ? `；${data.log || ''}` : '；未检测到变化'));
        jobModal.hidden = true;
        await loadMeta();
        await loadDict();
      });
    });

    applyDefaultReportFilters();
    loadMeta().then(() => run(loadOverview));
  });
})();
