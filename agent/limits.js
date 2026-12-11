'use strict';

// Self-contained account-usage limits for the thin agent — NO lib/ deps (the
// agent ships only itself, agent.js + capabilities.js + this). The Claude
// subscription token never leaves the customer's box: we read it here, hit
// Anthropic's usage endpoint locally, and hand the master back only the
// (non-sensitive) percentages. Codex limits come from the app-server's own
// `account/rateLimits/read` RPC, run locally — no token leaves the box either.
// Grok limits come from cli-chat-proxy.grok.com/v1/billing with the
// OIDC token in ~/.grok/auth.json (same cred the CLI uses).
//
// This is now the ONLY normalizer: the hub's lib/limits.js that these functions
// were forked from is gone with the self-hosted local server, so the "keep the
// two copies in lockstep" problem is over. What survives it is the SHAPE — the
// { plan, account, limits: [{ key, label, percent, resetsAt, severity }] } the
// SPA widget (public/js/limits.js) renders and public/js/limits-live.js folds
// pushed engine events onto. `key` is the join between those two, so it is a
// vocabulary of ours and not whatever enum upstream happened to send
// (windowForClaude below).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const GROK_HOME = process.env.GROK_HOME || path.join(os.homedir(), '.grok');
const GROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';

// Usage windows move slowly, and a turn's own `rate_limit_event` is folded onto
// the widget live (public/js/limits-live.js), so the poll is only the backstop.
// It was 30s, under the SPA's 60s poll, which meant every visible tab on every
// device reached Anthropic on its own clock; /api/oauth/usage answers that with
// 429 within minutes, and then the widget went blank.
const CACHE_MS = 2 * 60 * 1000;
let cache = null; // { data, at } — Claude
let codexCache = null; // { data, at }
let grokCache = null; // { data, at }
let agyCache = null; // { data, at }
let agyFailAt = 0; // avoids re-spawning a signed-out or older agy on every read
let agyGen = 0; // bumped on invalidation so an in-flight read is not cached
// Keyed by BEARER, not global. It used to be one slot, which was fine while the
// only caller was the active login. Reading a saved account's usage without
// switching (accountUsage below) asks for several profiles in a row, and an
// unkeyed slot hands the second account the first account's email, plan and
// multiplier: the exact mislabelling invalidateClaudeCache exists to prevent,
// arriving through a different door.
const profileCache = new Map(); // bearer -> { profile: { account, plan, planMult }, at }
const PROFILE_TTL = 60 * 60 * 1000;

// Anthropic's oauth endpoints rate-limit hard, and a refused read used to be a
// plain miss: nothing cached, so the very next poll asked again and kept the
// bearer in the penalty box indefinitely. A 429 (or a 5xx) now parks that bearer
// until Retry-After, or on a doubling backoff when upstream names no time, and
// every read in the meantime serves the last good reading without a request.
// Keyed by bearer like profileCache, so one saved account's 429 never silences
// another's, and deliberately NOT cleared by invalidateClaudeCache: a login
// switch changes the bearer, and a re-login of the same one is still limited.
const BACKOFF_MIN_MS = 60 * 1000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;
const backoff = new Map(); // bearer -> { until, step }

function retryAfterMs(r) {
  const h = r.headers && r.headers.get && r.headers.get('retry-after');
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

function parked(bearer) {
  const b = backoff.get(bearer);
  return !!(b && Date.now() < b.until);
}

// Returns true when the response parked the bearer, so the caller treats it as
// a miss. Any other answer, good or bad, clears the backoff: a 401 is a fact
// about the token and hammering is not what it invites.
function noteStatus(bearer, r) {
  if (r.status === 429 || r.status >= 500) {
    const prev = backoff.get(bearer);
    const step = prev ? prev.step + 1 : 0;
    const guess = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** step);
    const wait = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, retryAfterMs(r) ?? guess));
    backoff.set(bearer, { until: Date.now() + wait, step });
    return true;
  }
  backoff.delete(bearer);
  return false;
}

