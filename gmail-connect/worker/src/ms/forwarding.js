// Outlook inbox-rule management: one rule per account that forwards every incoming message to
// the fixed Hotmail destination. "Forward" (not "redirect"), with no delete or move action, so
// the original always stays in the Outlook inbox.
import { countedDb, MsBudget, MsBudgetExceeded } from './budget.js';
import {
  APPLY_BATCH_LIMIT, BATCH_OVERHEAD_RESERVE, CHECK_INTERVAL_MS, HOTMAIL_FORWARD_NAME, HOTMAIL_FORWARD_TO, LOCK_MS,
  MAX_AUTO_ATTEMPTS, OP_BUDGET, OPS_PER_ACCOUNT_RESERVE, RULE_NAME, RULE_PREFIX,
} from './config.js';
import { MsAppConfigError, MsReauthRequired, MsThrottled, msClient, msConfigured } from './graph.js';

const RULES = '/me/mailFolders/inbox/messageRules';
const ruleUrl = id => `${RULES}/${encodeURIComponent(id)}`;
const recipient = () => ({ emailAddress: { name: HOTMAIL_FORWARD_NAME, address: HOTMAIL_FORWARD_TO } });

// No conditions: the rule applies to every message that arrives in the inbox.
export function ruleBody(enabled) {
  return { displayName: RULE_NAME, sequence: 1, isEnabled: enabled, actions: { forwardTo: [recipient()], stopProcessingRules: false } };
}
const enableBody = () => ({ displayName: RULE_NAME, isEnabled: true, actions: { forwardTo: [recipient()], stopProcessingRules: false } });
const disableBody = () => ({ isEnabled: false });

// True only for a rule that forwards to exactly the fixed destination and keeps the original.
export function ruleIsSafe(rule) {
  const a = rule?.actions || {};
  const to = (a.forwardTo || []).map(r => String(r?.emailAddress?.address || '').toLowerCase());
  const keepsOriginal = !a.delete && !a.permanentDelete && !a.moveToFolder && !(a.redirectTo || []).length;
  return keepsOriginal && to.length === 1 && to[0] === HOTMAIL_FORWARD_TO && !(a.forwardAsAttachmentTo || []).length && a.stopProcessingRules !== true;
}

export const NEEDS_APPLY = "((forwarding_desired=1 AND forwarding_state<>'on') OR (forwarding_desired=0 AND forwarding_state<>'off'))";
const stamp = () => new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function evaluateRule(rule, want, ruleId) {
  if (!rule) return { state: 'error', ruleId, error: 'Outlook did not return the forwarding rule.' };
  if (rule.hasError) return { state: 'blocked', ruleId, error: 'Outlook reports a problem with the forwarding rule. Microsoft may be blocking automatic forwarding for this account.' };
  if (want) {
    if (rule.isEnabled !== true) return { state: 'blocked', ruleId, error: 'Outlook did not switch forwarding on. Microsoft may be blocking automatic forwarding for this account.' };
    if (!ruleIsSafe(rule)) return { state: 'error', ruleId, error: 'The Outlook forwarding rule does not match the expected settings.' };
    return { state: 'on', ruleId, error: null };
  }
  if (rule.isEnabled === true) return { state: 'error', ruleId, error: 'Outlook did not switch forwarding off.' };
  return { state: 'off', ruleId, error: null };
}

async function findManagedRules(client) {
  const r = await client.call('GET', RULES);
  return (r.data?.value || []).filter(x => String(x.displayName || '').startsWith(RULE_PREFIX));
}

// Brings Outlook in line with the account's desired setting. Returns the resulting state.
export async function applyOne(row, client) {
  const want = Number(row.forwarding_desired) === 1;
  const patch = async id => {
    const r = await client.call('PATCH', ruleUrl(id), want ? enableBody() : disableBody());
    if (r.status === 404) return null;
    if (r.data) return r.data;
    const g = await client.call('GET', ruleUrl(id));
    return g.status === 404 ? null : g.data;
  };
  let ruleId = row.rule_id || null, rule = null;
  if (ruleId) { rule = await patch(ruleId); if (!rule) ruleId = null; }
  if (!ruleId) {
    // Adopt a rule created earlier (e.g. before a reconnect) instead of adding a second one.
    const found = await findManagedRules(client);
    if (found.length) {
      ruleId = found[0].id;
      for (const extra of found.slice(1)) await client.call('DELETE', ruleUrl(extra.id)); // duplicates would forward twice
      rule = await patch(ruleId);
      if (!rule) ruleId = null;
    }
  }
  if (!ruleId) {
    if (!want) return { state: 'off', ruleId: null, error: null };
    const r = await client.call('POST', RULES, ruleBody(true));
    rule = r.data;
    ruleId = rule?.id || null;
  }
  return evaluateRule(rule, want, ruleId);
}

