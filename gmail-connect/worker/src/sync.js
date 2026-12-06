// Gmail -> fixed destination mailbox synchronization.
import {
  CURSOR_OVERLAP_SECONDS, DEFAULT_MAX_MESSAGES_PER_RUN, FIXED_DESTINATION, MAX_BODY_CHARS, MAX_FULL_MESSAGE_BYTES,
  MAX_SEND_ATTEMPTS, SUBREQUEST_BUDGET, SYNC_LOCK_SECONDS,
} from './config.js';
import { fromB64url } from './crypto.js';
import { Budget, BudgetExceeded, GmailError, ReauthRequired, getAccessToken, gmailGet } from './google.js';

export function deliveryConfigured(env) {
  return Boolean(env.EMAIL && env.SEND_FROM && destinationLocked(env));
}

// The destination is fixed in code. A mismatching DESTINATION_EMAIL var disables delivery
// instead of redirecting mail anywhere else.
export function destinationLocked(env) {
  return !env.DESTINATION_EMAIL || String(env.DESTINATION_EMAIL).toLowerCase() === FIXED_DESTINATION;
}

const nowSec = () => Math.floor(Date.now() / 1000);

function header(headers, name) {
  const h = (headers || []).find(x => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? String(h.value) : '';
}

function decodePart(data) {
  try { return new TextDecoder().decode(fromB64url(data)); } catch { return ''; }
}

export function extractMessage(msg) {
  const text = [], html = [], attachments = [];
  const summaryOnly = Number(msg.sizeEstimate || 0) > MAX_FULL_MESSAGE_BYTES;
  (function walk(p) {
    if (!p) return;
    if (p.filename) attachments.push(p.filename);
    else if (!summaryOnly && p.body && p.body.data) {
      if (p.mimeType === 'text/html') html.push(decodePart(p.body.data));
      else if (p.mimeType === 'text/plain') text.push(decodePart(p.body.data));
    }
    (p.parts || []).forEach(walk);
  })(msg.payload);
  const headers = msg.payload?.headers || [];
  return {
    subject: header(headers, 'Subject') || '(no subject)',
    from: header(headers, 'From'),
    to: header(headers, 'To'),
    date: header(headers, 'Date'),
    text: text.join('\n\n').slice(0, MAX_BODY_CHARS),
    html: html.join('\n').slice(0, MAX_BODY_CHARS),
    attachments,
    snippet: msg.snippet || '',
    summaryOnly,
  };
}

const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Pull a bare address out of a From header for Reply-To.
function bareAddress(from) {
  const m = String(from).match(/<([^<>\s]+@[^<>\s]+)>/) || String(from).match(/([^\s<>"]+@[^\s<>"]+)/);
  return m ? m[1] : '';
}

export function buildForward(account, msg, parsed, env) {
  const link = `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(account.email)}#all/${encodeURIComponent(msg.id)}`;
  const meta = [
    `Gmail account: ${account.email}`,
    `From: ${parsed.from}`,
    `To: ${parsed.to}`,
    `Date: ${parsed.date}`,
    `Subject: ${parsed.subject}`,
  ];
  if (parsed.attachments.length) meta.push(`Attachments (open in Gmail): ${parsed.attachments.join(', ')}`);
  if (parsed.summaryOnly) meta.push('Note: this email is large, so only a preview is included. Open it in Gmail for the full message.');
  const text = `Forwarded by Gmail Connect\n${meta.join('\n')}\nOpen in Gmail: ${link}\n\n` +
    (parsed.text || parsed.snippet || '(No plain-text body. Open the original in Gmail.)');
  const headerHtml = '<div style="font:13px/1.5 sans-serif;color:#475467;border-left:3px solid #1d4ed8;padding:8px 12px;margin:0 0 16px">' +
    '<b>Forwarded by Gmail Connect</b><br>' + meta.map(escapeHtml).join('<br>') +
    `<br><a href="${escapeHtml(link)}">Open in Gmail</a></div>`;
  const html = headerHtml + (parsed.html || `<pre style="white-space:pre-wrap">${escapeHtml(parsed.text || parsed.snippet)}</pre>`);
  const replyTo = bareAddress(parsed.from);
  const out = {
    from: { email: env.SEND_FROM, name: 'Gmail Connect' },
    to: FIXED_DESTINATION,
    subject: String(parsed.subject).slice(0, 900),
    text,
    html,
  };
  if (replyTo) out.replyTo = replyTo;
  return out;
}

async function acquireLock(env, id) {
  const now = nowSec();
  const r = await env.DB.prepare('UPDATE connected_accounts SET sync_lock_until=? WHERE id=? AND (sync_lock_until IS NULL OR sync_lock_until<?)')
    .bind(now + SYNC_LOCK_SECONDS, id, now).run();
  return (r.meta?.changes ?? 0) === 1;
}

async function finish(env, id, fields) {
  const sets = ['sync_lock_until=NULL', 'last_sync_at=CURRENT_TIMESTAMP', 'updated_at=CURRENT_TIMESTAMP'];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) { sets.push(`${k}=?`); vals.push(v); }
  await env.DB.prepare(`UPDATE connected_accounts SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();
}

export async function syncAccount(row, env, budget, opts = {}) {
  if (row.status !== 'active') return { skipped: true, reason: 'Account needs reconnection' };
  if (!deliveryConfigured(env)) return { skipped: true, reason: 'Delivery is not configured' };
  if (!(await acquireLock(env, row.id))) return { skipped: true, reason: 'A sync is already running for this account' };

  const maxMessages = Math.max(1, Number(env.MAX_MESSAGES_PER_RUN) || opts.maxMessages || DEFAULT_MAX_MESSAGES_PER_RUN);
  let forwarded = 0, skipped = 0, failed = 0, pending = 0;
  let cursor = Number(row.sync_cursor) || nowSec();
  try {
    let access = await getAccessToken(row, env, budget);
    const call = async path => {
      try { return await gmailGet(budget, access, path); }
      catch (e) {
        if (!(e instanceof ReauthRequired)) throw e;
        access = await getAccessToken(row, env, budget, { forceRefresh: true });
        return gmailGet(budget, access, path);
      }
    };

    const query = `${env.GMAIL_QUERY || 'in:inbox'} after:${Math.max(0, cursor - CURSOR_OVERLAP_SECONDS)}`;
    const ids = [];
    let pageToken;
    for (let page = 0; page < 3; page++) {
      const qs = new URLSearchParams({ q: query, maxResults: '50' });
      if (pageToken) qs.set('pageToken', pageToken);
      const listing = await call('/messages?' + qs);
      for (const m of listing.messages || []) ids.push(m.id);
      pageToken = listing.nextPageToken;
      if (!pageToken || budget.remaining < maxMessages + 3) break;
    }

    // Drop messages that are already finished.
    const done = new Set();
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const r = await env.DB.prepare(`SELECT gmail_message_id FROM synced_messages WHERE account_id=? AND status IN ('sent','skipped','failed') AND gmail_message_id IN (${chunk.map(() => '?').join(',')})`)
        .bind(row.id, ...chunk).all();
      for (const x of r.results || []) done.add(x.gmail_message_id);
    }
    const todo = ids.filter(id => !done.has(id)).reverse(); // Gmail lists newest first; deliver oldest first.
    pending = todo.length;
    let newestProcessed = 0, stoppedEarly = false;

    for (const id of todo) {
      if (forwarded + failed >= maxMessages || budget.remaining < 2) { stoppedEarly = true; break; }
      const before = await env.DB.prepare('SELECT attempts FROM synced_messages WHERE account_id=? AND gmail_message_id=?').bind(row.id, id).first();
      if (before && before.attempts >= MAX_SEND_ATTEMPTS) {
        await recordMessage(env, row.id, id, 0, 'failed', 'Gave up after repeated failures', before.attempts);
        failed++; pending--; continue;
      }
      let msg;
      try { msg = await call(`/messages/${encodeURIComponent(id)}?format=full`); }
      catch (e) {
        if (e instanceof GmailError && e.status === 404) {
          await recordMessage(env, row.id, id, 0, 'skipped', 'Message no longer exists');
          skipped++; pending--; continue;
        }
        throw e;
      }
      const internalDate = Math.floor(Number(msg.internalDate || 0) / 1000);
      const prior = await env.DB.prepare('SELECT attempts FROM synced_messages WHERE account_id=? AND gmail_message_id=?').bind(row.id, id).first();
      const attempts = (prior?.attempts || 0) + 1;
      await recordMessage(env, row.id, id, internalDate, 'sending', null, attempts);
      try {
        await env.EMAIL.send(buildForward(row, msg, extractMessage(msg), env));
        await recordMessage(env, row.id, id, internalDate, 'sent', null, attempts);
        forwarded++; pending--;
        newestProcessed = Math.max(newestProcessed, internalDate);
      } catch (e) {
        const reason = String(e?.message || e).slice(0, 300);
        if (attempts >= MAX_SEND_ATTEMPTS) {
          await recordMessage(env, row.id, id, internalDate, 'failed', reason, attempts);
          failed++; pending--;
          newestProcessed = Math.max(newestProcessed, internalDate);
        } else {
          await recordMessage(env, row.id, id, internalDate, 'retry', reason, attempts);
          failed++;
          stoppedEarly = true; // keep ordering; retry on the next run
          break;
        }
      }
    }

    if (!stoppedEarly) cursor = Math.max(cursor, newestProcessed, todo.length ? newestProcessed : nowSec() - CURSOR_OVERLAP_SECONDS);
    else if (newestProcessed) cursor = Math.max(cursor, newestProcessed);

    const result = { forwarded, skipped, failed, pending, at: new Date().toISOString() };
    await finish(env, row.id, {
      sync_cursor: cursor,
      last_sync_result: JSON.stringify(result),
      last_error: failed && pending ? 'Some messages could not be delivered yet; they will be retried.' : null,
      messages_forwarded: (Number(row.messages_forwarded) || 0) + forwarded,
    });
    return result;
  } catch (e) {
    let status = row.status, msg;
    if (e instanceof ReauthRequired) { status = 'reauthorize'; msg = 'Google access was revoked or expired. Reconnect this account.'; }
    else if (e instanceof BudgetExceeded) msg = null; // partial run; continue next time
    else msg = String(e?.message || e).slice(0, 300);
    const result = { forwarded, skipped, failed, pending, at: new Date().toISOString(), partial: true };
    await finish(env, row.id, {
      status,
      sync_cursor: cursor,
      last_sync_result: JSON.stringify(result),
      last_error: msg,
      messages_forwarded: (Number(row.messages_forwarded) || 0) + forwarded,
    });
    if (e instanceof BudgetExceeded) return result;
    if (e instanceof ReauthRequired) return { ...result, error: msg };
    throw e;
  }
}

async function recordMessage(env, accountId, messageId, internalDate, status, error, attempts = 0) {
  await env.DB.prepare(`INSERT INTO synced_messages (account_id, gmail_message_id, internal_date, status, attempts, last_error, updated_at)
    VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(account_id, gmail_message_id) DO UPDATE SET status=excluded.status, attempts=excluded.attempts,
      last_error=excluded.last_error, internal_date=CASE WHEN excluded.internal_date>0 THEN excluded.internal_date ELSE synced_messages.internal_date END,
      updated_at=CURRENT_TIMESTAMP`)
    .bind(accountId, messageId, internalDate, status, attempts, error).run();
}

// opts.budget lets a caller share one subrequest budget across several steps of a run;
// opts.skip(row) returns true for accounts that need no polling this run.
export async function syncAll(env, fetchImpl = fetch, opts = {}) {
  const budget = opts.budget || new Budget(SUBREQUEST_BUDGET, fetchImpl);
  const rows = (await env.DB.prepare("SELECT * FROM connected_accounts WHERE status='active' ORDER BY COALESCE(last_sync_at,'') ASC").all()).results || [];
  const results = [];
  for (const row of rows) {
    if (opts.skip && opts.skip(row)) continue;
    if (budget.remaining < 4) break;
    try { results.push({ id: row.id, ...(await syncAccount(row, env, budget)) }); }
    catch (e) { console.error('Gmail sync error for account', row.id, String(e?.message || e)); results.push({ id: row.id, error: true }); }
  }
  // Housekeeping: expired OAuth states and old delivery records.
  await env.DB.prepare('DELETE FROM oauth_states WHERE expires_at < ?').bind(nowSec()).run();
  await env.DB.prepare("DELETE FROM synced_messages WHERE status IN ('sent','skipped','failed') AND updated_at < datetime('now','-30 days')").run();
  return results;
}
