'use strict';

// Signing in to Antigravity from the dashboard, and reading who is signed in.
//
// agy has no `login` subcommand, but `agy acp --login` is a complete sign-in for a
// machine nobody is sitting at: it prints a Google link, waits on stdin for the
// code (or the whole address of the page Google lands on), then exits. 0 means the
// token was saved; anything else prints `couldn't log in: <why>` first. Measured
// against agy 1.5.22 with piped stdio, which is how it runs here.
//
// The flow is Claude's paste flow (lib/accounts.js startLogin), so the routes, the
// status payload and the dashboard modal (public/js/account-login.js) are the same
// shape. Two differences: there is one login per machine, not a list of saved
// accounts, and a rejected code ENDS the run (agy exits 1) instead of asking again,
// so a bad paste is a failed result and the modal offers Try again.
//
// Where agy keeps the login depends on how it was started, not on the machine: in
// the OS keyring (Secret Service, Keychain, Credential Manager) normally, and in
// ~/.gemini/antigravity-cli/antigravity-oauth-token when it sees an SSH session
// (SSH_CONNECTION and friends) or no session bus. The agent spawns the sign-in and
// the chats with the same environment, so they agree on the store. The file, when
// it is the store, also names the account (`id_token_email`); a keyring login is
// known from login.json, which a sign-in here and every chat write.
//
// Saved accounts (several Google logins per machine, switched from the dashboard)
// need the file: a keyring entry cannot be copied portably. agy keeps a login in
// the file when it believes it runs over SSH, and has a switch for it too, so
// agyEnv() sets both on every agy this agent starts (chats, `agy models`, `agy
// usage`, the sign-in) once the machine has OPTED IN. The opt-in is the marker
// <agyDir>/file-store, written by the first sign-in, save or switch from the
// dashboard. Before it nothing changes, so an upgrade signs nobody out; after it
// a keyring login is no longer read by Termdeck's agy, which is why Add account
// on such a machine signs in again. T3 Code makes the same call (a fake
// SSH_CONNECTION); measured here on agy 1.5.27 on a keyring box.
//
// The rest is Codex's shape (lib/codex-accounts.js): one file is the whole login,
// identity read from it, snapshots in <agyDir>/accounts, a switch is an atomic
// write followed by recycling every agy child (each read the token when it
// started). Google refresh tokens do not rotate, so a snapshot stays good; the
// outgoing login is saved again before a switch anyway, to keep its fresh access
// token. Same `orgId` name on every route as the other two engines: here it is
// the account's email, lowercased.

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOKEN_FILE = path.join('antigravity-cli', 'antigravity-oauth-token');
const LOGIN_IDLE_MS = 15 * 60 * 1000; // a sign-in on a phone takes minutes; same leash as Claude's
const LOGIN_TAIL = 2000;

let exeSource = null;
let hooks = { onSignedIn: () => {}, accountChanged: () => {} };
let agyDirSource = null;

// The agent's live resolver (agent/capabilities.js ENGINES.antigravity), so the
// sign-in drives the same binary the chats run.
function setAgyExe(exe) {
  if ((exe && typeof exe === 'string') || typeof exe === 'function') exeSource = exe;
}
function agyExe() {
  const set = typeof exeSource === 'function' ? exeSource() : exeSource;
  return set && typeof set === 'string' ? set : null;
}
// Where the agent keeps its Antigravity state (login.json beside the journal).
function setAgyDir(dir) {
  if ((dir && typeof dir === 'string') || typeof dir === 'function') agyDirSource = dir;
}
function agyDir() {
  const set = typeof agyDirSource === 'function' ? agyDirSource() : agyDirSource;
  return set && typeof set === 'string' ? set : null;
}
function setHooks(h) {
  hooks = { ...hooks, ...(h || {}) };
}

/* ---------- the file store and the opt-in ---------- */

const FAKE_SSH = '127.0.0.1 0 127.0.0.1 0';

function stateDir() {
  return agyDir() || path.join(os.homedir(), '.termdeck', 'antigravity');
}
function markerPath() {
  return path.join(stateDir(), 'file-store');
}
function optedIn() {
  try { return fs.statSync(markerPath()).isFile(); } catch { return false; }
}
function optIn() {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    if (!optedIn()) fs.writeFileSync(markerPath(), `${new Date().toISOString()}\n`);
  } catch {}
}