// Health check: keeps the sign-in alive (a refresh rotates the 90-day refresh token) and puts the
// rule back if it was deleted, switched off in Outlook, or changed.
export async function checkOne(row, client) {
  const want = Number(row.forwarding_desired) === 1;
  await client.token();
  if (!row.rule_id) return want ? applyOne(row, client) : { state: 'off', ruleId: null, error: null };
  const r = await client.call('GET', ruleUrl(row.rule_id));
  if (r.status === 404) {
    if (!want) return { state: 'off', ruleId: null, error: null };
    const o = await applyOne({ ...row, rule_id: null }, client);
    if (o.state === 'on') o.note = `The forwarding rule had been deleted in Outlook. It was created again (${stamp()}).`;
    return o;
  }
  const current = evaluateRule(r.data, want, row.rule_id);
  if (current.state === (want ? 'on' : 'off') || r.data?.hasError) return current;
  const fixed = await applyOne(row, client);
  if (fixed.state === (want ? 'on' : 'off'))
    fixed.note = want ? `Outlook had switched forwarding off. It was switched back on (${stamp()}).` : `Forwarding had been switched on in Outlook. It was switched off again (${stamp()}).`;
  return fixed;
}

export function classifyError(e) {
  if (e instanceof MsBudgetExceeded) return { kind: 'budget' };
  if (e instanceof MsReauthRequired) return { kind: 'reauth', error: e.message };
  if (e instanceof MsAppConfigError) return { kind: 'appconfig', error: e.message };
  if (e instanceof MsThrottled) return { kind: 'throttled', error: e.message };
  return { kind: 'error', error: String(e?.message || e).slice(0, 300) };
}

// One UPDATE per account, sent together in a single db.batch (D1 counts a batch as one query).
export function persistStmt(db, row, o, tok) {
  const sets = ['lock_until=NULL', 'updated_at=CURRENT_TIMESTAMP'];
  const vals = [];
  const set = (k, v) => { sets.push(`${k}=?`); vals.push(v); };
  if (tok) {
    set('encrypted_access_token', tok.access);
    if (tok.refresh) set('encrypted_refresh_token', tok.refresh);
    set('token_expiry', tok.expiry);
  }
  const now = Date.now();
  switch (o.kind) {
    case 'ok':
      set('forwarding_state', o.state); set('rule_id', o.ruleId); set('last_error', o.error); set('last_checked_at', now);
      if (o.note) set('last_note', o.note);
      sets.push(o.state === 'error' || o.state === 'blocked' ? 'apply_attempts=apply_attempts+1' : 'apply_attempts=0');
      break;
    case 'reauth': set('status', 'reauthorize'); set('last_error', o.error); set('last_checked_at', now); break;
    case 'appconfig': set('last_error', o.error); set('last_checked_at', now); sets.push('apply_attempts=apply_attempts+1'); break;
    case 'throttled': set('last_error', o.error); break;
    case 'budget': sets.push('last_applied_at=NULL'); break; // not attempted: eligible again in this run
    default: set('forwarding_state', 'error'); set('last_error', o.error); set('last_checked_at', now); sets.push('apply_attempts=apply_attempts+1');
  }
  return db.prepare(`UPDATE ms_accounts SET ${sets.join(',')} WHERE id=?`).bind(...vals, row.id);
}

const appErrorStmts = (db, outcomes) => {
  const out = [];
  const appErr = outcomes.find(o => o.kind === 'appconfig');
  if (appErr) out.push(db.prepare("INSERT OR REPLACE INTO ms_settings (key, value, updated_at) VALUES ('app_error', ?, CURRENT_TIMESTAMP)").bind(appErr.error));
  else if (outcomes.some(o => o.refreshed)) out.push(db.prepare("DELETE FROM ms_settings WHERE key='app_error'"));
  return out;
};

// Processes claimed accounts within the budget, then writes every result in one batch.
async function processRows(rows, env, budget, db, work, { resetApplied }) {
  const stmts = [], outcomes = [], release = [];
  let throttled = false;
  for (const row of rows) {
    if (throttled || budget.remaining < OPS_PER_ACCOUNT_RESERVE + BATCH_OVERHEAD_RESERVE) { release.push(row.id); continue; }
    const client = msClient(row, env, budget);
    let o;
    try { o = { kind: 'ok', ...(await work(row, client)) }; }
    catch (e) { o = classifyError(e); }
    if (o.kind === 'throttled') throttled = true;
    o.refreshed = Boolean(client.tokenUpdate);
    o.id = row.id; o.email = row.email; o.desired = Number(row.forwarding_desired);
    outcomes.push(o);
    stmts.push(persistStmt(db, row, o, client.tokenUpdate));
  }
  if (release.length)
    stmts.push(db.prepare(`UPDATE ms_accounts SET lock_until=NULL${resetApplied ? ', last_applied_at=NULL' : ''} WHERE id IN (${release.map(() => '?').join(',')})`).bind(...release));
  stmts.push(...appErrorStmts(db, outcomes));
  await db.batch(stmts);
  const succeeded = outcomes.filter(o => o.kind === 'ok' && o.state === (o.desired ? 'on' : 'off')).length;
  const failures = outcomes.filter(o => o.kind !== 'budget' && !(o.kind === 'ok' && o.state === (o.desired ? 'on' : 'off')))
    .map(o => ({ id: o.id, email: o.email, error: o.error || 'Could not be updated.' }));
  return { processed: outcomes.filter(o => o.kind !== 'budget').length, succeeded, failed: failures.length, failures: failures.slice(0, 25), throttled, deferred: release.length + outcomes.filter(o => o.kind === 'budget').length };
}

