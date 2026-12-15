'use strict';

(function () {
  const state = {
    view: 'overview',
    meta: null,
    events: { page: 1, filters: {} },
    employees: { page: 1, filters: {} },
    cards: { page: 1, filters: {} }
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

  async function run(fn) {
    try {
      clearError();
      await fn();
    } catch (err) {
      showError('加载失败：' + err.message);
    }
  }

  async function apiSend(path, method, body) {
    const res = await fetch(path, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch (err) { /* ignore */ }
    if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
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
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    let body = null;
    try { body = await res.json(); } catch (err) { /* ignore */ }
    if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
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

  async function loadMeta() {
    try {
      state.meta = await api('/api/meta');
      const doorSel = $('#filter-door');
      for (const d of state.meta.doors || []) {
        const o = document.createElement('option');
        o.value = String(d.doorId);
        o.textContent = `${d.name} (#${d.doorId})`;
        doorSel.appendChild(o);
      }
      const typeSel = $('#filter-event-type');
      for (const t of state.meta.eventTypes || []) {
        const o = document.createElement('option');
        o.value = String(t.eventType);
        o.textContent = `${t.name} (#${t.eventType})`;
        typeSel.appendChild(o);
      }
      const deptSel = $('#filter-dept');
      const createDeptSel = $('#create-dept');
      for (const d of state.meta.departments || []) {
        const o = document.createElement('option');
        o.value = String(d.deptId);
        o.textContent = `${d.name} (#${d.deptId})`;
        deptSel.appendChild(o);
        if (createDeptSel) {
          const o2 = document.createElement('option');
          o2.value = String(d.deptId);
          o2.textContent = `${d.name} (#${d.deptId})`;
          createDeptSel.appendChild(o2);
        }
      }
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

  async function exportEvents() {
    const btn = $('#events-export');
    const note = $('#export-note');
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(state.events.filters)) {
      if (v !== '' && v !== null && v !== undefined) qs.set(k, v);
    }
    const url = '/api/events.csv' + (qs.toString() ? '?' + qs.toString() : '');
    btn.disabled = true;
    btn.textContent = '导出中…';
    if (note) note.textContent = '';
    try {
      const res = await fetch(url);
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
      a.download = m ? m[1] : 'events.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
      const truncated = res.headers.get('X-Export-Truncated') === 'true';
      const rows = res.headers.get('X-Export-Rows') || '0';
      if (note) {
        note.textContent = truncated
          ? `已导出 ${fmtNum(rows)} 条（超过上限，结果已截断）`
          : `已导出 ${fmtNum(rows)} 条`;
      }
    } catch (err) {
      showError('导出失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '导出 CSV';
    }
  }

  // ---------------- 人员 ----------------
  async function loadEmployees() {
    const st = state.employees;
    const data = await api('/api/employees', Object.assign({}, st.filters, { page: st.page }));
    $('#employees-meta').textContent = `共 ${fmtNum(data.total)} 人`;
    const tbody = $('#employees-body');
    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(8, '没有符合条件的人员');
    } else {
      tbody.innerHTML = data.rows.map((r) => {
        const delBtn = r.stateCode === 'deleted'
          ? '<span class="meta">已删除</span>'
          : `<button type="button" class="btn danger sm" data-delete-id="${esc(r.employeeId)}" ` +
            `data-employee-name="${esc(r.employeeName || '')}" data-employee-code="${esc(r.employeeCode || '')}" ` +
            `data-card-no="${esc(r.cardNo || '')}">删除</button>`;
        return `
        <tr>
          <td class="mono">${esc(r.employeeCode || '—')}</td>
          <td>${esc(r.employeeName || '—')}</td>
          <td class="mono">${esc(r.cardNo || '—')}</td>
          <td>${esc(r.deptName || '—')}</td>
          <td>${stateBadge(r.stateCode, r.state)}</td>
          <td class="mono">${esc(r.regDate || '—')}</td>
          <td class="mono">${esc(r.endDate || '—')}</td>
          <td>${delBtn}</td>
        </tr>`;
      }).join('');
    }
    renderPager('employees-pager', data, (p) => {
      st.page = p;
      run(loadEmployees);
    });
  }

  // ---------------- 卡片 ----------------
  async function loadCards() {
    const st = state.cards;
    const data = await api('/api/cards', Object.assign({}, st.filters, { page: st.page }));
    $('#cards-meta').textContent = `共 ${fmtNum(data.total)} 张`;
    const tbody = $('#cards-body');
    if (!data.rows.length) {
      tbody.innerHTML = emptyRow(6, '没有符合条件的卡片');
    } else {
      tbody.innerHTML = data.rows.map((r) => `
        <tr>
          <td class="mono">${esc(r.cardNo || '—')}</td>
          <td>${esc(r.employeeName || '—')}</td>
          <td class="mono">${esc(r.employeeCode || '—')}</td>
          <td>${esc(r.deptName || '—')}</td>
          <td>${stateBadge(r.stateCode, r.state)}</td>
          <td class="mono">${esc(r.endDate || '—')}</td>
        </tr>`).join('');
    }
    renderPager('cards-pager', data, (p) => {
      st.page = p;
      run(loadCards);
    });
  }

  // ---------------- 门 / 设备 ----------------
  async function loadDoors() {
    const data = await api('/api/doors');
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
        <td class="mono">${esc(d.lastUpdate || '—')}</td>
      </tr>`).join('') : emptyRow(7, '暂无门记录');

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
      </tr>`).join('') : emptyRow(8, '暂无控制器记录');
  }

  // ---------------- 导航 / 表单 ----------------
  const loaders = {
    overview: loadOverview,
    events: loadEvents,
    employees: loadEmployees,
    cards: loadCards,
    doors: loadDoors
  };

  function switchView(view) {
    if (!loaders[view]) return;
    state.view = view;
    $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $$('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + view));
    run(loaders[view]);
  }

  function wireFilterForm(formId, stateKey, resetId) {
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

    $('#events-export').addEventListener('click', () => run(exportEvents));
    $('#events-reset').addEventListener('click', () => {
      const note = $('#export-note');
      if (note) note.textContent = '';
    });

    const createPanel = $('#employee-create-panel');
    const createForm = $('#employee-create-form');
    $('#employee-create-toggle').addEventListener('click', () => {
      createPanel.hidden = !createPanel.hidden;
      if (!createPanel.hidden) {
        const first = createForm.querySelector('input[name="employeeName"]');
        if (first) first.focus();
      }
    });
    $('#employee-create-cancel').addEventListener('click', () => {
      createForm.reset();
      createPanel.hidden = true;
    });
    createForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doAction('新增失败', async () => {
        const btn = $('#employee-create-submit');
        btn.disabled = true;
        try {
          const data = await apiSend('/api/employees', 'POST', readForm(createForm));
          showNotice(`已新增员工 #${data.employeeId}（工号 ${data.employeeCode}，姓名 ${data.employeeName}）` +
            (data.reusedDeletedRow ? '，复用了软删除空行' : '') + `；${data.log || '已写 TLog'}`);
          createForm.reset();
          createPanel.hidden = true;
          const filterForm = document.getElementById('employees-form');
          if (filterForm) {
            filterForm.reset();
            const qInput = filterForm.querySelector('input[name="q"]');
            if (qInput) qInput.value = data.employeeName;
          }
          state.employees.filters = { q: data.employeeName };
          state.employees.page = 1;
          await loadEmployees();
        } finally {
          btn.disabled = false;
        }
      });
    });

    $('#employees-body').addEventListener('click', (e) => {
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

    loadMeta().then(() => run(loadOverview));
  });
})();
