'use strict';
// Hotmail / Outlook tab. Loaded before app.js so it can read the sign-in result from the URL
// before app.js tidies the address bar. Gmail's app.js is not changed by this file.
(() => {
  const $ = id => document.getElementById(id);
  const tabs = { gmail: $('tab-gmail'), hotmail: $('tab-hotmail') };
  const views = { gmail: $('gmail-view'), hotmail: $('hotmail-view') };
  const el = {
    banner: $('ms-banner'), connect: $('ms-connect'), destination: $('ms-destination'), appError: $('ms-app-error'),
    masterSummary: $('ms-master-summary'), masterPill: $('ms-master-pill'), allOn: $('ms-all-on'), allOff: $('ms-all-off'),
    progress: $('ms-progress'), progressBar: $('ms-progress-bar'), progressText: $('ms-progress-text'), resume: $('ms-resume'),
    stats: $('ms-stats'), summary: $('ms-summary'), refresh: $('ms-refresh'), search: $('ms-search'), list: $('ms-accounts'),
    filters: document.querySelector('#hotmail-view .filters'), toast: $('toast'),
  };
  let accounts = [], status = null, filter = 'all', loaded = false, bulkRunning = false, toastTimer;

  function toast(message) {
    el.toast.textContent = message;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 4500);
  }
  function banner(message, kind) {
    el.banner.textContent = message;
    el.banner.className = 'banner ' + (kind || 'info');
    el.banner.hidden = false;
  }
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function api(path, options = {}) {
    const headers = { 'X-Gmail-Connect': '1', ...(options.body ? { 'Content-Type': 'application/json' } : {}) };
    let res;
    try { res = await fetch(path, { ...options, headers, credentials: 'same-origin' }); }
    catch { throw new Error('Network error. Check your connection and try again.'); }
    if (res.status === 401 || res.redirected) { location.reload(); throw new Error('Session expired. Reloading…'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
    return data;
  }
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

  function timeAgo(iso) {
    if (!iso) return 'not checked yet';
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return 'checked just now';
    if (s < 3600) return 'checked ' + Math.round(s / 60) + ' min ago';
    if (s < 86400) return 'checked ' + Math.round(s / 3600) + ' h ago';
    return 'checked ' + Math.round(s / 86400) + ' d ago';
  }

  // ---------- Tabs ----------
  function showTab(name) {
    for (const k of Object.keys(tabs)) {
      const on = k === name;
      tabs[k].setAttribute('aria-selected', String(on));
      tabs[k].classList.toggle('active', on);
      views[k].hidden = !on;
    }
    if (name === 'hotmail' && !loaded) { loaded = true; loadAll(); }
  }
  tabs.gmail.addEventListener('click', () => showTab('gmail'));
  tabs.hotmail.addEventListener('click', () => showTab('hotmail'));

  // ---------- Status ----------
  function setCheck(id, ok, okText, badText) {
    const li = $(id);
    li.className = ok ? 'ok' : 'bad';
    li.querySelector('.ico').textContent = ok ? '✓' : '!';
    li.lastChild.textContent = ' ' + (ok ? okText : badText);
  }

  function renderStatus() {
    const s = status;
    el.destination.textContent = s.destination;
    setCheck('ms-chk-signin', s.configured, 'Microsoft sign-in ready', 'Microsoft sign-in not configured yet');
    setCheck('ms-chk-dest', s.destinationLocked, 'Forwarding to ' + s.destination, 'Destination setting does not match. Forwarding changes are paused.');
    el.connect.disabled = !s.configured || bulkRunning;
    el.connect.textContent = s.configured ? '＋ Connect Hotmail / Outlook' : 'Microsoft sign-in not configured';
    el.appError.hidden = !s.appError;
    el.appError.textContent = s.appError ? 'Microsoft app problem: ' + s.appError : '';
    const c = s.counts;
    el.masterPill.textContent = s.master === 'on' ? 'All on' : 'All off';
    el.masterPill.className = 'pill' + (s.master === 'on' ? '' : ' muted-pill');
    el.masterSummary.textContent = c.total
      ? c.forwarding + ' of ' + c.total + ' forwarding to ' + s.destination
      : 'No accounts connected yet';
    el.allOn.disabled = el.allOff.disabled = !s.configured || !c.total || bulkRunning;
    const pending = c.updating + c.attention;
    el.resume.hidden = !pending || bulkRunning || !s.configured;
    el.resume.textContent = 'Retry ' + pending + ' unfinished change' + (pending === 1 ? '' : 's');
    const stat = (label, n, cls) => '<div class="stat ' + cls + '"><b>' + n + '</b><span>' + label + '</span></div>';
    el.stats.innerHTML = stat('Forwarding', c.forwarding, 'good') + stat('Off', c.off, '') + stat('Updating', c.updating, 'info') +
      stat('Needs attention', c.attention, c.attention ? 'warn' : '') + stat('Reconnect', c.reconnect, c.reconnect ? 'warn' : '');
  }

  async function loadStatus() {
    try { status = await api('/api/ms/status'); renderStatus(); }
    catch (e) { toast(e.message); }
  }

  // ---------- Accounts ----------
  function stateOf(a) {
    if (a.status === 'reauthorize') return ['Reconnect needed', 'warn'];
    if (a.updating) return [a.forwarding ? 'Turning on…' : 'Turning off…', 'info'];
    if (a.state === 'blocked') return ['Blocked by Outlook', 'warn'];
    if (a.state === 'error') return ['Error', 'warn'];
    if (a.forwarding && a.state === 'on') return ['Forwarding', ''];
    if (!a.forwarding && a.state === 'off') return ['Off', 'muted-pill'];
    return ['Pending', 'info'];
  }
  const needsAttention = a => a.status === 'reauthorize' || a.state === 'error' || a.state === 'blocked';

  function renderAccounts() {
    const q = el.search.value.trim().toLowerCase();
    const shown = accounts.filter(a =>
      (!q || a.email.includes(q) || String(a.displayName || '').toLowerCase().includes(q)) &&
      (filter === 'all' || (filter === 'attention' && needsAttention(a)) || (filter === 'off' && !a.forwarding)));
    el.summary.textContent = accounts.length + ' connected account' + (accounts.length === 1 ? '' : 's') +
      (shown.length !== accounts.length ? ' · ' + shown.length + ' shown' : '');
    if (!accounts.length) {
      el.list.innerHTML = '<div class="empty"><div class="empty-icon">📨</div><strong>No Hotmail accounts yet</strong><p>Tap Connect Hotmail / Outlook to add your first account.</p></div>';
      return;
    }
    if (!shown.length) { el.list.innerHTML = '<div class="empty"><strong>No matching accounts</strong></div>'; return; }
    el.list.innerHTML = shown.map(a => {
      const [label, cls] = stateOf(a);
      const reconnect = a.status === 'reauthorize';
      return '<article class="account" data-id="' + esc(a.id) + '">' +
        '<div class="account-top"><div class="avatar ms">O</div><div class="account-info"><strong>' + esc(a.email) + '</strong>' +
        '<small><span class="pill ' + cls + '">' + esc(label) + '</span> <span class="when">' + esc(timeAgo(a.lastChecked)) + '</span></small></div>' +
        '<button type="button" class="switch" role="switch" aria-checked="' + a.forwarding + '" data-toggle="' + esc(a.id) + '"' +
        (bulkRunning ? ' disabled' : '') + ' aria-label="Forwarding for ' + esc(a.email) + '"><span></span></button></div>' +
        (a.error ? '<p class="error-line">' + esc(a.error) + '</p>' : '') +
        (a.note && !a.error ? '<p class="note-line">' + esc(a.note) + '</p>' : '') +
        '<div class="actions">' +
        (reconnect ? '<button type="button" class="strong" data-reconnect="' + esc(a.id) + '">Reconnect</button>'
          : '<button type="button" data-check="' + esc(a.id) + '">Check now</button>') +
        '<button type="button" class="danger" data-remove="' + esc(a.id) + '" data-email="' + esc(a.email) + '">Disconnect</button>' +
        '</div></article>';
    }).join('');
  }

  async function loadAccounts() {
    try { accounts = (await api('/api/ms/accounts')).accounts || []; renderAccounts(); }
    catch (e) { el.summary.textContent = 'Could not load accounts'; toast(e.message); }
  }
  const loadAll = () => Promise.all([loadStatus(), loadAccounts()]);

  function replaceAccount(a) {
    const i = accounts.findIndex(x => x.id === a.id);
    if (i >= 0) accounts[i] = a;
    renderAccounts();
  }

  async function startConnect(accountId) {
    el.connect.disabled = true;
    try {
      const d = await post('/api/ms/oauth/start', accountId ? { accountId } : {});
      location.assign(d.url);
    } catch (e) {
      toast(e.message);
      el.connect.disabled = false;
    }
  }

  el.list.addEventListener('click', async ev => {
    const btn = ev.target.closest('button');
    if (!btn || btn.disabled) return;
    if (btn.dataset.toggle) {
      const id = btn.dataset.toggle;
      const enabled = btn.getAttribute('aria-checked') !== 'true';
      btn.disabled = true;
      btn.setAttribute('aria-checked', String(enabled));
      try {
        const r = await post('/api/ms/accounts/' + encodeURIComponent(id) + '/forwarding', { enabled });
        replaceAccount(r.account);
        if (r.message) toast(r.message);
        else if (r.account.error) toast(r.account.error);
        else toast('Forwarding ' + (enabled ? 'on' : 'off') + ' for ' + r.account.email);
      } catch (e) { toast(e.message); await loadAccounts(); }
      loadStatus();
      return;
    }
    if (btn.dataset.check) {
      btn.disabled = true; btn.textContent = 'Checking…';
      try {
        const r = await post('/api/ms/accounts/' + encodeURIComponent(btn.dataset.check) + '/check');
        replaceAccount(r.account);
        toast(r.message || r.account.error || 'Checked: ' + stateOf(r.account)[0]);
      } catch (e) { toast(e.message); renderAccounts(); }
      loadStatus();
      return;
    }
    if (btn.dataset.reconnect) return startConnect(btn.dataset.reconnect);
    if (btn.dataset.remove) {
      if (!confirm('Disconnect ' + btn.dataset.email + '?\n\nIts Outlook forwarding rule will be removed, so it stops forwarding to ' + (status?.destination || 'the destination') + '. Mail already in the inbox is not touched.')) return;
      btn.disabled = true;
      try {
        const r = await api('/api/ms/accounts/' + encodeURIComponent(btn.dataset.remove), { method: 'DELETE' });
        if (r.warning) banner(r.warning, 'bad'); else toast('Account disconnected');
      } catch (e) { toast(e.message); }
      loadAll();
    }
  });

  // ---------- Bulk (master switch) ----------
  function setBulk(running) {
    bulkRunning = running;
    el.progress.hidden = !running && !el.progressText.textContent;
    if (status) renderStatus();
    renderAccounts();
  }
  function showProgress(done, total, text) {
    el.progress.hidden = false;
    el.progressBar.max = Math.max(total, 1);
    el.progressBar.value = Math.min(done, total);
    el.progressText.textContent = text;
  }

  async function runBulk(since, total, verb) {
    const failures = new Map();
    let idle = 0, throttled = false, remaining = total;
    showProgress(0, total, verb + ' 0 of ' + total + '…');
    while (remaining > 0) {
      const r = await post('/api/ms/apply', { since });
      for (const f of r.failures || []) failures.set(f.id, f);
      remaining = r.remaining;
      const done = Math.max(0, total - remaining);
      showProgress(done, total, verb + ' ' + done + ' of ' + total + '…');
      if (r.throttled) { throttled = true; break; }
      if (!r.processed) { if (++idle >= 3) break; await sleep(1500); } else idle = 0;
    }
    const failed = failures.size;
    const done = total - remaining;
    let msg = 'Done: ' + (done - failed) + ' of ' + total + ' updated.';
    if (failed) msg += ' ' + failed + ' need attention (see the list).';
    if (throttled) msg += ' Microsoft asked to slow down. The rest will finish automatically within the hour.';
    else if (remaining > 0) msg += ' ' + remaining + ' are busy and will finish automatically.';
    showProgress(total, total, msg);
    return failed || remaining ? 'bad' : 'ok';
  }

  async function bulk(enabled) {
    const n = status?.counts.total || 0;
    const question = enabled
      ? 'Turn forwarding ON for all ' + n + ' accounts?\n\nEvery inbox will forward new mail to ' + status.destination + ' and keep its own copy.'
      : 'Turn forwarding OFF for all ' + n + ' accounts?\n\nNew mail will stay only in each Outlook inbox.';
    if (!confirm(question)) return;
    setBulk(true);
    try {
      const start = await post('/api/ms/master', { enabled });
      if (!start.total) showProgress(1, 1, 'All accounts were already ' + (enabled ? 'on' : 'off') + '.');
      else await runBulk(start.since, start.total, enabled ? 'Turning on' : 'Turning off');
    } catch (e) { toast(e.message); el.progressText.textContent = 'Stopped: ' + e.message; }
    setBulk(false);
    loadAll();
  }

  async function resume() {
    setBulk(true);
    try {
      const start = await post('/api/ms/run');
      if (!start.total) showProgress(1, 1, 'Nothing left to update.');
      else await runBulk(start.since, start.total, 'Updating');
    } catch (e) { toast(e.message); el.progressText.textContent = 'Stopped: ' + e.message; }
    setBulk(false);
    loadAll();
  }

  el.allOn.addEventListener('click', () => bulk(true));
  el.allOff.addEventListener('click', () => bulk(false));
  el.resume.addEventListener('click', resume);
  el.connect.addEventListener('click', () => startConnect());
  el.refresh.addEventListener('click', loadAll);
  el.search.addEventListener('input', renderAccounts);
  el.filters.addEventListener('click', ev => {
    const b = ev.target.closest('button[data-filter]');
    if (!b) return;
    filter = b.dataset.filter;
    for (const x of el.filters.querySelectorAll('button')) x.classList.toggle('active', x === b);
    renderAccounts();
  });
  window.addEventListener('beforeunload', ev => { if (bulkRunning) { ev.preventDefault(); ev.returnValue = ''; } });

  // ---------- Sign-in result ----------
  const ERRORS = {
    state: 'The Microsoft sign-in link was invalid or already used. Please try again.',
    expired: 'The Microsoft sign-in took too long. Please try again.',
    denied: 'Microsoft access was not granted.',
    microsoft: 'Microsoft returned an error. Please try again.',
    exchange: 'Could not complete Microsoft sign-in. Please try again.',
    app: 'Microsoft rejected this app\'s credentials. The client secret may have expired.',
    scope: 'The connection was refused: Microsoft did not grant exactly the inbox-rules permission this app asks for.',
    refresh: 'Microsoft did not allow staying signed in. Please try again and accept all requested permissions.',
    profile: 'Could not read the address of this Microsoft account.',
    config: 'Microsoft sign-in is not configured on the server.',
  };
  const params = new URLSearchParams(location.search);
  if (params.get('tab') === 'hotmail') {
    showTab('hotmail');
    const c = params.get('ms_connected'), err = params.get('ms_error');
    if (c === '1') banner('Account connected. Forwarding is being set up; check its status below.', 'ok');
    else if (c === 'updated') banner('Account reconnected.', 'ok');
    else if (err) banner(ERRORS[err] || 'Something went wrong.', 'bad');
  }
})();
