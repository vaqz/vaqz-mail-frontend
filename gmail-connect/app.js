'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const connectBtn = $('connect'), refreshBtn = $('refresh'), accountsEl = $('accounts'),
    summaryEl = $('summary'), toastEl = $('toast'), bannerEl = $('banner');
  let toastTimer;

  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 4000);
  }

  function banner(message, kind) {
    bannerEl.textContent = message;
    bannerEl.className = 'banner ' + (kind || 'info');
    bannerEl.hidden = false;
  }

  async function api(path, options = {}) {
    const headers = { 'X-Gmail-Connect': '1', ...(options.body ? { 'Content-Type': 'application/json' } : {}) };
    let res;
    try {
      res = await fetch(path, { ...options, headers, credentials: 'same-origin' });
    } catch {
      throw new Error('Network error. Check your connection and try again.');
    }
    if (res.status === 401 || res.redirected) {
      location.reload(); // Cloudflare Access session expired: reload to sign in again.
      throw new Error('Session expired. Reloading…');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
    return data;
  }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function timeAgo(value) {
    if (!value) return 'never';
    const t = Date.parse(String(value).includes('T') ? value : value.replace(' ', 'T') + 'Z');
    if (Number.isNaN(t)) return String(value);
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }

  function setCheck(id, ok, okText, badText) {
    const li = $(id);
    li.className = ok ? 'ok' : 'bad';
    li.querySelector('.ico').textContent = ok ? '✓' : '!';
    li.lastChild.textContent = ' ' + (ok ? okText : badText);
  }

  async function loadStatus() {
    try {
      const s = await api('/api/status');
      $('user').textContent = s.user;
      $('destination').textContent = s.destination;
      setCheck('chk-oauth', s.oauthConfigured, 'Google sign-in ready', 'Google sign-in not configured yet');
      setCheck('chk-delivery', s.deliveryConfigured, 'Delivery ready', 'Delivery not configured yet');
      setCheck('chk-instant', s.instantConfigured, 'Instant delivery on', 'Instant delivery not set up (checks every minute)');
      connectBtn.disabled = !s.oauthConfigured;
      if (!s.oauthConfigured) connectBtn.textContent = 'Google sign-in not configured';
    } catch (e) {
      toast(e.message);
    }
  }

  const STATUS_LABEL = { active: 'Active', reauthorize: 'Reconnect needed', paused: 'Paused' };

  function render(list) {
    summaryEl.textContent = list.length + ' connected account' + (list.length === 1 ? '' : 's');
    if (!list.length) {
      accountsEl.innerHTML = '<div class="empty"><div class="empty-icon">📬</div><strong>No accounts connected yet</strong><p>Tap Connect Gmail to add your first account.</p></div>';
      return;
    }
    accountsEl.innerHTML = list.map(a => {
      const r = a.last_sync_result || {};
      const pillClass = a.status === 'active' ? 'pill' : 'pill warn';
      const detail = 'Last sync ' + esc(timeAgo(a.last_sync_at)) +
        (a.last_sync_at ? ' · ' + (r.forwarded || 0) + ' new' : '') +
        ' · ' + (a.messages_forwarded || 0) + ' forwarded total' + (a.instant ? ' · ⚡ instant' : '');
      return '<article class="account">' +
        '<div class="account-top"><div class="avatar">G</div><div class="account-info"><strong>' + esc(a.email) + '</strong>' +
        '<small>' + detail + '</small></div><span class="' + pillClass + '">' + esc(STATUS_LABEL[a.status] || a.status) + '</span></div>' +
        (a.last_error ? '<p class="error-line">' + esc(a.last_error) + '</p>' : '') +
        (a.watch_error && a.status === 'active' ? '<p class="error-line">Instant delivery: ' + esc(a.watch_error) + '</p>' : '') +
        '<div class="actions">' +
        (a.status === 'active'
          ? '<button type="button" data-sync="' + esc(a.id) + '">Sync now</button>'
          : '<button type="button" data-reconnect="1">Reconnect</button>') +
        '<button type="button" class="danger" data-remove="' + esc(a.id) + '" data-email="' + esc(a.email) + '">Disconnect</button>' +
        '</div></article>';
    }).join('');
  }

  async function loadAccounts() {
    try {
      const d = await api('/api/accounts');
      render(d.accounts || []);
    } catch (e) {
      summaryEl.textContent = 'Could not load accounts';
      toast(e.message);
    }
  }

  async function startConnect() {
    connectBtn.disabled = true;
    const label = connectBtn.textContent;
    connectBtn.textContent = 'Opening Google…';
    try {
      const d = await api('/api/oauth/start', { method: 'POST' });
      location.assign(d.url);
    } catch (e) {
      toast(e.message);
      connectBtn.disabled = false;
      connectBtn.textContent = label;
    }
  }

  accountsEl.addEventListener('click', async ev => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    if (btn.dataset.reconnect) return startConnect();
    if (btn.dataset.sync) {
      btn.disabled = true; btn.textContent = 'Syncing…';
      try {
        const r = await api('/api/accounts/' + encodeURIComponent(btn.dataset.sync) + '/sync', { method: 'POST' });
        if (r.skipped) toast(r.reason);
        else if (r.error) toast(r.error);
        else toast('Sync done: ' + r.forwarded + ' forwarded' + (r.pending ? ', ' + r.pending + ' still pending' : ''));
      } catch (e) { toast(e.message); }
      loadAccounts();
    }
    if (btn.dataset.remove) {
      if (!confirm('Disconnect ' + btn.dataset.email + '? Gmail access will be revoked.')) return;
      btn.disabled = true;
      try { await api('/api/accounts/' + encodeURIComponent(btn.dataset.remove), { method: 'DELETE' }); toast('Account disconnected'); }
      catch (e) { toast(e.message); }
      loadAccounts();
    }
  });

  connectBtn.addEventListener('click', startConnect);
  refreshBtn.addEventListener('click', () => { loadStatus(); loadAccounts(); });

  const ERRORS = {
    state: 'The sign-in link was invalid or already used. Please try again.',
    expired: 'The sign-in took too long. Please try again.',
    denied: 'Google access was not granted.',
    google: 'Google returned an error. Please try again.',
    exchange: 'Could not complete Google sign-in. Please try again.',
    scope: 'Only read-only Gmail access is allowed. The connection was refused.',
    profile: 'Could not read the Gmail address for this account.',
    refresh: 'Google did not issue offline access. Remove the app at myaccount.google.com/permissions and connect again.',
    config: 'Google sign-in is not configured on the server.',
  };
  const params = new URLSearchParams(location.search);
  if (params.get('connected') === '1') banner('Gmail account connected. New messages will be forwarded from now on.', 'ok');
  else if (params.get('connected') === 'updated') banner('Gmail account reconnected.', 'ok');
  else if (params.get('error')) banner(ERRORS[params.get('error')] || 'Something went wrong.', 'bad');
  if (params.toString()) history.replaceState(null, '', location.pathname);

  loadStatus();
  loadAccounts();
})();
