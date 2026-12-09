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

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOKEN_FILE = path.join('antigravity-cli', 'antigravity-oauth-token');
const LOGIN_IDLE_MS = 15 * 60 * 1000; // a sign-in on a phone takes minutes; same leash as Claude's
const LOGIN_TAIL = 2000;

let exeSource = null;
let hooks = { onSignedIn: () => {} };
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
  const env = { ...process.env, BROWSER: 'termdeck-no-browser' };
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
  };
  c.stdout.on('data', onData);
  c.stderr.on('data', onData);
  c.on('error', (err) => settle({ ok: false, error: err && err.code === 'ENOENT' ? 'Antigravity (agy) is not installed on this machine.' : String((err && err.message) || err) }));
  c.on('exit', (code) => {
    if (cancelled) return settle({ ok: false, cancelled: true });
    if (code !== 0) return settle({ ok: false, error: loginFailureFrom(raw) || `agy exited with code ${code}` });
    noteSignedIn();
    try { hooks.onSignedIn(); } catch {}
    const state = loginState({ home });
    settle({ ok: true, account: { email: state.email || null } });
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

module.exports = { setAgyExe, setAgyDir, setHooks, signInSupport, loginState, tokenIdentity, normalizeLoginCode, loginFailureFrom, loginStatus, startLogin, submitLoginCode, cancelLogin };