// The environment for any agy this agent starts. `forceFile` is the sign-in from
// the dashboard, which writes the file whether or not the machine opted in yet.
function agyEnv(base = process.env, { forceFile = false } = {}) {
  const env = { ...base };
  if (forceFile || optedIn()) {
    if (!env.SSH_CONNECTION) env.SSH_CONNECTION = FAKE_SSH;
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
    env.AGY_ACP_FORCE_FILE_STORAGE = '1';
  }
  return env;
}

// Whether agy reads its login from the token file here: opted in, or agy's own
// rule picks the file anyway (an SSH session, or Linux with no session bus).
// Elsewhere a token file is a leftover and must not be shown as the login.
function fileIsStore({ env = process.env, platform = process.platform } = {}) {
  if (optedIn()) return true;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return true;
  return platform === 'linux' && !env.DBUS_SESSION_BUS_ADDRESS;
}

function tokenPath(home = os.homedir()) {
  return path.join(home, '.gemini', TOKEN_FILE);
}

function accountsDir() {
  const dir = path.join(stateDir(), 'accounts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;]*[A-Za-z]/g, '');
}

// Pure: the token file's text -> { email } or null when it holds no login.
function tokenIdentity(text) {
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object' || !obj.token) return null;
    return { email: typeof obj.id_token_email === 'string' && obj.id_token_email ? obj.id_token_email : null };
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')), mtimeMs: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

// The cli-status row's login fields. Order: a Gemini API key set up in agy's own
// settings; a chat that was refused AFTER the token was written (a revoked or
// expired login); the token file; whatever the last chat saw; unknown.
function loginState({ home = os.homedir(), dir = agyDir(), env = process.env } = {}) {
  const settings = readJson(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'));
  if (settings && settings.value && settings.value.modelProvider === 'gemini') return { loggedIn: !!env.GEMINI_API_KEY, authMethod: 'Gemini API key' };
  const seen = dir ? readJson(path.join(dir, 'login.json')) : null;
  const seenOk = seen && seen.value && typeof seen.value.loggedIn === 'boolean';
  let token = null;
  try {
    const file = path.join(home, '.gemini', TOKEN_FILE);
    const id = tokenIdentity(fs.readFileSync(file, 'utf8'));
    if (id) token = { ...id, mtimeMs: fs.statSync(file).mtimeMs };
  } catch {}
  if (token && !(seenOk && seen.value.loggedIn === false && seen.mtimeMs > token.mtimeMs)) {
    return { loggedIn: true, authMethod: 'Google', email: token.email };
  }
  if (seenOk) return { loggedIn: seen.value.loggedIn, authMethod: typeof seen.value.authMethod === 'string' ? seen.value.authMethod : null };
  return { loggedIn: null };
}

// Whether the dashboard can drive a sign-in on this box. agy ships as a native
// binary, so a direct spawn reaches it; a .cmd/.bat wrapper (a hand-made shim on
// Windows) would put cmd.exe between us and its stdin, which is the case Claude's
// sign-in refuses for the same reason.
function signInSupport() {
  const exe = agyExe();
  if (exe && /\.(cmd|bat)$/i.test(exe)) {
    return { remote: false, via: 'shell', why: null, exe, reason: 'This machine runs agy through a Windows .cmd file, which can’t be signed in from here. Run `agy` once on the machine itself.' };
  }
  return { remote: true, via: 'direct', why: null, exe, reason: null };
}

// What lands in the field: the code, or the whole address of the page Google
// lands on (agy takes either). Neither can hold whitespace or quotes.
function normalizeLoginCode(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, '');
  if (s.length > 4096) throw new Error('That does not look like a sign-in code');
  if (!s) throw new Error('Paste the code from the sign-in page first');
  return s;
}

// agy's own words for a failed sign-in, made readable. A malformed or reused code
// comes back as an OAuth error string nobody should have to parse.
function loginFailureFrom(out) {
  const text = stripAnsi(out).trim();
  const named = text.match(/couldn'?t log in:[^\n]*/i);
  const line = named ? named[0].trim() : text.split('\n').filter((l) => l.trim() && !/^\s*https?:\/\//.test(l)).slice(-1)[0] || '';
  if (/invalid_grant/i.test(line)) return 'Google did not accept that code. Copy the whole code (or the full address of the page you landed on) and try again.';
  return line.slice(0, 500);
}

let child = null;
let url = null;
let expiresAt = 0;
let rearm = null;
let cancelled = false;
let result = null;
let out = '';

function loginStatus() {
  return {
    inProgress: Boolean(child),
    url,
    awaitingCode: Boolean(url),
    codeError: null,
    expiresAt: child ? expiresAt : 0,
    result,
    via: child ? 'direct' : null,
    tail: out ? out.slice(-LOGIN_TAIL) : null,
  };
}

// Records the sign-in where cli-status looks, so the row turns Ready at once
// rather than after the next chat.
function noteSignedIn() {
  const dir = agyDir();
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'login.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ loggedIn: true, authMethod: 'google' }));
    fs.renameSync(`${file}.tmp`, file);
  } catch {}
}

// ── Adding an account never moves the machine onto it ────────────────────────
// The sign-in writes the new login over the live token file, and the success
// hook then recycled every agy child, so pressing Add account ended the running
// Antigravity chats and put the machine on the account being added. When the
// machine already has a saved-able login, the sign-in runs under a private HOME
// instead (agy reads and writes only $HOME/.gemini, the same trick usageHomeFor
// uses), the result is saved and the folder deleted. Nothing live is written and
// nothing is recycled. Signing in again to the live account still replaces it.
// Same rule as lib/accounts.js; read its note.
const LOGIN_DIR_PREFIX = 'agy-login-';
function sweepLoginDirs() {
  try {
    const root = stateDir();
    for (const f of fs.readdirSync(root)) {
      if (f.startsWith(LOGIN_DIR_PREFIX)) fs.rmSync(path.join(root, f), { recursive: true, force: true });
    }
  } catch {}
}

// The private HOME's login, saved. Goes live only for the account already live.
function adoptPrivateLogin(privateHome, { home = os.homedir() } = {}) {
  const raw = readLive(privateHome);
  const ident = raw ? accountIdentity(raw) : null;
  if (!ident) throw new Error('The sign-in finished but left no login behind to save. Try again.');
  const live = accountIdentity(readLive(home) || '');
  const same = Boolean(live && live.orgId === ident.orgId);
  const entry = { ...ident, savedAt: Date.now(), credentials: raw };
  if (same) {
    atomicWrite(tokenPath(home), raw);
    noteSignedIn();
    try { hooks.onSignedIn(); } catch {}
  }
  writeEntry(entry);
  optIn();
  return publicEntry(entry, same);
}

function startLogin({ spawnFn = spawn, home = os.homedir() } = {}) {
  if (child) throw new Error('A login is already in progress');
  const exe = agyExe();
  if (!exe) throw Object.assign(new Error('Antigravity (agy) is not installed on this machine.'), { code: 'NOT_INSTALLED' });
  url = null;
  cancelled = false;
  result = null;
  out = '';
  // The link goes to the dashboard, never to a browser on this machine: nobody is
  // looking at its screen. agy ignores BROWSER and opens one whenever it sees a
  // display, so the display goes too (measured on 1.5.26: a Chrome tab opened on
  // the box). The session bus and SSH variables stay exactly as the chats get them,
  // or the login would land in a store the chats do not read.
  // The file store always (see the header): the new login lands where it can be
  // saved. The login it replaces is saved first, so adding an account never
  // loses the one the machine was on.
  try { if (fileIsStore() && readLive(home)) saveCurrentAccount({ home }); } catch {}
  sweepLoginDirs();
  let privateHome = null;
  try {
    if (fileIsStore() && accountIdentity(readLive(home) || '')) {
      fs.mkdirSync(stateDir(), { recursive: true });
      privateHome = fs.mkdtempSync(path.join(stateDir(), LOGIN_DIR_PREFIX));
    }
  } catch {}
  const env = agyEnv({ ...process.env, BROWSER: 'termdeck-no-browser' }, { forceFile: true });
  if (privateHome) Object.assign(env, { HOME: privateHome, USERPROFILE: privateHome, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  const c = spawnFn(exe, ['acp', '--login'], { stdio: ['pipe', 'pipe', 'pipe'], env, cwd: home, windowsHide: true });
  child = c;
  let raw = '';
  const onData = (chunk) => {
    raw += chunk;
    out = (out + stripAnsi(chunk)).slice(-LOGIN_TAIL);
    if (!url) {
      const m = stripAnsi(raw).match(/https?:\/\/[^\s\x00-\x1f]+/);
      if (m) url = m[0];
    }
  };
  let timer = null;
  rearm = () => {
    clearTimeout(timer);
    expiresAt = Date.now() + LOGIN_IDLE_MS;
    timer = setTimeout(() => { try { c.kill(); } catch {} }, LOGIN_IDLE_MS);
  };
  rearm();
  const settle = (r) => {
    if (child !== c) return;
    clearTimeout(timer);
    child = null;
    rearm = null;
    expiresAt = 0;
    result = r;
    if (privateHome) { try { fs.rmSync(privateHome, { recursive: true, force: true }); } catch {} }
  };
  c.stdout.on('data', onData);
  c.stderr.on('data', onData);
  c.on('error', (err) => settle({ ok: false, error: err && err.code === 'ENOENT' ? 'Antigravity (agy) is not installed on this machine.' : String((err && err.message) || err) }));
  c.on('exit', (code) => {
    if (cancelled) return settle({ ok: false, cancelled: true });
    if (code !== 0) return settle({ ok: false, error: loginFailureFrom(raw) || `agy exited with code ${code}` });
    if (privateHome) {
      try {
        const account = adoptPrivateLogin(privateHome, { home });
        return settle({ ok: true, account: { email: account.email, orgId: account.orgId, active: account.active } });
      } catch (err) {
        return settle({ ok: false, error: String((err && err.message) || err) });
      }
    }
    optIn();
    noteSignedIn();
    let saved = null;
    try { saved = saveCurrentAccount({ home }); } catch {}
    try { hooks.onSignedIn(); } catch {}
    const state = loginState({ home });
    settle({ ok: true, account: saved ? { email: saved.email, orgId: saved.orgId } : { email: state.email || null } });
  });
}

function submitLoginCode(code) {
  if (!child) throw new Error('That sign-in expired. Start a new one.');
  const clean = normalizeLoginCode(code);
  if (rearm) rearm();
  child.stdin.write(`${clean}\n`);
  return { submitted: true };
}

function cancelLogin() {
  if (!child) return false;
  cancelled = true;
  try { child.kill(); } catch {}
  return true;
}

/* ---------- saved accounts ---------- */

// Pure: token file text -> { orgId, email } or null. A login with no refresh
// token cannot outlive its hour, so it is nobody's to save.
function accountIdentity(text) {
  try {
    const obj = JSON.parse(text);
    const tok = obj && obj.token;
    if (!tok || typeof tok !== 'object' || !tok.refresh_token) return null;
    const email = typeof obj.id_token_email === 'string' && obj.id_token_email ? obj.id_token_email : null;
    const orgId = email ? email.toLowerCase() : `google-${crypto.createHash('sha256').update(String(tok.refresh_token)).digest('hex').slice(0, 12)}`;
    return { orgId, email };
  } catch {
    return null;
  }
}

function readLive(home = os.homedir()) {
  try { return fs.readFileSync(tokenPath(home), 'utf8'); } catch { return null; }
}

function liveStatus({ home = os.homedir(), env = process.env } = {}) {
  if (!fileIsStore({ env })) return { loggedIn: false, keyring: true };
  const raw = readLive(home);
  const ident = raw ? accountIdentity(raw) : null;
  return ident ? { loggedIn: true, ...ident } : { loggedIn: false };
}

function slugFor(orgId) {
  return String(orgId || 'account').replace(/[^a-z0-9-]/gi, '_');
}

function readSaved() {
  const dir = accountsDir();
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const e = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (e && e.orgId && typeof e.credentials === 'string') out.push(e);
    } catch {}
  }
  return out;
}

function writeEntry(entry) {
  atomicWrite(path.join(accountsDir(), `${slugFor(entry.orgId)}.json`), JSON.stringify(entry, null, 2));
}

function publicEntry(entry, active) {
  return { orgId: entry.orgId, email: entry.email, orgName: null, subscriptionType: null, savedAt: entry.savedAt, active };
}

function agyInstalled() {
  const exe = agyExe();
  if (!exe) return false;
  if (!path.isAbsolute(exe)) return true;
  try { return fs.statSync(exe).isFile(); } catch { return false; }
}

const KEYRING_NOTE = 'Antigravity is signed in through this computer’s keychain, which Termdeck can’t save. Add account signs in again so the login can be saved and switched.';

function listAccounts({ home = os.homedir(), env = process.env } = {}) {
  const status = liveStatus({ home, env });
  const accounts = readSaved()
    .map((e) => publicEntry(e, Boolean(status.loggedIn && e.orgId === status.orgId)))
    .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  const active = status.loggedIn
    ? { orgId: status.orgId, email: status.email, orgName: null, subscriptionType: null, saved: accounts.some((a) => a.active) }
    : null;
  // A keyring login is someone's, just not one we can read: say so rather than
  // "Not signed in" when agy last reported a working login.
  const note = status.keyring && loginState({ home, env }).loggedIn ? KEYRING_NOTE : null;
  return { accounts, active, available: agyInstalled(), note };
}

function saveCurrentAccount({ home = os.homedir(), env = process.env } = {}) {
  if (!fileIsStore({ env })) throw new Error('This machine keeps its Antigravity login in the keychain, which can’t be saved. Use Add account to sign in here instead.');
  const raw = readLive(home);
  if (!raw) throw new Error('Not signed in to Antigravity, nothing to save');
  const ident = accountIdentity(raw);
  if (!ident) throw new Error('The Antigravity login on this machine is unreadable. Sign in again');
  const entry = { ...ident, savedAt: Date.now(), credentials: raw };
  writeEntry(entry);
  optIn();
  return publicEntry(entry, true);
}

// The HOME a usage read of a saved login runs in: a private one holding a copy of
// its token, since `agy usage` reads only $HOME/.gemini. Never the live file, so
// nothing here can disturb the login the chats run on.
function usageHomeFor(orgId) {
  const entry = readSaved().find((e) => e.orgId === orgId);
  if (!entry) return null;
  const home = path.join(stateDir(), 'usage-homes', slugFor(orgId));
  atomicWrite(tokenPath(home), entry.credentials);
  return home;
}

const check = (id, label, status, detail) => ({ id, label, status, detail });

function busyCount(busy) {
  const n = Number(busy);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function preflightSwitch(orgId, { busy = 0 } = {}) {
  const checks = [];
  const target = readSaved().find((e) => e.orgId === orgId);
  if (!target) return { ok: false, checks: [check('snapshot', 'Find the saved login', 'fail', 'No saved Antigravity login for that account on this machine.')] };
  if (!accountIdentity(target.credentials)) {
    checks.push(check('snapshot', 'Read the saved login', 'fail', 'The saved login is corrupt or missing its tokens. Remove it and add the account again.'));
    return { ok: false, checks };
  }
  checks.push(check('snapshot', 'Read the saved login', 'ok', target.email || orgId));
  // Every agy child holds the token it started with, so a switch restarts them
  // all and a reply in flight ends.
  const n = busyCount(busy);
  checks.push(n
    ? check('busy', 'Check no chat is mid-reply', 'warn', `${n} Antigravity chat${n === 1 ? ' is' : 's are'} generating on this machine. Switching restarts Antigravity here, which will end ${n === 1 ? 'it' : 'them'}.`)
    : check('busy', 'Check no chat is mid-reply', 'ok', 'nothing is generating right now'));
  return { ok: true, checks };
}

async function switchAccount(orgId, { busy = 0, home = os.homedir(), env = process.env } = {}) {
  const pre = preflightSwitch(orgId, { busy });
  if (!pre.ok) {
    const failed = pre.checks.find((c) => c.status === 'fail');
    throw Object.assign(new Error(failed ? failed.detail : 'Pre-switch checks failed'), { checks: pre.checks });
  }
  const target = readSaved().find((e) => e.orgId === orgId);
  const prev = fileIsStore({ env }) ? readLive(home) : null;
  if (prev && accountIdentity(prev)) { try { saveCurrentAccount({ home, env }); } catch {} }
  atomicWrite(tokenPath(home), target.credentials);
  optIn();
  const now = accountIdentity(readLive(home) || '');
  if (!now || now.orgId !== orgId) {
    if (prev != null) atomicWrite(tokenPath(home), prev);
    const err = new Error('That saved login didn’t activate. Remove it and add the account again.');
    err.checks = [...pre.checks, check('activate', 'Switch and confirm', 'fail', err.message)];
    throw err;
  }
  noteSignedIn();
  try { await hooks.accountChanged(); } catch {}
  return { ...listAccounts({ home, env }), checks: [...pre.checks, check('activate', 'Switch and confirm', 'ok', 'the machine is now on this account')] };
}

function removeAccount(orgId) {
  const dir = accountsDir();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const full = path.join(dir, f);
    try {
      if (JSON.parse(fs.readFileSync(full, 'utf8')).orgId === orgId) {
        fs.unlinkSync(full);
        try { fs.rmSync(path.join(stateDir(), 'usage-homes', slugFor(orgId)), { recursive: true, force: true }); } catch {}
        return true;
      }
    } catch {}
  }
  return false;
}

module.exports = { setAgyExe, setAgyDir, setHooks, signInSupport, loginState, tokenIdentity, normalizeLoginCode, loginFailureFrom, loginStatus, startLogin, submitLoginCode, cancelLogin, agyEnv, optedIn, fileIsStore, accountIdentity, listAccounts, saveCurrentAccount, preflightSwitch, switchAccount, removeAccount, usageHomeFor };