// Claims accounts whose Outlook rule does not match the desired setting and applies them.
// `since` marks one bulk run: an account attempted in this run is not picked again by it, so a
// failing account can never make the progress loop spin.
export async function runApply(env, budget, db, { since, auto = false, count = true, onlyId = null }) {
  const now = Date.now();
  const filters = ["status='active'", NEEDS_APPLY, '(lock_until IS NULL OR lock_until<?)', '(last_applied_at IS NULL OR last_applied_at<?)'];
  const params = [now, since];
  if (auto) { filters.push("forwarding_state<>'blocked'", 'apply_attempts<?'); params.push(MAX_AUTO_ATTEMPTS); }
  if (onlyId) { filters.push('id=?'); params.push(onlyId); }
  const claimed = (await db.prepare(`UPDATE ms_accounts SET lock_until=?, last_applied_at=? WHERE id IN (
      SELECT id FROM ms_accounts WHERE ${filters.join(' AND ')} ORDER BY email LIMIT ?) RETURNING *`)
    .bind(now + LOCK_MS, now, ...params, APPLY_BATCH_LIMIT).all()).results || [];
  const result = claimed.length ? await processRows(claimed, env, budget, db, applyOne, { resetApplied: true })
    : { processed: 0, succeeded: 0, failed: 0, failures: [], throttled: false, deferred: 0 };
  if (count) {
    const r = await db.prepare(`SELECT COUNT(*) AS n FROM ms_accounts WHERE status='active' AND ${NEEDS_APPLY} AND (last_applied_at IS NULL OR last_applied_at<?)`).bind(since).first();
    result.remaining = Number(r?.n || 0);
  }
  return result;
}

export async function runChecks(env, budget, db, { onlyId = null, limit } = {}) {
  const now = Date.now();
  const max = limit ?? Math.max(0, Math.min(APPLY_BATCH_LIMIT, Math.floor((budget.remaining - 2 - BATCH_OVERHEAD_RESERVE) / 3)));
  if (!max) return { processed: 0, succeeded: 0, failed: 0, failures: [], throttled: false, deferred: 0 };
  const where = onlyId ? "id=? AND status='active' AND (lock_until IS NULL OR lock_until<?)"
    : "status='active' AND (lock_until IS NULL OR lock_until<?) AND (last_checked_at IS NULL OR last_checked_at<?)";
  const params = onlyId ? [onlyId, now] : [now, now - CHECK_INTERVAL_MS];
  const claimed = (await db.prepare(`UPDATE ms_accounts SET lock_until=? WHERE id IN (
      SELECT id FROM ms_accounts WHERE ${where} ORDER BY COALESCE(last_checked_at,0) LIMIT ?) RETURNING *`)
    .bind(now + LOCK_MS, ...params, max).all()).results || [];
  if (!claimed.length) return { processed: 0, succeeded: 0, failed: 0, failures: [], throttled: false, deferred: 0 };
  return processRows(claimed, env, budget, db, checkOne, { resetApplied: false });
}

// Hourly Hotmail cron: finish pending changes, then verify the accounts checked longest ago.
export async function msCronTick(env, fetchImpl = fetch) {
  if (!msConfigured(env)) return { skipped: 'Hotmail forwarding is not configured' };
  const budget = new MsBudget(OP_BUDGET, fetchImpl);
  const db = countedDb(env.DB, budget);
  const out = {};
  try {
    out.apply = await runApply(env, budget, db, { since: Date.now() + 1, auto: true, count: false });
    if (!out.apply.throttled && budget.remaining >= OPS_PER_ACCOUNT_RESERVE + BATCH_OVERHEAD_RESERVE + 3) out.check = await runChecks(env, budget, db);
    if (budget.remaining > 0) await db.prepare('DELETE FROM ms_oauth_states WHERE expires_at < ?').bind(Math.floor(Date.now() / 1000)).run();
  } catch (e) {
    if (!(e instanceof MsBudgetExceeded)) throw e;
  }
  out.ops = budget.used;
  return out;
}