// Concurrent callers of one read share its promise: the SPA's boot fires the
// limits frame and the accounts panel together, and two tabs landing in the same
// second used to be two requests.
const inflight = new Map(); // key -> Promise
function once(key, fn) {
  const hit = inflight.get(key);
  if (hit) return hit;
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function parseNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseTimestamp(value) {
  if (value == null) return null;
  const n = Number(value);
  if (Number.isFinite(n)) return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}

function getWindowNumber(win) {
  return parseNum(win.window_minutes) ?? parseNum(win.windowMinutes) ?? parseNum(win.windowDurationMins) ?? parseNum(win.windowDurationMinutes) ?? null;
}

// The field that answers decides the inversion, and every source is 0-100 —
// there is no "small number must be a fraction" guess, because 1 is a legal
// value on that scale and treating it as one rendered 1% used as 100% used.
const PERCENT_FIELDS = [
  ['used_percent', false],
  ['usedPercent', false],
  ['used_percentage', false],
  ['usedPercentage', false],
  ['percent', false],
  ['remaining_percent', true],
  ['remainingPercent', true],
];

function normalizePercent(win) {
  for (const [field, countsDown] of PERCENT_FIELDS) {
    const n = parseNum(win[field]);
    if (n == null) continue;
    return Math.max(0, Math.min(100, countsDown ? 100 - n : n));
  }
  return null;
}

// Bearer token for the subscription usage API + the plan tier, straight from the
// same file models.js reads. Env token wins (parity with lib/models.credential).
function claudeCred() {
  if (process.env.ANTHROPIC_AUTH_TOKEN) return { value: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`, sub: null, tier: null };
  try {
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const o = JSON.parse(fs.readFileSync(path.join(claudeDir, '.credentials.json'), 'utf8')).claudeAiOauth;
    if (o && o.accessToken && (!o.expiresAt || o.expiresAt > Date.now())) {
      return { value: `Bearer ${o.accessToken}`, sub: o.subscriptionType || null, tier: o.rateLimitTier || null };
    }
  } catch {}
  return null;
}

// "default_claude_max_5x" → 5 (the ×N rate multiplier); null when absent.
function multFromTier(tier) {
  const m = /_(\d+)x$/.exec(tier || '');
  return m ? Number(m[1]) : null;
}

// A scoped weekly is keyed by model FAMILY, never by the display name verbatim.
// The name carries a version ("Claude Opus 4.6") that turns over while the window
// underneath it does not, and the CLI's own name for the same window in a pushed
// `rate_limit_event` is the bare family (`seven_day_opus`). The family is the one
// spelling both sides can reach.
const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

function modelFamily(display) {
  const s = String(display || '').toLowerCase();
  return MODEL_FAMILIES.find((f) => s.includes(f)) || null;
}

// Key AND label off the SAME branches, from one function, because deriving them
// separately is what shipped a duplicate row. The key used to be `l.kind` taken
// raw — so the all-model weekly keyed 'weekly_all' while every other producer of
// this shape (demo.js, the browser specs, LIVE_WINDOW in
// public/js/limits-live.js) says 'weekly'. foldRateLimit matches a pushed event
// to a polled row BY KEY, missed, and appended a second "Weekly" row instead of
// merging into the first. Measured 2026-08-18 on a live Max 20x account.
//
// So the key is a stable vocabulary of our own, never the upstream enum: 'session',
// 'weekly', 'weekly_<family>'. `weekly_scoped` survives only as the fallback for a
// scoped window that names no model, and it must stay distinct from 'weekly' —
// collapsing the two would merge two genuinely different limits into one row.
function windowForClaude(l) {
  if (l.kind === 'session' || l.group === 'session') return { key: 'session', label: '5-hour' };
  if (l.kind === 'weekly_scoped') {
    const model = l.scope && l.scope.model && l.scope.model.display_name;
    const family = model ? modelFamily(model) : null;
    return { key: family ? `weekly_${family}` : 'weekly_scoped', label: model ? `Weekly · ${model}` : 'Weekly' };
  }
  if (l.group === 'weekly' || l.kind === 'weekly_all') return { key: 'weekly', label: 'Weekly' };
  const kind = l.kind || l.group || 'limit';
  return { key: kind, label: l.kind || 'limit' };
}

// Modern limits[] (kind/percent/resets_at) is richest; fall back to flat
// five_hour/seven_day. Every field nullable → graceful "unknown".
function normalizeClaude(body) {
  if (!body || typeof body !== 'object') return null;
  const out = [];
  if (Array.isArray(body.limits) && body.limits.length) {
    for (const l of body.limits) {
      if (l.percent == null) continue;
      const w = windowForClaude(l);
      out.push({ key: w.key, label: w.label, percent: l.percent, resetsAt: l.resets_at || null, severity: l.severity || 'normal' });
    }
  } else {
    if (body.five_hour) out.push({ key: 'session', label: '5-hour', percent: body.five_hour.utilization ?? null, resetsAt: body.five_hour.resets_at || null, severity: 'normal' });
    if (body.seven_day) out.push({ key: 'weekly', label: 'Weekly', percent: body.seven_day.utilization ?? null, resetsAt: body.seven_day.resets_at || null, severity: 'normal' });
  }
  if (!out.length) return null;
  const data = { limits: out };
  const resets = normalizeClaudeResets(body.cedar_ember);
  if (resets) data.resetCredits = resets;
  return data;
}

// The `cedar_ember` block: { eligible, grants: [{ id, label, resets_left,
// starts_at, ends_at, paused, usable_now, ... }], next_grant_id }. Same shape out
// as Codex's normalizeResetCredits so the SPA draws one pill for both, plus
// `usable`: Anthropic says per grant whether it can be spent right now (some only
// work once a limit is hit), so that verdict is carried instead of guessed from
// the percentages. A spent, paused or expired grant is not offered.
function normalizeClaudeResets(ce) {
  if (!ce || typeof ce !== 'object' || ce.eligible !== true) return null;
  const now = Date.now();
  const live = (Array.isArray(ce.grants) ? ce.grants : []).filter((g) => {
    if (!g || typeof g !== 'object' || g.paused === true) return false;
    if (!(parseNum(g.resets_left) > 0)) return false;
    const starts = parseTimestamp(g.starts_at);
    const ends = parseTimestamp(g.ends_at);
    return !(starts && starts > now) && !(ends && ends < now);
  });
  if (!live.length) return null;
  const next = live.find((g) => g.id === ce.next_grant_id) || live[0];
  const expiresAt = parseTimestamp(next.ends_at);
  return {
    count: live.reduce((n, g) => n + parseNum(g.resets_left), 0),
    id: next.id ? String(next.id) : null,
    title: next.label ? String(next.label) : 'Usage limit reset',
    description: null,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    usable: live.some((g) => g.usable_now === true),
    spendWith: '/limit-reset',
  };
}

// subscriptionType is 'max'/'pro'/… ; the SPA's prettyPlan keys on 'claude_max'
// etc., so prefix unless it already looks namespaced.
function planLabel(sub) {
  if (!sub) return 'claude';
  return sub.startsWith('claude_') ? sub : `claude_${sub}`;
}

// Account identity ({ id: uuid, email, name }) AND the plan, from the oauth
// /profile endpoint — one call for both. Not secret: no token, just who the
// account is. Long-cached, best-effort.
//
// The plan used to come from ~/.claude/.credentials.json instead, which the CLI
// writes at login and never rewrites — so the same machine reported one plan
// through the hub and a different one through the cloud master, and the cloud
// answer went stale the moment the user changed plan. The multi-machine usage
// panel shows this, so the mismatch was on screen. The credentials file stays
// as the fallback for when the profile call fails.
async function getClaudeProfile(cred) {
  const memo = profileCache.get(cred.value);
  if (memo && Date.now() - memo.at < PROFILE_TTL) return memo.profile;
  if (parked(cred.value)) return memo ? memo.profile : null;
  return once(`profile:${cred.value}`, () => fetchClaudeProfile(cred, memo));
}

async function fetchClaudeProfile(cred, memo) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch('https://api.anthropic.com/api/oauth/profile', {
      headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20', authorization: cred.value },
      signal: ctrl.signal,
    });
    if (noteStatus(cred.value, r) || !r.ok) return memo ? memo.profile : null;
    const body = await r.json();
    const acct = body.account || {};
    const org = body.organization || {};
    const account = acct.uuid ? { id: acct.uuid, email: acct.email || null, name: acct.display_name || acct.full_name || null } : null;
    const plan = org.organization_type || (acct.has_claude_max ? 'claude_max' : acct.has_claude_pro ? 'claude_pro' : null);
    const profile = { account, plan: plan || null, planMult: multFromTier(org.rate_limit_tier) };
    profileCache.set(cred.value, { profile, at: Date.now() });
    return profile;
  } catch {
    return memo ? memo.profile : null;
  } finally {
    clearTimeout(timer);
  }
}

// Usage windows for ONE bearer, whoever it belongs to. No cache of its own: the
// active login's reading is cached by getClaudeLimits and a saved account's by
// accountUsage, and each of those knows its own key. A cache in here would have
// to guess one.
async function claudeUsageForToken(cred) {
  if (!cred || typeof fetch !== 'function') return null; // no token / Node <18
  if (parked(cred.value)) return null;
  return once(`usage:${cred.value}`, () => fetchClaudeUsage(cred));
}

// `cedar_ember=1` asks the same endpoint to add the account's limit-reset grants
// (what the CLI's own /limit-reset spends). Anthropic only answers that block for
// the Claude Code surface, which it reads off the User-Agent: without it the block
// comes back `ineligible_reason: "surface"` with no grants. Pinned to a version
// that was checked against the live endpoint, since this file has no way to ask
// the installed CLI without spawning it.
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1';
const CLAUDE_CLI_UA = 'claude-cli/2.1.284 (external, cli)';

async function fetchClaudeUsage(cred) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(CLAUDE_USAGE_URL, {
      headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20', authorization: cred.value, 'user-agent': CLAUDE_CLI_UA },
      signal: ctrl.signal,
    });
    if (noteStatus(cred.value, r) || !r.ok) return null;
    const data = normalizeClaude(await r.json());
    if (!data) return null;
    // Live profile first, login-time credentials file only as the fallback.
    // See getClaudeProfile.
    const profile = await getClaudeProfile(cred);
    data.plan = (profile && profile.plan) || planLabel(cred.sub);
    data.planMult = (profile && profile.planMult != null) ? profile.planMult : multFromTier(cred.tier);
    data.account = profile ? profile.account : null;
    return data;
  } catch {
    return null; // network/abort: the caller decides what a miss means
  } finally {
    clearTimeout(timer);
  }
}

// The last good reading, served whenever a fresh one cannot be had: no token
// (the CLI refreshes it only when it runs, so an idle box's login lapses), a 429
// backoff, a network failure. It used to be served as it was, for as long as the
// read kept failing, so a window that had since reset kept its old percentage:
// a box idle past its weekly reset reported 97% for hours while the account was
// at 2%. A window whose reset has passed now reads 0% with no reset time, and
// `checkedAt` says when the reading was taken, so the master can prefer a fresher
// machine on the same account (lib/limits.js).
function lastGoodClaude(now = Date.now()) {
  if (!cache) return null;
  const data = cache.data;
  const passed = (l) => {
    const t = l && l.resetsAt ? Date.parse(l.resetsAt) : NaN;
    return t <= now;
  };
  if (!Array.isArray(data.limits) || !data.limits.some(passed)) return data;
  return { ...data, limits: data.limits.map((l) => (passed(l) ? { ...l, percent: 0, resetsAt: null } : l)) };
}

async function getClaudeLimits() {
  if (cache && Date.now() - cache.at < CACHE_MS) return lastGoodClaude();
  const cred = claudeCred();
  if (!cred) return lastGoodClaude();
  const data = await claudeUsageForToken(cred);
  if (data) {
    data.checkedAt = Date.now();
    cache = { data, at: data.checkedAt };
    return data;
  }
  return lastGoodClaude();
}

// ---- Per-account usage, for the account meters in Settings ----
//
// Same windows the sidebar shows, but for every saved account on this box and the
// signed-in login, saved or not, rather than only the one signed in. The bearer
// comes from accounts.js's accessTokenFor, which mints it from that account's own
// snapshot (the live file for the signed-in login); nothing here saves an account
// or switches the live login, and nothing here can.
//
// Cached per account because the panel that asks is a toggle someone can flap, and
// each miss costs an outbound call and possibly a token rotation. Dropped wholesale
// on a switch, along with the active-login cache, for the usual reason: percentages
// read under one account must never be served under another's name.
const ACCOUNT_CACHE_MS = 5 * 60 * 1000;
const accountCache = new Map(); // orgId -> { at, value }

// One account's windows, or the honest reason there are none. `state` is
// accessTokenFor's three-state carried through, so 'dead' means Anthropic
// rejected the login and 'unknown' means we could not ask.
async function accountUsage(accountsLib, orgId) {
  const memo = accountCache.get(orgId);
  if (memo && Date.now() - memo.at < ACCOUNT_CACHE_MS) return memo.value;

  const tok = await accountsLib.accessTokenFor(orgId);
  // The signed-in account's bearer is the one the sidebar polls, so it is the one
  // most likely to be parked on a 429, and it has no token at all while the CLI
  // is idle. The sidebar's last good reading answers for this row then, as long as
  // it demonstrably belongs to this account: a sign-in made outside Termdeck does
  // not clear that cache.
  const sidebarReading = () => {
    const email = tok.active && cache && cache.data.account && cache.data.account.email;
    return email && email === tok.email ? readingFrom(lastGoodClaude(), cache.at) : null;
  };
  if (tok.state !== 'ok') {
    const kept = tok.state === 'unknown' ? sidebarReading() : null;
    if (kept) return kept;
    const value = { state: tok.state, detail: tok.detail || null, limits: [], checkedAt: Date.now() };
    // A 'dead' verdict is a fact about the snapshot and worth holding; an
    // 'unknown' is a fact about the network and must not stick.
    if (tok.state === 'dead') accountCache.set(orgId, { at: Date.now(), value });
    return value;
  }

  const data = await claudeUsageForToken({ value: tok.token, sub: null, tier: null });
  // Rate-limited: the last good reading beats a blank row, however old.
  if (!data && memo && memo.value.state === 'ok') return memo.value;
  if (!data) return sidebarReading() || { state: 'unknown', detail: 'Anthropic did not answer with usage for this account.', limits: [], checkedAt: Date.now() };
  const value = readingFrom(data, Date.now());
  accountCache.set(orgId, { at: Date.now(), value });
  return value;
}

// `account` is who Anthropic says the bearer belongs to, which is not always
// who the snapshot's stored email says it is. Carried so a mislabelled snapshot
// is at least visible in the payload rather than only in the numbers.
function readingFrom(data, checkedAt) {
  return { state: 'ok', detail: null, plan: data.plan || null, planMult: data.planMult ?? null, account: data.account || null, limits: data.limits, checkedAt };
}

// Every Claude account the panel lists on this box, in parallel. One frame answers
// for the whole machine because the panel opens once and wants every row at once;
// serially this would be N round trips to Anthropic stacked end to end. The active
// login is not always a saved one, and the panel renders it as a row either way
// (see the unsaved-active row in settings/fleet/accounts.js).
async function accountsUsage(accountsLib) {
  const orgIds = new Set(accountsLib.savedAccounts().map((a) => a.orgId));
  orgIds.add(accountsLib.activeOrgId());
  orgIds.delete(null);
  orgIds.delete(undefined);
  const entries = await Promise.all([...orgIds].map(async (orgId) => {
    try {
      return [orgId, await accountUsage(accountsLib, orgId)];
    } catch (e) {
      return [orgId, { state: 'unknown', detail: e.message, limits: [], checkedAt: Date.now() }];
    }
  }));
  return { usage: Object.fromEntries(entries) };
}

// ---- Codex ----

// Accepts both spellings: the live RPC is camelCase (usedPercent,
// windowDurationMins, resetsAt), the older rollout block was snake_case.
// One free "wipe the current window" grant — a LEVER, not a budget. Distinct
// from `credits` (a spend balance) even though both arrive under that word.
// A spent grant stays in the list with a non-'available' status and an expired
// one is dead weight, so both are filtered here rather than in the view.
function normalizeResetCredits(rc) {
  if (!rc || typeof rc !== 'object') return null;
  const list = Array.isArray(rc.credits) ? rc.credits : [];
  const usable = list.filter((c) => {
    if (!c || typeof c !== 'object') return false;
    if (c.status != null && c.status !== 'available') return false;
    const exp = parseTimestamp(c.expires_at ?? c.expiresAt);
    return !(exp && exp < Date.now());
  });
  if (!usable.length) return null;
  const count = parseNum(rc.availableCount ?? rc.available_count) ?? usable.length;
  if (!count) return null;
  const next = usable[0];
  const expiresAt = parseTimestamp(next.expires_at ?? next.expiresAt);
  return {
    count,
    id: next.id ? String(next.id) : null,
    title: next.title ? String(next.title) : 'Rate limit reset',
    description: next.description ? String(next.description) : null,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
  };
}

// The spend balance riding in the window block. An account that never bought
// credits reports "0"/false; reporting nothing there means the view has no
// zero-state to special-case.
function normalizeSpendCredits(c) {
  if (!c || typeof c !== 'object') return null;
  const unlimited = c.unlimited === true;
  const hasCredits = c.hasCredits === true || c.has_credits === true;
  const raw = c.balance ?? c.balance_amount ?? null;
  const balance = raw == null ? null : String(raw);
  const numeric = balance == null ? null : parseNum(balance);
  if (!unlimited && !hasCredits && (numeric == null || numeric === 0)) return null;
  return { unlimited, hasCredits, balance };
}

// Accepts either LAYER: the full `account/rateLimits/read` envelope
// ({ rateLimits, rateLimitsByLimitId, rateLimitResetCredits }) or a bare window
// block. Reset credits only exist on the envelope — reading `.rateLimits` and
// discarding the rest is what hid the grant entirely.
function normalizeCodex(payload) {
  if (!payload) return null;
  const rl = payload.rateLimits || payload.rate_limits || payload;
  if (!rl || typeof rl !== 'object') return null;
  const out = [];
  const win = (w, fallback) => {
    if (!w) return null;
    const percent = normalizePercent(w);
    if (percent == null) return null;
    const minutes = getWindowNumber(w);
    const reset = parseTimestamp(w.resets_at ?? w.resetsAt ?? w.reset_at ?? w.resetAt ?? w.expires_at ?? w.expiresAt);
    // a window whose reset already passed no longer applies — drop it rather
    // than show a stale reading as current.
    if (reset && reset < Date.now()) return null;
    const label = labelForWindow(minutes, fallback);
    // Key follows the WINDOW, never the primary/secondary slot it arrived in:
    // codex now ships the weekly window as `primary` with `secondary: null`.
    return { key: label, label, percent, resetsAt: reset ? new Date(reset).toISOString() : null, severity: 'normal' };
  };
  const p = win(rl.primary, '5-hour');
  const s = win(rl.secondary, 'Weekly');
  if (p) out.push(p);
  if (s && !(p && s.key === p.key)) out.push(s);
  if (!out.length) return null;
  const data = { plan: rl.plan_type || rl.planType || 'codex', limits: out };
  // Beside `limits`, never inside it: a grant is a lever you pull once, not a
  // usage window, and the SPA draws `limits` as meter rows. Putting it there
  // would render it as a fourth bar with a percentage it does not have.
  const resets = normalizeResetCredits(payload.rateLimitResetCredits || payload.rate_limit_reset_credits);
  if (resets) data.resetCredits = resets;
  const spend = normalizeSpendCredits(rl.credits);
  if (spend) data.spendCredits = spend;
  return data;
}

function labelForWindow(minutes, fallback) {
  if (minutes === 300) return '5-hour';
  if (minutes === 10080) return 'Weekly';
  if (minutes) return `${Math.round(minutes / 60)}-hour`;
  return fallback;
}

// Codex account identity from ~/.codex/auth.json — the ChatGPT account_id plus
// the email claim inside the id_token JWT payload (never the token bytes).
// Best-effort: null when signed out / API-key mode / unreadable.
function codexAccount() {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(CODEX_HOME, 'auth.json'), 'utf8'));
    const tokens = (o && o.tokens) || {};
    const id = tokens.account_id || null;
    let email = null;
    if (tokens.id_token && typeof tokens.id_token === 'string') {
      try {
        const claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString('utf8'));
        email = claims.email || null;
      } catch {}
    }
    if (!id && !email) return null;
    return { id: id || `codex:${email}`, email };
  } catch {
    return null;
  }
}

// Live account usage from the `account/rateLimits/read` app-server RPC — the
// same call the codex TUI makes. Replaces a scan of rollout files, which was
// wrong twice over: rollouts carry NO account identity, so a reading written
// under one account was labelled with whichever account is active now, and the
// freshest reading on disk can be days stale (measured: disk 88%, live 33%).
//
// Short-lived child on purpose. The master goes through the machine's long-lived
// app-server, but the agent has none of its own — on the cloud path that child
// belongs to the master. Spawned, asked, killed, then cached for CACHE_MS so a
// 60s poll costs one process a minute.
//
// Params must be ABSENT, not {}: the method takes unit and a map is rejected
// with "invalid type: map, expected unit" (measured, codex-cli 0.145.0).
// Injected by capabilities.js so there is one answer to "which codex". A path,
// or a function returning one: the function form is how a Codex installed after
// the agent started is seen here without a restart.
let codexExeSource = null;
function setCodexExe(exe) {
  codexExeSource = exe || null;
}
function currentCodexExe() {
  return (typeof codexExeSource === 'function' ? codexExeSource() : codexExeSource) || null;
}

const RPC_TIMEOUT_MS = 20_000;

// Our child must never be the one that refreshes ~/.codex/auth.json. On the
// cloud path the MASTER already owns a long-lived app-server on this box (it
// spawned it through the 'spawn' capability), and two app-servers refreshing at
// once would replay a spent refresh token — OpenAI's reuse detection then burns
// the whole family, measured (lib/codex-accounts.js note 3). Measured too: a
// rateLimits read leaves auth.json byte-identical while the access token is
// valid, and codex issues those ~10 days out. So we only ask while the token is
// comfortably live, and let the reading go stale rather than race a refresh.
const REFRESH_MARGIN_MS = 30 * 60 * 1000;

function accessTokenLiveFor() {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(CODEX_HOME, 'auth.json'), 'utf8'));
    const tok = (o && o.tokens && o.tokens.access_token) || null;
    if (!tok) return null;
    const claims = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(claims.exp) ? claims.exp * 1000 - Date.now() : null;
  } catch {
    return null; // opaque token / unreadable — unknowable, so don't block on it
  }
}

// One app-server, one RPC, then killed. `params === undefined` sends the method
// with NO params member, which some methods require (account/rateLimits/read
// takes unit and rejects a map).
//
// Resolves { ok: true, result } or { ok: false, error }. Read callers only care
// about the result and treat every failure as "no reading"; the consume path
// must be able to tell "it said no" from "we never reached it", because one of
// those is safe to retry and the other spends a one-time grant.
function codexRpc(method, params) {
  const codexExe = currentCodexExe();
  if (!codexExe) return Promise.resolve({ ok: false, error: 'codex executable not found' });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(codexExe, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolve(v);
    };
    const fail = (error) => finish({ ok: false, error });
    const timer = setTimeout(() => fail('codex app-server timed out'), RPC_TIMEOUT_MS);
    timer.unref();
    child.on('error', (e) => fail(e.message));
    child.on('exit', () => fail('codex app-server exited'));
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch (e) { fail(e.message); } };
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          const req = { jsonrpc: '2.0', id: 2, method };
          if (params !== undefined) req.params = params;
          send(req);
        } else if (msg.id === 2) {
          if (msg.error) return finish({ ok: false, error: msg.error.message || 'codex rejected the request' });
          finish({ ok: true, result: msg.result || null });
        }
      }
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'termdeck-agent', version: '1' }, capabilities: {} } });
  });
}

// ---- Codex, native: the agent's ONE shared app-server ----
//
// Everything above this line is the legacy path: a second app-server spawned per
// read, the auth.json guesswork about whose reading it is, and the refresh-margin
// stand-down that exists only because that second process could race the first
// one's token refresh. On a machine whose agent runs the native harness
// (agent/codex-harness.js), capabilities.js hands this module the shared
// client's request instead, and all three problems go: the process asking is the
// one that owns the login, it answers `account/read` for the same tokens it
// answers the windows for, and there is no second refresher to stand down for.
//
//   codexRpc(method, params, { timeoutMs }) -> Promise<result>, throws on error
//   onCodexNotification(fn(method, params)) -> unsubscribe
//
// The notification half is optional. With it, `account/rateLimits/updated` is
// folded onto the cached reading between polls and `account/updated` (a login, a
// switch, a workspace change) drops the cache, so a reading is never served
// under the next account's name.
let nativeRpc = null;
let nativeUnsub = null;
let codexRaw = null; // the last full account/rateLimits/read envelope, for merging
let codexGen = 0; // bumped by every invalidation; a read that started before one is not cached

function setCodexNative({ codexRpc: rpc = null, onCodexNotification = null } = {}) {
  if (nativeUnsub) { try { nativeUnsub(); } catch {} }
  nativeUnsub = null;
  nativeRpc = typeof rpc === 'function' ? rpc : null;
  invalidateCodexCache();
  if (nativeRpc && typeof onCodexNotification === 'function') {
    const un = onCodexNotification((method, params) => onCodexNotificationFor(method, params));
    nativeUnsub = typeof un === 'function' ? un : null;
  }
}

// One rolling snapshot over another. The update is SPARSE: a null in it means
// "not in this update", not "cleared" (AccountRateLimitsUpdatedNotification
// upstream), so only the values it carries replace the old ones.
function mergeSnapshot(prev, next) {
  const out = { ...(prev && typeof prev === 'object' ? prev : {}) };
  for (const [k, v] of Object.entries(next && typeof next === 'object' ? next : {})) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

// The update onto the whole envelope. `rateLimits` is the backward-compatible
// single bucket, so an update for a DIFFERENT metered limit lands only in
// `rateLimitsByLimitId` and never relabels the bucket the widget draws.
function mergeRateLimitsUpdate(envelope, snap) {
  const env = envelope && typeof envelope === 'object' ? envelope : {};
  const out = { ...env };
  const id = (snap && snap.limitId) || null;
  const base = env.rateLimits || null;
  if (!id || !base || !base.limitId || id === base.limitId) out.rateLimits = mergeSnapshot(base, snap);
  if (id) {
    const by = env.rateLimitsByLimitId && typeof env.rateLimitsByLimitId === 'object' ? env.rateLimitsByLimitId : {};
    out.rateLimitsByLimitId = { ...by, [id]: mergeSnapshot(by[id], snap) };
  }
  return out;
}

function onCodexNotificationFor(method, params) {
  if (method === 'account/updated') { invalidateCodexCache(); return; }
  if (method !== 'account/rateLimits/updated' || !params || !params.rateLimits) return;
  // Nothing to merge onto yet: the next poll reads the whole envelope, which an
  // update alone cannot stand in for (it carries no reset credits).
  if (!codexRaw || !codexCache) return;
  codexRaw = mergeRateLimitsUpdate(codexRaw, params.rateLimits);
  const data = normalizeCodex(codexRaw);
  if (!data) return;
  data.account = codexCache.data.account;
  // `at` is the last FULL read's. A merge keeps the numbers current; it does not
  // make the reset credits beside them any fresher.
  codexCache = { data, at: codexCache.at };
}

// Same { ok, result } | { ok, error } contract as the legacy codexRpc below, so
// the consume path can tell "it said no" from "we never reached it" either way.
async function nativeCall(method, params) {
  try {
    return { ok: true, result: (await nativeRpc(method, params, { timeoutMs: RPC_TIMEOUT_MS })) || null };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'codex rejected the request' };
  }
}

// Who the shared server says is signed in, in the { id, email } shape the legacy
// codexAccount() reads out of auth.json. Only a ChatGPT login has usage windows;
// an API key or a Bedrock login is "no reading", exactly as it was before.
function accountFromRead(read, rateLimits) {
  const a = read && read.account;
  if (!a || a.type !== 'chatgpt') return null;
  const id = (read.workspaceRouting && read.workspaceRouting.chatgptAccountId) || (rateLimits && rateLimits.accountId) || null;
  const email = a.email || null;
  if (!id && !email) return null;
  return { id: id || `codex:${email}`, email };
}

async function getCodexLimitsNative() {
  if (codexCache && Date.now() - codexCache.at < CACHE_MS) return codexCache.data;
  return once('codex-native', async () => {
    const gen = codexGen;
    // Params ABSENT for the rate-limit read, as the legacy note above says: it
    // takes unit and rejects a map. account/read takes an (empty) object.
    const [acct, rl] = await Promise.all([nativeCall('account/read', {}), nativeCall('account/rateLimits/read', undefined)]);
    if (acct.ok && !accountFromRead(acct.result, rl.ok ? rl.result : null)) return null; // signed out, or no ChatGPT login
    if (!rl.ok) return codexCache ? codexCache.data : null;
    const data = normalizeCodex(rl.result);
    if (!data) return codexCache ? codexCache.data : null;
    // account/read failing is not "nobody": the windows are still this server's
    // login's, and rateLimits carries the account id on its own.
    data.account = acct.ok ? accountFromRead(acct.result, rl.result) : (rl.result && rl.result.accountId ? { id: rl.result.accountId, email: null } : null);
    if (gen !== codexGen) return data; // a switch landed mid-read: answer, but do not keep it
    codexRaw = rl.result;
    codexCache = { data, at: Date.now() };
    return data;
  });
}

// The WHOLE response — { rateLimits, rateLimitsByLimitId, rateLimitResetCredits }.
// Taking only `.rateLimits` here is what hid the reset-credit grant.
async function readCodexRateLimits() {
  const r = await codexRpc('account/rateLimits/read', undefined);
  return r.ok ? r.result : null;
}

// Spend one rate-limit reset credit on THIS box's ChatGPT login. IRREVERSIBLE,
// so it runs only from an explicit user action relayed by the master, never
// from a poll. Errors are thrown, not swallowed: a failed spend must surface as
// a failure, since the caller cannot tell from a null whether it went through.
// Outcome: 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'.
async function consumeResetCredit({ idempotencyKey, creditId = null } = {}) {
  if (!idempotencyKey) throw new Error('idempotencyKey is required');
  const params = { idempotencyKey: String(idempotencyKey) };
  if (creditId) params.creditId = String(creditId);
  const r = nativeRpc ? await nativeCall('account/rateLimitResetCredit/consume', params) : await codexRpc('account/rateLimitResetCredit/consume', params);
  if (!r.ok) throw new Error(r.error || 'codex rejected the request');
  invalidateCodexCache(); // the windows just moved; don't serve the 30s-stale copy
  return { outcome: (r.result && r.result.outcome) || null };
}

async function getCodexLimits() {
  if (nativeRpc) return getCodexLimitsNative();
  if (codexCache && Date.now() - codexCache.at < CACHE_MS) return codexCache.data;
  // Signed out: the RPC would only error, so don't pay for a spawn to find out.
  const account = codexAccount();
  if (!account) return null;
  // Token about to turn over: stand down so the process that owns turns does
  // the refresh, not us. `null` means we couldn't read an expiry at all, which
  // is not evidence of a refresh — proceed rather than go permanently dark.
  const liveFor = accessTokenLiveFor();
  if (liveFor != null && liveFor < REFRESH_MARGIN_MS) return codexCache ? codexCache.data : null;
  let data;
  try {
    data = normalizeCodex(await readCodexRateLimits());
  } catch {
    return codexCache ? codexCache.data : null;
  }
  if (!data) return codexCache ? codexCache.data : null;
  // Safe to pair: the app-server read this same auth.json when it spawned a
  // moment ago, so the reading and the identity are the same account.
  data.account = account;
  codexCache = { data, at: Date.now() };
  return data;
}

// Dropped after an account switch — without it the cache serves the OLD
// account's percentages under the NEW account's name until it ages out.
function invalidateCodexCache() {
  codexCache = null;
  codexRaw = null;
  codexGen += 1;
}

// ---- Per-account usage, ChatGPT side ----
//
// Deliberately shorter than Claude's, and the difference is not an oversight.
// Claude's windows come from an HTTPS endpoint that answers for whatever bearer
// it is handed, so a saved snapshot can speak for its own account while another
// stays signed in. ChatGPT's come from the `codex app-server` RPC, which only
// ever speaks for the auth.json on disk right now, and the one app-server on this
// box belongs to the master's turn runner. Spawning a second to interrogate a
// different account would have the two of them refreshing the same auth.json
// against each other.
//
// So a saved-but-inactive ChatGPT account reports 'unsupported' and says why.
// That is the honest answer; a blank row reads as "no usage" and an invented one
// is worse than both.
async function codexAccountsUsage(codexAccountsLib) {
  const { accounts, active } = await codexAccountsLib.listAccounts();
  const activeOrgId = (active && active.orgId) || null;
  const live = activeOrgId ? await getCodexLimits() : null;
  const usage = {};

  const forActive = () => (live && live.limits && live.limits.length
    ? { state: 'ok', detail: null, plan: live.plan || null, planMult: null, limits: live.limits, checkedAt: Date.now() }
    : { state: 'unknown', detail: 'Codex did not report any usage windows just now.', limits: [], checkedAt: Date.now() });

  for (const a of accounts) {
    if (!a.orgId) continue;
    usage[a.orgId] = a.orgId === activeOrgId
      ? forActive()
      : { state: 'unsupported', detail: 'ChatGPT reports its usage windows only for the account signed in on this machine.', limits: [], checkedAt: Date.now() };
  }
  // The active login is not always a saved one, and the panel renders it as a row
  // either way (see the unsaved-active row in settings/fleet/accounts.js).
  if (activeOrgId && !usage[activeOrgId]) usage[activeOrgId] = forActive();
  return { usage };
}

// ---- Grok ----

function grokAuthEntry() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(GROK_HOME, 'auth.json'), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return Object.values(raw).find((e) => e && (e.key || e.access_token)) || null;
  } catch {
    return null;
  }
}

function grokAccount() {
  const e = grokAuthEntry();
  if (!e) return null;
  const id = e.user_id || e.principal_id || null;
  const email = typeof e.email === 'string' ? e.email : null;
  const name = [e.first_name, e.last_name].filter((s) => typeof s === 'string' && s).join(' ') || null;
  if (!id && !email) return null;
  return { id: id || `grok:${email}`, email, name };
}

function normalizeGrok(body) {
  if (!body || typeof body !== 'object') return null;
  const c = body.config;
  if (!c || typeof c !== 'object') return null;
  const out = [];
  const creditPct = parseNum(c.creditUsagePercent);
  if (creditPct != null) {
    const period = c.currentPeriod && typeof c.currentPeriod === 'object' ? c.currentPeriod : {};
    const periodType = typeof period.type === 'string' ? period.type : '';
    const label =
      periodType === 'USAGE_PERIOD_TYPE_WEEKLY'
        ? 'Weekly'
        : periodType === 'USAGE_PERIOD_TYPE_MONTHLY'
          ? 'Monthly'
          : 'Credits';
    const key = periodType === 'USAGE_PERIOD_TYPE_WEEKLY' ? 'weekly' : periodType === 'USAGE_PERIOD_TYPE_MONTHLY' ? 'monthly' : 'credits';
    const end = period.end || c.billingPeriodEnd || null;
    out.push({
      key,
      label,
      percent: Math.max(0, Math.min(100, creditPct)),
      resetsAt: typeof end === 'string' ? end : null,
      severity: 'normal',
    });
    if (Array.isArray(c.productUsage)) {
      for (const p of c.productUsage) {
        if (!p || p.product !== 'GrokBuild') continue;
        const pp = parseNum(p.usagePercent);
        if (pp == null || Math.abs(pp - creditPct) < 0.05) continue;
        out.push({
          key: 'grok-build',
          label: 'Grok Build',
          percent: Math.max(0, Math.min(100, pp)),
          resetsAt: typeof end === 'string' ? end : null,
          severity: 'normal',
        });
      }
    }
  } else {
    const used = c.used && parseNum(c.used.val);
    const limit = c.monthlyLimit && parseNum(c.monthlyLimit.val);
    if (used != null && limit != null && limit > 0) {
      out.push({
        key: 'monthly',
        label: 'Monthly',
        percent: Math.max(0, Math.min(100, (used / limit) * 100)),
        resetsAt: typeof c.billingPeriodEnd === 'string' ? c.billingPeriodEnd : null,
        severity: 'normal',
      });
    }
  }
  if (!out.length) return null;
  return { plan: creditPct != null ? 'SuperGrok' : 'grok', limits: out };
}

async function getGrokLimits() {
  if (grokCache && Date.now() - grokCache.at < CACHE_MS) return grokCache.data;
  const entry = grokAuthEntry();
  const token = entry && (entry.key || entry.access_token);
  if (!token || typeof token !== 'string') return grokCache ? grokCache.data : null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(GROK_BILLING_URL, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!r.ok) return grokCache ? grokCache.data : null;
    const data = normalizeGrok(await r.json());
    if (data) {
      data.account = grokAccount();
      grokCache = { data, at: Date.now() };
    }
    return data;
  } catch {
    return grokCache ? grokCache.data : null;
  } finally {
    clearTimeout(timer);
  }
}

// ---- Antigravity (agy) ----
//
// `agy usage --json` reports account quota grouped by model family (e.g.
// "Gemini Models", "Claude and GPT models"), each with remaining_fraction
// (0-1 remaining) and reset_time. Unstarted windows arrive with the Unix epoch
// ("1970-01-01T00:00:00Z"), which means no active reset countdown.

let agyExeSource = null;
function setAgyExe(exe) {
  agyExeSource = exe || null;
}
function currentAgyExe() {
  return (typeof agyExeSource === 'function' ? agyExeSource() : agyExeSource) || null;
}

// Shorter than the 10s 'limits' frame timeout so a hung agy never blocks
// Claude, Codex or Grok from answering.
const AGY_TIMEOUT_MS = 8000;

function antigravityAccount(home = os.homedir()) {
  try {
    const file = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    const email = obj && typeof obj.id_token_email === 'string' && obj.id_token_email ? obj.id_token_email : null;
    if (!email) return null;
    return { id: `antigravity:${email}`, email };
  } catch {
    return null;
  }
}

function shortAgyGroup(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  return s.replace(/\s+models$/i, '').replace(/\s+and\s+/gi, ' & ').trim();
}

function agyWindow(bucket) {
  const w = String(bucket.window || '').trim().toLowerCase();
  if (w === '5h') return { base: '5-hour', mins: 300 };
  if (w === 'weekly' || w === '7d') return { base: 'Weekly', mins: 10080 };
  if (w === 'daily' || w === '1d' || w === '24h') return { base: 'Daily', mins: 1440 };
  if (w === 'monthly' || w === '30d') return { base: 'Monthly', mins: 43200 };
  const hours = /^(\d+(?:\.\d+)?)h$/.exec(w);
  if (hours) {
    const h = Number(hours[1]);
    return { base: `${h}-hour`, mins: Math.round(h * 60) };
  }
  const n = String(bucket.name || '').trim();
  if (/five\s+hour|5\s*-?\s*hour/i.test(n)) return { base: '5-hour', mins: 300 };
  if (/weekly/i.test(n)) return { base: 'Weekly', mins: 10080 };
  if (/daily/i.test(n)) return { base: 'Daily', mins: 1440 };
  if (/monthly/i.test(n)) return { base: 'Monthly', mins: 43200 };
  return { base: n || String(bucket.id || 'Limit'), mins: null };
}

function agyUsedPercent(bucket) {
  const rem = parseNum(bucket.remaining_fraction ?? bucket.remainingFraction);
  if (rem != null) return Math.max(0, Math.min(100, Math.round((1 - rem) * 10000) / 100));
  const used = parseNum(bucket.used_fraction ?? bucket.usedFraction);
  if (used != null) return Math.max(0, Math.min(100, Math.round(used * 10000) / 100));
  return normalizePercent(bucket);
}

function normalizeAntigravity(body, now = Date.now()) {
  if (!body || typeof body !== 'object') return null;
  if (body.status && body.status !== 'SUCCESS') return null;
  const data = (body.command && body.command.data) || body.data || body;
  const rawGroups = Array.isArray(data && data.groups) ? data.groups : null;
  if (!rawGroups || !rawGroups.length) return null;

  const groups = rawGroups.filter((g) => g && Array.isArray(g.buckets) && g.buckets.length);
  if (!groups.length) return null;
  const multi = groups.length > 1;
  const out = [];
  const seen = new Set();

  for (const group of groups) {
    const tag = multi ? shortAgyGroup(group.name) : '';
    const parsed = [];
    for (let i = 0; i < group.buckets.length; i++) {
      const b = group.buckets[i];
      if (!b || typeof b !== 'object') continue;
      const percent = agyUsedPercent(b);
      if (percent == null) continue;
      const win = agyWindow(b);
      const reset = parseTimestamp(b.reset_time ?? b.resetTime ?? b.resets_at ?? b.resetsAt);
      const resetsAt = reset != null && reset > now ? new Date(reset).toISOString() : null;
      const rawKey = (typeof b.id === 'string' && b.id.trim()) || `${tag ? `${tag.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-` : ''}${win.base.toLowerCase()}`;
      if (seen.has(rawKey)) continue;
      seen.add(rawKey);
      const row = {
        key: rawKey,
        label: tag ? `${win.base} · ${tag}` : win.base,
        percent,
        resetsAt,
        severity: 'normal',
      };
      if (win.mins != null) row.windowMinutes = win.mins;
      parsed.push({ row, order: win.mins != null ? win.mins : Infinity, idx: i });
    }
    parsed.sort((a, b) => (a.order - b.order) || (a.idx - b.idx));
    for (const item of parsed) out.push(item.row);
  }

  if (!out.length) return null;
  return { plan: null, limits: out };
}

function parseAgyUsageOutput(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch {}
  }
  return null;
}

// The file-store switch for every agy started here (lib/antigravity-login.js
// agyEnv). Absent on an install that predates it, where nothing is opted in.
function agyBaseEnv(base) {
  try { return require('./antigravity-login').agyEnv(base); } catch { return { ...base }; }
}

function readAntigravityUsage(exe, { spawnFn = spawn, timeoutMs = AGY_TIMEOUT_MS, home = null } = {}) {
  return new Promise((resolve) => {
    const env = agyBaseEnv({ ...process.env, BROWSER: 'termdeck-no-browser' });
    // A saved login read without switching: its own HOME, and the file store
    // whatever the machine does, since that HOME holds only the file.
    if (home) Object.assign(env, { HOME: home, USERPROFILE: home, SSH_CONNECTION: env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    let child;
    try {
      child = spawnFn(exe, ['usage', '--json'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env,
        shell: /\.(cmd|bat)$/i.test(exe),
        windowsHide: true,
      });
    } catch {
      return resolve(null);
    }
    let out = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (timer.unref) timer.unref();
    if (child.stdout) child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => finish(null));
    child.on('exit', (code) => {
      if (code !== 0) return finish(null);
      finish(parseAgyUsageOutput(out));
    });
  });
}

// The plan ("Google AI Pro") is not in the usage reply. session/new carries it
// (_meta.antigravity.tier) and engine-runs.js keeps it in models.json beside the
// chats; null until an Antigravity chat has opened on this machine.
let agyDirSource = null;
function setAgyDir(dir) {
  agyDirSource = dir || null;
}
function agyPlan() {
  const dir = typeof agyDirSource === 'function' ? agyDirSource() : agyDirSource;
  if (!dir) return null;
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'));
    return cat && cat.tier && typeof cat.tier.name === 'string' && cat.tier.name ? cat.tier.name : null;
  } catch {
    return null;
  }
}

async function getAntigravityLimits() {
  if (agyCache && Date.now() - agyCache.at < CACHE_MS) return agyCache.data;
  if (!agyCache && agyFailAt && Date.now() - agyFailAt < CACHE_MS) return null;
  const exe = currentAgyExe();
  if (!exe) return agyCache ? agyCache.data : null;
  return once('antigravity', async () => {
    const gen = agyGen;
    const body = await readAntigravityUsage(exe);
    const data = normalizeAntigravity(body);
    if (!data) {
      if (!agyCache && gen === agyGen) agyFailAt = Date.now();
      return agyCache ? agyCache.data : null;
    }
    data.account = antigravityAccount();
    data.plan = agyPlan();
    if (gen === agyGen) {
      agyFailAt = 0;
      agyCache = { data, at: Date.now() };
    }
    return data;
  });
}

function invalidateAntigravityCache() {
  agyCache = null;
  agyAccountCache.clear();
  agyFailAt = 0;
  agyGen += 1;
}

// Every saved Antigravity login's windows, for the accounts panel. The active one
// is the sidebar's reading; each other one runs `agy usage` in a private HOME
// holding a copy of its token (lib/antigravity-login.js usageHomeFor), so it is
// read without switching and without touching the live login. Held 5 minutes
// per account, like the sidebar's.
const agyAccountCache = new Map(); // orgId -> { entry, at }
async function antigravityAccountsUsage(agyLib, { read = readAntigravityUsage } = {}) {
  const { accounts, active } = await agyLib.listAccounts();
  const activeId = (active && active.orgId) || null;
  const exe = currentAgyExe();
  const usage = {};
  const entryFrom = (data) => (data && data.limits && data.limits.length
    ? { state: 'ok', detail: null, plan: data.plan || null, planMult: null, limits: data.limits, checkedAt: Date.now() }
    : { state: 'unknown', detail: 'Antigravity did not report any usage windows for this login just now.', limits: [], checkedAt: Date.now() });
  const one = async (orgId) => {
    if (orgId === activeId) return entryFrom(await getAntigravityLimits());
    const hit = agyAccountCache.get(orgId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.entry;
    const home = exe ? agyLib.usageHomeFor(orgId) : null;
    if (!home) return { state: 'unknown', detail: 'Antigravity is not installed on this machine.', limits: [], checkedAt: Date.now() };
    const entry = entryFrom(normalizeAntigravity(await read(exe, { home })));
    if (entry.state === 'ok') agyAccountCache.set(orgId, { entry, at: Date.now() });
    return entry;
  };
  const ids = accounts.map((a) => a.orgId).filter(Boolean);
  if (activeId && !ids.includes(activeId)) ids.push(activeId);
  await Promise.all(ids.map(async (id) => { usage[id] = await one(id); }));
  return { usage };
}

// `off`: engines switched off on this machine (features/01 phase 5), never asked.
async function getLimits({ off = [] } = {}) {
  const ask = (engine, fn) => (off.includes(engine) ? Promise.resolve(null) : fn());
  const [claude, codex, grok, antigravity] = await Promise.all([
    ask('claude', getClaudeLimits),
    ask('codex', getCodexLimits),
    ask('grok', getGrokLimits),
    ask('antigravity', getAntigravityLimits),
  ]);
  return { claude, codex, grok, antigravity };
}

// Called after an account switch/login (see accounts.js's setInvalidateHooks,
// wired in capabilities.js) so the next 'limits'/'models' capability reply
// reflects the new account instead of a stale cached one.
function invalidateClaudeCache() {
  cache = null;
  profileCache.clear();
  accountCache.clear();
}

module.exports = { getLimits, getClaudeLimits, claudeUsageForToken, accountsUsage, codexAccountsUsage, antigravityAccountsUsage, normalizeClaude, planLabel, normalizeCodex, normalizeGrok, normalizeAntigravity, consumeResetCredit, invalidateClaudeCache, invalidateCodexCache, invalidateAntigravityCache, setCodexExe, setCodexNative, getCodexLimits, setAgyExe, setAgyDir, getAntigravityLimits };

// ponytail self-check: node agent/limits.js — asserts the parser without network.
if (require.main === module) {
  const assert = require('assert');
  const modern = normalizeClaude({ limits: [{ kind: 'session', percent: 42, resets_at: '2026-07-04T12:00:00Z' }, { kind: 'weekly_all', group: 'weekly', percent: 71 }] });
  assert.deepStrictEqual(modern.limits.map((l) => [l.label, l.percent]), [['5-hour', 42], ['Weekly', 71]]);
  const flat = normalizeClaude({ five_hour: { utilization: 10, resets_at: 'x' }, seven_day: { utilization: 90 } });
  assert.deepStrictEqual(flat.limits.map((l) => [l.label, l.percent]), [['5-hour', 10], ['Weekly', 90]]);
  assert.strictEqual(normalizeClaude({ limits: [] }), null);

  // The KEY vocabulary, which is what public/js/limits-live.js folds a pushed
  // `rate_limit_event` onto. The modern path used to key the all-model weekly
  // 'weekly_all' while the flat path keyed the same window 'weekly'; the fold
  // looks for 'weekly', missed, and appended a phantom second "Weekly" row.
  assert.deepStrictEqual(modern.limits.map((l) => l.key), ['session', 'weekly'], 'the modern path keys the weekly the same as the flat one');
  assert.deepStrictEqual(flat.limits.map((l) => l.key), ['session', 'weekly'], 'and the flat path has not moved');

  // The real /api/oauth/usage payload, captured 2026-08-18 from a Max 20x account.
  const live3 = normalizeClaude({
    limits: [
      { kind: 'session', group: 'session', percent: 40, severity: 'normal', resets_at: '2026-08-18T14:40:00Z', scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 89, severity: 'warning', resets_at: '2026-08-18T14:00:00Z', scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: 52, severity: 'normal', resets_at: '2026-08-18T14:00:00Z', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
    ],
  });
  assert.deepStrictEqual(
    live3.limits.map((l) => [l.key, l.label]),
    [['session', '5-hour'], ['weekly', 'Weekly'], ['weekly_fable', 'Weekly · Fable']],
    'three windows, three distinct keys — no two rows may share one',
  );
  assert.strictEqual(new Set(live3.limits.map((l) => l.key)).size, 3);
  assert.ok(!('resetCredits' in live3), 'no cedar_ember block, no reset pill');

  // Limit-reset grants (`?cedar_ember=1`), shape captured 2026-09-29 from a Max 20x account.
  const soonIso = new Date(Date.now() + 86400_000).toISOString();
  const pastIso = new Date(Date.now() - 86400_000).toISOString();
  const grant = (over) => ({ id: 'opus55-launch', label: 'One usage-limit reset', resets_total: 1, resets_left: 1, starts_at: pastIso, ends_at: soonIso, paused: false, usable_now: true, use_requires_limit: false, ...over });
  const withGrants = (ce) => normalizeClaude({ limits: live3Limits, cedar_ember: { eligible: true, grants: [], next_grant_id: null, ...ce } });
  const live3Limits = [{ kind: 'session', group: 'session', percent: 14 }];
  const rc = withGrants({ grants: [grant()], next_grant_id: 'opus55-launch' }).resetCredits;
  assert.deepStrictEqual(
    { count: rc.count, id: rc.id, title: rc.title, usable: rc.usable, spendWith: rc.spendWith },
    { count: 1, id: 'opus55-launch', title: 'One usage-limit reset', usable: true, spendWith: '/limit-reset' },
  );
  assert.strictEqual(withGrants({ grants: [grant({ usable_now: false, use_requires_limit: true })] }).resetCredits.usable, false, 'held until a limit is hit: shown, not usable');
  assert.ok(!withGrants({ grants: [grant({ resets_left: 0, usable_now: false })] }).resetCredits, 'a used grant is not offered');
  assert.ok(!withGrants({ grants: [grant({ ends_at: pastIso })] }).resetCredits, 'an expired grant is not offered');
  assert.ok(!withGrants({ grants: [grant({ paused: true })] }).resetCredits, 'a paused grant is not offered');
  assert.ok(!withGrants({ eligible: false, ineligible_reason: 'surface', grants: [grant()] }).resetCredits, 'ineligible means nothing to show');
  assert.strictEqual(withGrants({ grants: [grant(), grant({ id: 'b', resets_left: 2 })] }).resetCredits.count, 3, 'count sums resets_left across grants');
  // Keyed by FAMILY, so a version bump in the display name does not roll the
  // window over — and so `seven_day_opus` from the CLI lands on it.
  const scoped = (display) => normalizeClaude({ limits: [{ kind: 'weekly_scoped', group: 'weekly', percent: 5, scope: { model: { display_name: display } } }] }).limits[0];
  assert.strictEqual(scoped('Claude Opus 4.6').key, 'weekly_opus');
  assert.strictEqual(scoped('Claude Opus 4.6').label, 'Weekly · Claude Opus 4.6', 'the label keeps the full name the API gave');
  assert.strictEqual(scoped('Sonnet 5').key, 'weekly_sonnet');
  assert.strictEqual(scoped('Fable').key, 'weekly_fable');
  // A scoped window naming no model keeps a key of its own: folding it into
  // 'weekly' would merge two genuinely different limits onto one row.
  const nameless = normalizeClaude({ limits: [{ kind: 'weekly_all', group: 'weekly', percent: 7 }, { kind: 'weekly_scoped', group: 'weekly', percent: 3, scope: null }] });
  assert.deepStrictEqual(nameless.limits.map((l) => l.key), ['weekly', 'weekly_scoped']);
  assert.strictEqual(planLabel('max'), 'claude_max');
  assert.strictEqual(planLabel('claude_pro'), 'claude_pro');
  assert.strictEqual(multFromTier('default_claude_max_5x'), 5);
  assert.strictEqual(multFromTier('default_claude_max_20x'), 20);
  assert.strictEqual(multFromTier(null), null);

  const codex = normalizeCodex({ plan_type: 'plus', primary: { used_percent: 12, window_minutes: 300, resets_at: Date.now() / 1000 + 3600 }, secondary: { used_percent: 55, window_minutes: 10080, resets_at: Date.now() / 1000 + 3600 } });
  assert.deepStrictEqual(codex.limits.map((l) => [l.label, l.percent]), [['5-hour', 12], ['Weekly', 55]]);
  const codexCamel = normalizeCodex({
    primary: { usedPercent: 0.05, windowMinutes: 300, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
    secondary: { remainingPercent: 75, windowDurationMinutes: 10080, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
  });
  // 0.05 stays 0.05. This expected 5 until now — a leftover from the "0 < n <= 1
  // must be a fraction, scale it up" guess that normalizePercent dropped on both
  // sides of the fork: every source here is on a 0-100 scale, 1 is a legal value
  // on it, and scaling turned a genuine 1% into a 100% "you are out of quota" bar.
  assert.deepStrictEqual(codexCamel.limits.map((l) => [l.label, l.percent]), [['5-hour', 0.05], ['Weekly', 25]]);
  assert.strictEqual(normalizeCodex({ primary: { used_percent: 5, window_minutes: 300, resets_at: Date.now() / 1000 - 3600 } }), null); // expired window dropped
  assert.strictEqual(normalizeCodex(null), null);
  // The live `account/rateLimits/read` shape: the WEEKLY window arrives as
  // `primary` with `secondary: null`. Naming the key off the slot instead of the
  // window is what shipped a 10080-minute window labelled key '5-hour'.
  const live = normalizeCodex({
    planType: 'plus',
    primary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
    secondary: null,
  });
  assert.deepStrictEqual(live.limits.map((l) => [l.key, l.label, l.percent]), [['Weekly', 'Weekly', 34]]);
  assert.strictEqual(live.plan, 'plus');
  // Both slots carrying the same window must not render the row twice.
  const dupe = normalizeCodex({
    primary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
    secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
  });
  assert.strictEqual(dupe.limits.length, 1, 'a repeated window collapses');

  // The full account/rateLimits/read envelope. Reading only `.rateLimits` off it
  // is what hid the reset grant entirely, so these assert the whole shape.
  const soonSec = Math.floor(Date.now() / 1000) + 86400;
  const envelope = normalizeCodex({
    rateLimits: { planType: 'plus', primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: soonSec }, secondary: null, credits: { hasCredits: false, unlimited: false, balance: '0' } },
    rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'RateLimitResetCredit_abc', status: 'available', title: 'Full reset', description: 'one free reset', expiresAt: soonSec }] },
  });
  assert.deepStrictEqual(envelope.limits.map((l) => l.key), ['Weekly'], 'envelope still yields windows');
  assert.strictEqual(envelope.resetCredits.count, 1);
  assert.strictEqual(envelope.resetCredits.id, 'RateLimitResetCredit_abc');
  assert.ok(!('spendCredits' in envelope), 'a $0 balance with no credits reports nothing');
  const spentGrant = normalizeCodex({ rateLimits: { primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: soonSec } }, rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'x', status: 'redeemed' }] } });
  assert.ok(!spentGrant.resetCredits, 'a redeemed grant is not offered');
  const paidCredits = normalizeCodex({ rateLimits: { primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: soonSec }, credits: { hasCredits: true, unlimited: false, balance: '12.40' } } });
  assert.deepStrictEqual(paidCredits.spendCredits, { unlimited: false, hasCredits: true, balance: '12.40' });

  // account/rateLimits/updated is SPARSE: a null in it is "not in this update",
  // never "cleared". Folded onto the last full read, the reset grant beside the
  // windows survives (the update has no such field) and a null secondary or plan
  // keeps the value already seen.
  const base = {
    rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: soonSec }, secondary: null, credits: null },
    rateLimitsByLimitId: { codex: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: soonSec } } },
    rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'g', status: 'available', expiresAt: soonSec }] },
  };
  const bumped = mergeRateLimitsUpdate(base, { limitId: 'codex', planType: null, primary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: soonSec }, secondary: null, credits: null });
  assert.strictEqual(normalizeCodex(bumped).limits[0].percent, 9, 'the window moves');
  assert.strictEqual(bumped.rateLimits.planType, 'plus', 'a null plan does not clear the one seen');
  assert.strictEqual(normalizeCodex(bumped).resetCredits.id, 'g', 'the grant beside the windows survives a rolling update');
  assert.strictEqual(bumped.rateLimitsByLimitId.codex.primary.usedPercent, 9, 'the keyed bucket moves too');
  const other = mergeRateLimitsUpdate(base, { limitId: 'codex_other', primary: { usedPercent: 70, windowDurationMins: 300, resetsAt: soonSec } });
  assert.strictEqual(normalizeCodex(other).limits[0].percent, 4, 'another metered limit never relabels the bucket the widget draws');
  assert.strictEqual(other.rateLimitsByLimitId.codex_other.primary.usedPercent, 70);

  const grokCredits = normalizeGrok({
    config: {
      creditUsagePercent: 15,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-07-16T00:00:00Z', end: '2026-07-23T00:00:00Z' },
      productUsage: [{ product: 'GrokBuild', usagePercent: 15 }],
    },
  });
  assert.strictEqual(grokCredits.plan, 'SuperGrok');
  assert.deepStrictEqual(grokCredits.limits.map((l) => [l.label, l.percent]), [['Weekly', 15]]);
  const grokMonthly = normalizeGrok({ config: { monthlyLimit: { val: 15000 }, used: { val: 1500 }, billingPeriodEnd: '2026-08-01T00:00:00Z' } });
  assert.strictEqual(grokMonthly.plan, 'grok');
  assert.deepStrictEqual(grokMonthly.limits.map((l) => [l.label, Math.round(l.percent)]), [['Monthly', 10]]);
  assert.strictEqual(normalizeGrok(null), null);

  // Captured agy 1.5.26 `agy usage --json` shape: remaining_fraction (0-1),
  // weekly listed before 5h, and Unix epoch 0 on an untouched window.
  const agyNow = Date.parse('2026-12-08T15:00:00Z');
  const agy = normalizeAntigravity({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.5021, reset_time: '2026-12-13T12:07:18Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9684, reset_time: '2026-12-08T19:40:19Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-09T10:13:08Z' },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  }, agyNow);
  assert.deepStrictEqual(
    agy.limits.map((l) => [l.key, l.label, l.percent, !!l.resetsAt, l.windowMinutes]),
    [
      ['gemini-5h', '5-hour · Gemini', 3.16, true, 300],
      ['gemini-weekly', 'Weekly · Gemini', 49.79, true, 10080],
      ['3p-5h', '5-hour · Claude & GPT', 0, false, 300],
      ['3p-weekly', 'Weekly · Claude & GPT', 50, true, 10080],
    ],
  );
  const agyOne = normalizeAntigravity({
    groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-08T19:40:19Z' }] }],
  }, agyNow);
  assert.deepStrictEqual(agyOne.limits.map((l) => [l.label, l.percent]), [['5-hour', 75]]);
  assert.strictEqual(normalizeAntigravity({ status: 'ERROR', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'x', window: '5h', remaining_fraction: 0.5 }] }] } } }, agyNow), null);
  assert.strictEqual(normalizeAntigravity(null), null);
  console.log('ok');
}
