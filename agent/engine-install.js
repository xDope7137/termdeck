'use strict';

// Installing a coding CLI from the dashboard, and the PATH that finds it after.
//
// A machine card used to show a missing engine's `npm install -g` line as text
// and nothing else: the owner had to go to the machine to run it. This runs that
// same line here. The caller names an engine and nothing more. The package is
// looked up in PACKAGES below, so a master can only ever ask for one of these
// three official packages to be installed, never a package or a command of its
// own choosing (docs/security, "What the agent will do").
//
// npm is the one next to the Node running this agent: it is the npm the
// installer required, and its global bin is where that Node's own `bin` is on
// most installs (Homebrew, nvm, the nodejs.org pkg, Windows' %APPDATA%\npm aside).
// A global folder this user cannot write (a distro Node under /usr) fails with
// EACCES, so that case retries into ~/.local, whose bin the engine resolver
// already searches first.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  grok: '@xai-official/grok',
};

// Packages that put a different program on the same command name. An earlier
// Termdeck installed @vibe-kit/grok-cli, a community CLI with no `agent stdio`,
// so every Grok chat it started failed; both packages own `grok`, and npm will
// not overwrite a bin another package owns. Installing Grok removes it first.
const REPLACES = {
  grok: ['@vibe-kit/grok-cli'],
};

const TIMEOUT_MS = 10 * 60 * 1000;
const TAIL = 4000;
// An update asked for while a chat runs on that CLI: how often it looks, and how
// long it waits before saying so.
const WAIT_POLL_MS = 3000;
const WAIT_MAX_MS = 2 * 60 * 60 * 1000;
const RETRY_MS = 2000;

// The folders an engine installed by this machine's npm can land in. launchd
// starts the agent with PATH=/usr/bin:/bin:/usr/sbin:/sbin, so on a Mac with
// Homebrew's Node a CLI installed with `npm install -g` was invisible to the
// agent ("Not installed" on a machine that had it), and one that was found could
// not start either: its `#!/usr/bin/env node` found no node.
function binDirs({ platform = process.platform, execPath = process.execPath, env = process.env, home = os.homedir() } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const dirs = [p.dirname(execPath)];
  const add = (...list) => dirs.push(...list.filter((d) => d && p.isAbsolute(d)));
  const prefix = npmPrefix({ p, env, home });
  if (platform === 'win32') {
    if (env.APPDATA) add(p.join(env.APPDATA, 'npm'));
    add(prefix);
    if (env.LOCALAPPDATA) add(p.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'), p.join(env.LOCALAPPDATA, 'pnpm'), p.join(env.LOCALAPPDATA, 'Volta', 'bin'), p.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
    add(env.PNPM_HOME, p.join(home, '.local', 'bin'), p.join(home, '.bun', 'bin'), p.join(home, 'scoop', 'shims'));
  } else {
    add(p.join(home, '.local', 'bin'));
    if (platform === 'darwin') add('/opt/homebrew/bin', '/usr/local/bin');
    if (prefix) add(p.join(prefix, 'bin'));
    add(...['.npm-global', '.npm-packages', '.volta', '.bun', '.cargo', '.yarn', '.n'].map((d) => p.join(home, d, 'bin')));
    add(env.PNPM_HOME, p.join(home, platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm'));
    add(p.join(home, '.asdf', 'shims'), p.join(home, '.local', 'share', 'mise', 'shims'), p.join(home, '.config', 'yarn', 'global', 'node_modules', '.bin'), p.join(home, 'bin'));
    add(...versionedBins(home, env, p));
    add(p.join(home, '.linuxbrew', 'bin'));
    if (platform === 'linux') add('/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin', '/snap/bin');
  }
  return dirs;
}

// Where `npm install -g` puts things when the user moved it: the environment,
// else ~/.npmrc's `prefix`. The service never sees the shell line that usually
// goes with it (`export PATH=~/.npm-global/bin:$PATH`).
function npmPrefix({ p = path, env = process.env, home = os.homedir() } = {}) {
  let v = env.npm_config_prefix || env.NPM_CONFIG_PREFIX || '';
  if (!v) {
    try {
      for (const line of fs.readFileSync(p.join(home, '.npmrc'), 'utf8').split(/\r?\n/)) {
        const m = /^\s*prefix\s*=\s*(.+?)\s*$/.exec(line);
        if (m) v = m[1].replace(/^(["'])(.*)\1$/, '$2');
      }
    } catch {}
  }
  v = v.replace(/^~(?=[\\/]|$)/, () => home).replace(/\$\{(\w+)\}/g, (_, k) => (k === 'HOME' ? home : env[k] || ''));
  return v && p.isAbsolute(v) ? v : null;
}

// One bin per installed Node under nvm and fnm, newest first: a global CLI lives
// with the Node version that installed it. Only versions that hold an engine.
function versionedBins(home, env, p) {
  const out = [];
  const roots = [
    [env.NVM_DIR || p.join(home, '.nvm'), 'versions/node', 'bin'],
    [env.FNM_DIR || p.join(home, '.local/share/fnm'), 'node-versions', 'installation/bin'],
    [p.join(home, 'Library/Application Support/fnm'), 'node-versions', 'installation/bin'],
  ];
  for (const [root, mid, tail] of roots) {
    let names;
    try { names = fs.readdirSync(p.join(root, mid)); } catch { continue; }
    names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const n of names) {
      const bin = p.join(root, mid, n, tail);
      if (Object.keys(PACKAGES).some((k) => isFile(p.join(bin, k)))) out.push(bin);
    }
  }
  return out;
}

function isFile(f) { try { return fs.statSync(f).isFile(); } catch { return false; } }

// Appended, never prepended: a PATH someone set on purpose keeps its order.
function widenPath(env = process.env, opts = {}) {
  const platform = opts.platform || process.platform;
  const key = platform === 'win32' ? (Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path') : 'PATH';
  const sep = platform === 'win32' ? ';' : ':';
  const have = String(env[key] || '').split(sep).filter(Boolean);
  const norm = (d) => (platform === 'win32' ? d.toLowerCase().replace(/\\+$/, '') : d.replace(/\/+$/, ''));
  const seen = new Set(have.map(norm));
  const add = (opts.dirs || binDirs({ ...opts, platform, env })).filter((d) => !seen.has(norm(d)) && (seen.add(norm(d)), true));
  if (add.length) env[key] = [...have, ...add].join(sep);
  return add;
}

// ── Whatever the fixed folders missed ───────────────────────────────────────
// No list of folders is complete, so the rest is asked of the machine: the PATH
// the user's own shell builds (their profile and rc files; on Windows the registry
// and the PowerShell profile), and the engines running right now. Asynchronous,
// time-boxed, and run only while an engine is still missing.
const MARK = '__TERMDECK_PATH__';

function ask(file, args, { timeoutMs = 8000, spawnFn = spawn, env = process.env } = {}) {
  return new Promise((resolve) => {
    let child;
    let out = '';
    let done = false;
    const posix = process.platform !== 'win32';
    const end = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      try { if (posix) process.kill(-child.pid, 'SIGKILL'); else child.kill(); } catch { try { child.kill('SIGKILL'); } catch {} }
      end();
    }, timeoutMs);
    // Its own session on POSIX: an interactive shell must not touch a terminal the
    // agent was started from, and the kill above takes whatever its rc file started.
    try { child = spawnFn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], detached: posix, windowsHide: true, env }); } catch { return end(); }
    child.stdout.on('data', (d) => { if (out.length < 4e6) out += d; });
    child.on('error', end);
    // exit, not close: a daemon the rc file left behind may hold the pipe open.
    child.on('exit', () => setTimeout(end, 100));
  });
}

function between(out) {
  const a = out.indexOf(MARK);
  const b = a < 0 ? -1 : out.indexOf(MARK, a + MARK.length);
  return b < 0 ? '' : out.slice(a + MARK.length, b);
}

const isWsl = () => process.platform === 'linux' && /microsoft/i.test(os.release());

// Absolute folders that exist. WSL's shell PATH also lists Windows' own folders,
// whose CLIs belong to the Windows side and cannot run a chat here. fnm hands each
// shell a throwaway link, so the folder behind it is kept instead.
function usableDirs(list, { wsl = isWsl() } = {}) {
  const out = [];
  for (let d of list) {
    d = d.trim().replace(/^"(.*)"$/, '$1');
    if (!d || !path.isAbsolute(d) || (wsl && /^\/mnt\/[a-z](\/|$)/i.test(d))) continue;
    try {
      if (/fnm_multishells/.test(d)) d = fs.realpathSync(d);
      if (fs.statSync(d).isDirectory()) out.push(d);
    } catch {}
  }
  return out;
}

async function shellDirs({ interactive = false, shell = null, ...opts } = {}) {
  if (process.platform === 'win32') {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `'${MARK}' + [Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + $env:Path + '${MARK}'`;
    return usableDirs(between(await ask(ps, ['-NoLogo', '-NonInteractive', ...(interactive ? [] : ['-NoProfile']), '-Command', `[Console]::Out.Write(${script})`], opts)).split(';'));
  }
  let sh = shell || process.env.SHELL;
  if (!sh) { try { sh = os.userInfo().shell; } catch {} }
  if (!sh || !path.isAbsolute(sh) || /\/(nologin|false)$/.test(sh)) sh = '/bin/sh';
  // `env` rather than $PATH: fish and others keep PATH as a list of their own.
  const cmd = `echo ${MARK}; /usr/bin/env; echo ${MARK}`;
  const csh = /csh$/.test(sh); // csh takes -l only on its own
  const out = between(await ask(sh, [interactive ? (csh ? '-ic' : '-ilc') : (csh ? '-c' : '-lc'), cmd], { ...opts, env: { ...process.env, TERM: 'dumb', TERMDECK_RESOLVING_PATH: '1' } }));
  const m = /^PATH=(.*)$/m.exec(out);
  return m ? usableDirs(m[1].split(':')) : [];
}

// The folders of engines this user is running now, which is proof of where they
// are. Only this user's own processes: another account's program is never run.
async function runningDirs(kinds, opts = {}) {
  const want = (f) => f && path.isAbsolute(f) && kinds.includes(path.basename(f)) && isFile(f);
  const dirs = [];
  if (process.platform === 'linux') {
    let pids = [];
    try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch {}
    const uid = process.getuid();
    for (const pid of pids) {
      try {
        if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;
        const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, 2);
        let exe = null;
        try { exe = fs.readlinkSync(`/proc/${pid}/exe`); } catch {}
        // argv first: it names the launcher the user has, the exe what is inside it.
        const hit = [...argv, exe].find(want);
        if (hit) dirs.push(path.dirname(hit));
      } catch {}
    }
  } else if (process.platform !== 'win32') {
    const out = await ask('/bin/ps', ['-x', '-U', String(process.getuid()), '-o', 'comm='], opts);
    for (const line of out.split('\n')) if (want(line.trim())) dirs.push(path.dirname(line.trim()));
  }
  return usableDirs([...new Set(dirs)]);
}

// Widens PATH until `missing()` is empty or there is nowhere left to look. One
// search at a time; the shell is asked again at most every 15 minutes unless
// `force` (the owner pressed Recheck), since it runs the user's own startup files.
const SHELL_EVERY_MS = 15 * 60 * 1000;
function createFinder({ missing, env = process.env, widen = widenPath, shell = shellDirs, running = runningDirs, now = Date.now } = {}) {
  let busy = null;
  let shellAt = -Infinity;
  async function search(force) {
    if (!missing().length) return;
    widen(env);
    if (missing().length && (force || now() - shellAt >= SHELL_EVERY_MS)) {
      shellAt = now();
      for (const interactive of [false, true]) {
        if (!missing().length) break;
        widen(env, { dirs: await shell({ interactive }) });
      }
    }
    const left = missing();
    if (left.length) widen(env, { dirs: await running(left) });
  }
  return (force = false) => (busy = busy || search(force).catch(() => {}).finally(() => { busy = null; }));
}

function npmCommand({ platform = process.platform, execPath = process.execPath } = {}) {
  const dir = path.dirname(execPath);
  const local = path.join(dir, platform === 'win32' ? 'npm.cmd' : 'npm');
  try { if (fs.statSync(local).isFile()) return local; } catch {}
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

const permissionDenied = (text) => /\bEACCES\b|\bEPERM\b|permission denied/i.test(text);

// ── Updating an installed CLI ────────────────────────────────────────────────
// The copy that is updated is the one the agent runs, so the plan starts from
// that file. A copy npm put there is reinstalled at @latest into the same prefix
// (a second copy somewhere else would leave the old one first on PATH). Claude's
// native installer has its own `claude update`, and xAI's installer (~/.grok/bin)
// its `grok update`; each also installs a named version, which is how a release
// that will not start is rolled back (run with the PREVIOUS binary, still on
// disk, since the new one may not start). Homebrew and anything else is updated
// the way it was installed, which the owner does on the machine: the agent runs
// nothing it cannot name from this file.
const SELF_UPDATE = {
  claude: { args: ['update'], back: (v) => ['install', v, '--force'] },
  grok: { args: ['update'], back: (v) => ['update', '--version', v] },
};
// OpenAI's own installer keeps each release in its own folder under
// packages/standalone and points `current` at one. `codex update` adds the new
// folder and moves the link, so going back is moving the link (fileBackup).
// npm must never be pointed at this copy: `npm install -g` silently takes over
// its ~/.local/bin/codex link.
const CODEX_STANDALONE = /^(.*[\\/]packages[\\/]standalone)[\\/]releases[\\/][^\\/]+[\\/]/;
const NAMES = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' };
const nameOf = (engine) => NAMES[engine] || engine;

// The npm GLOBAL prefix that owns `exe` for `pkg`, or null. POSIX: the bin is a
// link into <prefix>/lib/node_modules/<pkg>. Windows: <prefix>\claude.cmd sits
// beside <prefix>\node_modules\<pkg>. Any other node_modules (pnpm, Bun, Yarn, a
// project folder) is not npm's: `npm install -g --prefix` there would make a
// second copy nothing runs and call it an update.
function npmOwner(exe, pkg, { platform = process.platform, realpath = (f) => fs.realpathSync(f), isDir = isDirectory } = {}) {
  if (platform === 'win32') {
    const dir = path.win32.dirname(exe);
    return isDir(path.win32.join(dir, 'node_modules', ...pkg.split('/'))) ? { prefix: dir } : null;
  }
  let real;
  try { real = realpath(exe); } catch { return null; }
  const at = real.indexOf(`/lib/node_modules/${pkg}/`);
  // pnpm and Bun keep a store of their own, which can sit under a lib folder.
  return at < 0 || OTHER_MANAGERS.some((m) => m.at.test(real)) ? null : { prefix: real.slice(0, at) || '/' };
}

// Copies another package manager owns, and the line that updates each.
const OTHER_MANAGERS = [
  { at: /[\\/]\.pnpm[\\/]|[\\/]pnpm[\\/](global[\\/]|[^\\/]+$)/i, command: (pkg) => `pnpm add -g ${pkg}@latest` },
  { at: /[\\/]\.bun[\\/]/i, command: (pkg) => `bun add -g ${pkg}@latest` },
  { at: /[\\/](\.config[\\/]yarn|\.yarn|Yarn[\\/]Data)[\\/]/i, command: (pkg) => `yarn global add ${pkg}@latest` },
];

function isDirectory(d) { try { return fs.statSync(d).isDirectory(); } catch { return false; } }

// What an update of `engine` at `exe` would run: { kind: 'npm', prefix } |
// { kind: 'self', args, back, real, root? } | { kind: 'manual', command, error }.
// `real` is the file behind the launcher now, the binary a roll back runs.
function updatePlan(engine, exe, opts = {}) {
  const pkg = PACKAGES[engine];
  if (!pkg) return { kind: 'manual', command: null, error: `Termdeck cannot update ${engine} from the dashboard.` };
  const owner = exe ? npmOwner(exe, pkg, opts) : null;
  if (owner) return { kind: 'npm', prefix: owner.prefix };
  let real = exe || '';
  try { real = (opts.realpath || ((f) => fs.realpathSync(f)))(exe); } catch {}
  const brew = /[\\/]Cellar[\\/]([^\\/]+)[\\/]/.exec(real) || /[\\/]Caskroom[\\/]([^\\/]+)[\\/]/.exec(real);
  const standalone = engine === 'codex' ? CODEX_STANDALONE.exec(real) : null;
  if (standalone) return { kind: 'self', args: ['update'], back: null, real, root: standalone[1] };
  const other = brew ? null : OTHER_MANAGERS.find((m) => m.at.test(real) || m.at.test(exe || ''));
  if (!brew && !other && SELF_UPDATE[engine]) return { kind: 'self', args: SELF_UPDATE[engine].args, back: SELF_UPDATE[engine].back, real };
  const command = brew ? `brew upgrade ${brew[1]}` : other ? other.command(pkg) : `npm install -g ${pkg}@latest`;
  return { kind: 'manual', command, error: `This ${nameOf(engine)} was not installed with npm, so it is updated the way it was installed. On the machine, run: ${command}` };
}

// A version this file may hand back to npm: digits and a plain pre-release tag,
// nothing a shell or npm could read as anything else.
const SAFE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?$/;
function versionOf(line) {
  const m = /(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?)/.exec(String(line || ''));
  return m && SAFE_VERSION.test(m[1]) ? m[1] : null;
}

// ── What keeps an update from breaking the machine ───────────────────────────
// 1. Trial: an npm release is first installed into a folder of its own and
//    started there. A release with no build for this processor (npm skips a
//    missing optional package without an error), one that needs a newer system,
//    a full disk or a dropped download all end here, with the working copy
//    untouched. Only the exact version that started is then installed for real.
// 2. Backup: everything the update can replace is copied aside first, so going
//    back needs no network and no registry.
// 3. Journal: written before the first file moves and removed after the verdict.
//    An agent, npm or machine that died in between is put right at the next start
//    (recover).
const SPARE_BYTES = 200 * 1024 * 1024;
const PROBE_MS = 60 * 1000; // a first start can sit behind a virus scan
const fsp = fs.promises;
const rmrf = (f) => fsp.rm(f, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
const mb = (n) => `${Math.ceil(n / 1024 / 1024)} MB`;

async function sizeOf(f) {
  let st;
  try { st = await fsp.lstat(f); } catch { return 0; }
  if (!st.isDirectory()) return st.isFile() ? st.size : 0;
  let n = 0;
  for (const e of await fsp.readdir(f).catch(() => [])) n += await sizeOf(path.join(f, e));
  return n;
}

// Free bytes where `f` is or will be; null when this Node cannot say.
async function freeAt(f) {
  if (!fsp.statfs) return null;
  for (let d = f; ; d = path.dirname(d)) {
    try { const s = await fsp.statfs(d); return s.bavail * s.bsize; } catch { if (path.dirname(d) === d) return null; }
  }
}

// Grok's npm package also installs outside its own folder: its postinstall puts
// the program in $GROK_HOME/bin and edits config.toml. `npm update` of it is
// therefore tried with a GROK_HOME of the trial's own, and backed up here too.
const grokHome = (home) => process.env.GROK_HOME || path.join(home, '.grok');
function grokPaths(home, platform) {
  const dir = path.join(grokHome(home), 'bin');
  const ext = platform === 'win32' ? '.exe' : '';
  const out = [path.join(grokHome(home), 'config.toml')];
  for (const n of ['grok', 'gork']) {
    const f = path.join(dir, n + ext);
    try { out.push(path.resolve(dir, fs.readlinkSync(f))); } catch {}
    out.push(f);
  }
  return [...new Set(out)];
}

const packageDir = (prefix, pkg, platform) => path.join(prefix, ...(platform === 'win32' ? [] : ['lib']), 'node_modules', ...pkg.split('/'));
const binOf = (prefix, name, platform) => (platform === 'win32' ? path.join(prefix, `${name}.cmd`) : path.join(prefix, 'bin', name));

// What an npm install of `engine` into `prefix` can replace.
function npmPaths(engine, prefix, home, platform) {
  const out = [packageDir(prefix, PACKAGES[engine], platform)];
  for (const n of engine === 'grok' ? ['grok', 'gork'] : [engine]) {
    out.push(...(platform === 'win32' ? ['', '.cmd', '.ps1'].map((x) => path.join(prefix, n + x)) : [path.join(prefix, 'bin', n)]));
  }
  return engine === 'grok' ? [...out, ...grokPaths(home, platform)] : out;
}

// What a CLI's own updater can replace. The release folders themselves are left
// out: each updater adds a new one and keeps the one before it.
function selfPaths(engine, exe, plan, home, platform) {
  const out = engine === 'grok' ? grokPaths(home, platform) : [];
  if (plan.root) out.push(...['current', 'selection-history', 'auto-update-version'].map((f) => path.join(plan.root, f)));
  // On Windows Codex's launcher is inside the release folder.
  let link = false;
  try { link = fs.lstatSync(exe).isSymbolicLink(); } catch {}
  if (exe && (link || !plan.root)) out.push(exe);
  return [...new Set(out)];
}

// Copies each path into `dir` and says what it was: a link, a file, a folder, or
// nothing (which goes back to being nothing).
async function backUp(paths, dir) {
  await fsp.mkdir(dir, { recursive: true });
  const entries = [];
  for (const [i, at] of paths.entries()) {
    let st = null;
    try { st = await fsp.lstat(at); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
    const copy = path.join(dir, String(i));
    if (!st) entries.push({ at, was: 'none' });
    else if (st.isSymbolicLink()) entries.push({ at, was: 'link', to: await fsp.readlink(at) });
    else {
      await fsp.cp(at, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE });
      entries.push({ at, was: st.isDirectory() ? 'dir' : 'file', copy });
    }
  }
  return entries;
}

async function sameAs(e) {
  let st = null;
  try { st = await fsp.lstat(e.at); } catch {}
  if (e.was === 'none') return !st;
  if (e.was === 'link') return !!st && st.isSymbolicLink() && (await fsp.readlink(e.at).catch(() => null)) === e.to;
  return false;
}

// Puts every path back. The copy is made beside its place first and then swapped
// in by a rename, so a restore that is itself cut short can be run again.
async function putBack(entries) {
  for (const e of entries) {
    if (await sameAs(e)) continue;
    if (e.was === 'none') { await rmrf(e.at); continue; }
    const next = `${e.at}.termdeck-restore`;
    await rmrf(next);
    await fsp.mkdir(path.dirname(e.at), { recursive: true });
    if (e.was === 'link') {
      const dir = isDirectory(path.resolve(path.dirname(e.at), e.to));
      await fsp.symlink(e.to, next, dir ? 'junction' : 'file');
    } else await fsp.cp(e.copy, next, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    // A folder cannot be renamed over, so the old one is moved out first.
    if (e.was === 'dir' || process.platform === 'win32') await rmrf(e.at);
    await fsp.rename(next, e.at);
  }
}

// npm moves the old package to a fixed sibling name (.codex-AbC123xy) while it
// works. One left by an npm that was killed makes every later install fail with
// ENOTEMPTY, so it goes before an install and after a recovery.
async function clearNpmLeftovers(dir) {
  const parent = path.dirname(dir);
  const name = path.basename(dir);
  for (const n of await fsp.readdir(parent).catch(() => [])) {
    if (n.startsWith(`.${name}-`) && /^[A-Za-z0-9_]{8}$/.test(n.slice(name.length + 2))) await rmrf(path.join(parent, n)).catch(() => {});
  }
}

// The --version line of a program, asked twice before "does not start" is believed.
async function probeVersion(exe, { env = process.env, timeoutMs = PROBE_MS } = {}) {
  const once = () => new Promise((resolve) => {
    const win = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    execFile(win ? `"${exe}"` : exe, ['--version'], { env, timeout: timeoutMs, windowsHide: true, ...(win ? { shell: true } : {}) }, (err, out) => {
      resolve(err ? null : (String(out || '').trim().split('\n')[0] || '').slice(0, 80) || null);
    });
  });
  return (await once()) || once();
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Ends npm and whatever it started; killing npm alone leaves an install script
// writing into the folder a restore is about to use.
function killTree(child, platform) {
  try {
    if (child.pid && platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    else if (child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill();
  } catch { try { child.kill('SIGKILL'); } catch {} }
}

// `verify(engine)` resolves the CLI's --version line after an install or update,
// asked of the copy the agent would run, or null when it does not start. Without
// one, an update is taken at npm's word. `probe(exe, { env })` is the same question
// for the trial copy.
// `beforeUpdate(engine)` runs (awaited) before an update touches the files, and
// again before its one retry: the agent stops its own idle copy of the CLI there,
// since Windows will not replace a program that is running.
function createInstaller({ spawnFn = spawn, npm = npmCommand, shim = null, onInstalled = () => {}, verify = null, beforeUpdate = null, probe = probeVersion, log = () => {}, work = path.join(process.env.TERMDECK_HOME || path.join(os.homedir(), '.termdeck'), 'cli-update'), timeoutMs = TIMEOUT_MS, home = os.homedir(), platform = process.platform, waitPollMs = WAIT_POLL_MS, waitMaxMs = WAIT_MAX_MS, retryMs = RETRY_MS, recoverPollMs = 1000 } = {}) {
  let current = null; // { engine, child, startedAt, tail }
  let waiting = null; // { engine, startedAt, timer }: an update that starts when its chat ends
  let last = null;    // { engine, action, ok, error, finishedAt, prefix, version, rolledBack }

  function run(engine, args, done, file0 = null, env = null) {
    const exe = file0 || npm();
    let file = exe;
    let argv = args;
    let opts = { stdio: ['ignore', 'pipe', 'pipe'], detached: platform !== 'win32', env: { ...process.env, npm_config_yes: 'true', npm_config_fund: 'false', npm_config_audit: 'false', CODEX_NON_INTERACTIVE: '1', ...env } };
    if (platform === 'win32' && /\.(cmd|bat)$/i.test(exe) && shim) {
      const s = shim(exe, args);
      file = s.file;
      argv = s.args;
      opts = { ...opts, windowsVerbatimArguments: s.verbatim, windowsHide: true };
    }
    let child;
    try { child = spawnFn(file, argv, opts); } catch (e) { return done({ ok: false, text: e.message, code: e.code }); }
    current.child = child;
    // Best effort: the copies are in the journal already, and an error here would
    // start a restore while this npm is still writing.
    if (current.journal) { try { saveJournal({ ...current.journal, pid: child.pid || null }); } catch {} }
    let text = '';
    const take = (d) => {
      text = (text + d).slice(-TAIL);
      current.tail = text;
    };
    if (child.stdout) child.stdout.on('data', take);
    if (child.stderr) child.stderr.on('data', take);
    const timer = setTimeout(() => {
      take('\nTimed out after 10 minutes.');
      killTree(child, platform);
      const t = setTimeout(() => end({ ok: false, text, code: null }), 10_000);
      if (t.unref) t.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();
    let settled = false;
    const end = (r) => { if (settled) return; settled = true; clearTimeout(timer); done(r); };
    child.on('error', (e) => end({ ok: false, text: `${text}\n${e.message}`, code: e.code }));
    child.on('exit', (code) => end({ ok: code === 0, text, code }));
  }

  // The journal: what is being replaced and where its copy is. While it exists an
  // update has touched, or is about to touch, the working CLI.
  const journalFile = path.join(work, 'journal.json');
  function saveJournal(j) {
    if (current) current.journal = j;
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(`${journalFile}.tmp`, JSON.stringify(j));
    fs.renameSync(`${journalFile}.tmp`, journalFile);
  }
  function readJournal() {
    try {
      const j = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
      return j && PACKAGES[j.engine] && Array.isArray(j.entries) ? j : null;
    } catch { return null; }
  }
  // Copies `paths` aside and adds them to the journal. Throws when it cannot, and
  // then nothing may be replaced.
  async function protect(engine, paths, was) {
    const had = (current.journal && current.journal.entries) || [];
    const fresh = paths.filter((f) => !had.some((e) => e.at === f));
    const entries = await backUp(fresh, path.join(work, 'backup', String(had.length)));
    saveJournal({ engine, before: was, pid: null, entries: [...had, ...entries] });
  }
  // The journal goes first: without it the copies are only leftovers.
  async function clean() {
    try { await fsp.rm(journalFile, { force: true }); await rmrf(work); } catch (e) { log(`Could not clear ${work}: ${e.message}`); }
  }

  const whyOf = (engine, r) => {
    const why = String(r.text || '').trim().split('\n').filter(Boolean).slice(-6).join('\n');
    return r.code === 'ENOENT' ? 'npm was not found on this machine. Install Node.js (it includes npm), then try again.' : (heldOpen(r.text) ? `Another program on this machine is running ${nameOf(engine)} and holding its files (a ${nameOf(engine)} window in a terminal or an editor, say). Close it, then press Update again.` : (why || `exited with code ${r.code}`));
  };

  function finish(engine, r, prefix, extra = {}) {
    const action = current ? current.action : 'install';
    last = {
      engine,
      action,
      ok: r.ok,
      error: r.ok ? null : (extra.error || whyOf(engine, r)),
      finishedAt: Date.now(),
      prefix: prefix || null,
      version: extra.version || null,
      rolledBack: !!extra.rolledBack,
    };
    current = null;
    // An update that ran at all may have moved files, so the caches are dropped
    // whatever the verdict.
    if (r.ok || action === 'update') { try { onInstalled(engine, action); } catch {} }
  }

  const ask = async (engine) => {
    if (!verify) return undefined;
    try { return await verify(engine); } catch { return null; }
  };

  // `keep`: the old files could not be put back, so their copies stay for the next
  // try (the next update, or the agent's next start).
  const done = async (engine, r, prefix, extra = {}) => { if (!extra.keep) await clean(); finish(engine, r, prefix, extra); };
  const untouched = (engine, error) => done(engine, { ok: false, text: '' }, null, { error: `${error}\nNothing was changed: the ${nameOf(engine)} that was there is still in place.` });
  const runP = (engine, args, file, env) => new Promise((res) => run(engine, args, res, file, env));

  // After the real files were replaced: does the CLI still start? If not, what was
  // there goes back: from the copy on this disk, else (npm, or the previous binary
  // of a self-updating CLI) by installing that version again. The machine is never
  // left without a working CLI because of a release that will not run on it.
  // `want` is the --version line the trial copy gave.
  async function settleUpdate(engine, r, plan, prefix, before, want = null) {
    const now = await ask(engine);
    if (now === undefined) return done(engine, r, prefix); // no verifier: npm's word
    if (now) {
      if (r.ok && want && now !== want) return done(engine, { ok: false, text: '' }, prefix, { version: now, error: `The new release was installed in ${prefix}, but this machine still runs ${now} from another place. Check which ${engine} comes first on its PATH. The version that was there still works.` });
      if (r.ok) return done(engine, r, prefix, { version: now });
      return done(engine, r, prefix, { error: `${whyOf(engine, r)}\nThe version that was there still works.` });
    }
    const label = before ? `${nameOf(engine)} v${before}` : `the ${nameOf(engine)} that was there`;
    const entries = (current.journal && current.journal.entries) || [];
    let failed = '';
    try {
      await clear(engine);
      await putBack(entries);
      const again = await ask(engine);
      if (again) return done(engine, { ok: false, text: '' }, prefix, { rolledBack: true, version: again, error: `The ${r.ok ? 'new release did not start on this machine' : 'update did not finish'}, so ${label} was put back. Your chats are unaffected.` });
    } catch (e) { failed = e.message; }
    const oldBin = plan.kind === 'self' && plan.real && isFile(plan.real) ? plan.real : null;
    const by = plan.kind === 'npm'
      ? { file: null, args: ['install', '-g', '--include=optional', '--prefix', plan.prefix, `${PACKAGES[engine]}@${before}`], hand: `npm install -g ${PACKAGES[engine]}@${before}` }
      : oldBin && plan.back ? { file: oldBin, args: plan.back(before), hand: `${oldBin} ${plan.back(before).join(' ')}` } : null;
    if (!before || !by) {
      const hand = engine === 'claude' ? 'claude doctor' : plan.root ? 'codex doctor' : `npm install -g ${PACKAGES[engine]}`;
      return done(engine, { ok: false, text: '' }, prefix, { error: `${nameOf(engine)} does not start after the update.${failed ? ` Putting the old files back failed: ${failed}.` : ''} Run ${hand} on the machine.`, keep: !!failed });
    }
    current.tail = '';
    const back = await runP(engine, by.args, by.file);
    const again = back.ok ? await ask(engine) : null;
    if (again) return done(engine, { ok: false, text: '' }, prefix, { rolledBack: true, version: again, error: `The new release did not start on this machine, so ${label} was put back. Your chats are unaffected.` });
    return done(engine, { ok: false, text: '' }, prefix, { error: `The new release did not start, and putting ${label} back failed: ${failed || whyOf(engine, back)}\nRun ${by.hand} on the machine.`, keep: !!failed });
  }

  // Installs the newest release into a folder of its own and starts it there.
  // { version, line } when it runs on this machine, else { error }.
  async function tryOut(engine, prefix) {
    const stage = path.join(work, 'trial');
    await rmrf(stage);
    await fsp.mkdir(platform === 'win32' ? stage : path.join(stage, 'lib'), { recursive: true });
    // Three copies of it exist for a moment: the trial, the backup, and npm's own.
    const size = await sizeOf(packageDir(prefix, PACKAGES[engine], platform));
    for (const [at, need] of [[stage, size * 3 + SPARE_BYTES], [prefix, size + SPARE_BYTES]]) {
      const free = await freeAt(at);
      if (free != null && free < need) return { error: `Not enough free disk space to update ${nameOf(engine)} safely: about ${mb(need)} is needed and ${mb(free)} is free.` };
    }
    const env = { GROK_HOME: path.join(stage, 'grok-home') };
    const r = await runP(engine, ['install', '-g', '--include=optional', '--prefix', stage, `${PACKAGES[engine]}@latest`], null, env);
    if (!r.ok) return { error: whyOf(engine, r) };
    let version = null;
    try { version = versionOf(JSON.parse(await fsp.readFile(path.join(packageDir(stage, PACKAGES[engine], platform), 'package.json'), 'utf8')).version); } catch {}
    if (!version) return { error: 'npm did not install the new release as expected.' };
    const line = await probe(binOf(stage, engine, platform), { env: { ...process.env, ...env } });
    if (!line) return { error: `${nameOf(engine)} v${version} was downloaded and tried, but it does not start on this machine (${platform} ${process.arch}). Its build for this machine may be missing or not published yet. Try again later.` };
    await rmrf(stage);
    return { version, line };
  }

  // Updates the copy at `exe` (updatePlan). Throws MANUAL_UPDATE, with the
  // command for the machine, when that copy is not one the agent can update.
  // Removing what is not there succeeds, and a removal that fails is not the
  // verdict: what follows says whether it worked. The ~/.local prefix is where a
  // permission-denied install of it went.
  function removeReplaced(engine, then) {
    const old = REPLACES[engine] || [];
    if (!old.length) return then();
    run(engine, ['uninstall', '-g', ...old], () => {
      if (platform === 'win32') return then();
      run(engine, ['uninstall', '-g', '--prefix', path.join(home, '.local'), ...old], () => then());
    });
  }

  const heldOpen = (text) => busyFile(text) || (platform === 'win32' && permissionDenied(text));
  const clear = async (engine) => {
    if (!beforeUpdate) return;
    try { await beforeUpdate(engine); } catch {}
  };

  // `before` is the version line the CLI gave before the update (the roll back
  // target). Only a plain version from it is ever handed to npm.
  // Asking twice is one update: a second ask for the engine being updated (or
  // waiting to be) joins it. `holdWhile()` is true while a chat on that CLI is
  // running; the update then waits for it and starts by itself.
  function update(engine, exe, { before = null, holdWhile = null } = {}) {
    if (!PACKAGES[engine]) throw Object.assign(new Error(`Unknown engine: ${engine}`), { code: 'BAD_ENGINE' });
    if (current && current.engine === engine && current.action === 'update') return { started: true, engine, action: 'update', joined: true };
    if (waiting && waiting.engine === engine) return { started: true, engine, action: 'update', joined: true, waiting: 'chat' };
    if (current) throw Object.assign(new Error(`${nameOf(current.engine)} is being ${current.action === 'update' ? 'updated' : 'installed'} on this machine. ${nameOf(engine)} can be updated when that finishes.`), { code: 'BUSY' });
    if (waiting) throw Object.assign(new Error(`${nameOf(waiting.engine)} is waiting to update on this machine. ${nameOf(engine)} can be updated when that finishes.`), { code: 'BUSY' });
    const plan = updatePlan(engine, exe, { platform });
    if (plan.kind === 'manual') throw Object.assign(new Error(plan.error), { code: 'MANUAL_UPDATE' });
    const held = () => { try { return !!(holdWhile && holdWhile()); } catch { return false; } };
    if (!held()) return begin(engine, exe, plan, before);
    const startedAt = Date.now();
    last = null;
    const timer = setInterval(() => {
      if (current) return; // an install of another CLI: after it
      if (held()) {
        if (Date.now() - startedAt < waitMaxMs) return;
        clearInterval(timer);
        waiting = null;
        last = { engine, action: 'update', ok: false, error: `A ${nameOf(engine)} chat was running the whole time, so the update did not start. Press Update again when it finishes.`, finishedAt: Date.now(), prefix: null, version: null, rolledBack: false };
        return;
      }
      clearInterval(timer);
      waiting = null;
      begin(engine, exe, plan, before);
    }, waitPollMs);
    if (timer.unref) timer.unref();
    waiting = { engine, startedAt, timer };
    return { started: true, engine, action: 'update', waiting: 'chat' };
  }

  function begin(engine, exe, plan, before) {
    current = { engine, action: 'update', child: null, startedAt: Date.now(), tail: '', journal: null };
    last = null;
    carryOut(engine, exe, plan, versionOf(before)).catch((e) => {
      // Nothing above is expected to throw. With a journal the files may have
      // moved, so the CLI is asked, and put back if it does not answer.
      const r = { ok: false, text: e.message };
      if (!current.journal) return untouched(engine, e.message);
      return settleUpdate(engine, r, plan, null, versionOf(before));
    }).catch((e) => finish(engine, { ok: false, text: e.message }));
    return { started: true, engine, action: 'update' };
  }

  async function carryOut(engine, exe, plan, was) {
    // Copies from an update that could not be undone are the only good ones.
    const left = readJournal();
    if (left && !(await ask(left.engine))) {
      try { await putBack(left.entries); } catch (e) { return finish(engine, { ok: false, text: `The files of an earlier ${nameOf(left.engine)} update could not be put back, so nothing was updated: ${e.message}. They are kept in ${work}.` }); }
    }
    await clean();
    let trial = null;
    if (plan.kind === 'npm') {
      trial = await tryOut(engine, plan.prefix);
      if (trial.error) return untouched(engine, trial.error);
      current.tail = '';
    }
    await clear(engine);
    try {
      await protect(engine, plan.kind === 'npm' ? npmPaths(engine, plan.prefix, home, platform) : selfPaths(engine, exe, plan, home, platform), was);
    } catch (e) { return untouched(engine, `The current ${nameOf(engine)} could not be copied aside first: ${e.message}.`); }
    // As for an install: a package that owns the same command (the community
    // grok-cli) makes npm refuse to link the new one, and Grok's own updater
    // installs through npm too (seen on a real machine: EEXIST ~/.local/bin/grok).
    await new Promise((res) => removeReplaced(engine, res));

    const into = async (prefix) => {
      await clearNpmLeftovers(packageDir(prefix, PACKAGES[engine], platform));
      return runP(engine, ['install', '-g', '--include=optional', '--prefix', prefix, `${PACKAGES[engine]}@${trial.version}`]);
    };
    let prefix = plan.kind === 'npm' ? plan.prefix : null;
    const go = async () => {
      if (plan.kind === 'self') return runP(engine, plan.args, exe); // a .cmd goes through the shim in run()
      const r = await into(plan.prefix);
      if (r.ok || platform === 'win32' || !permissionDenied(r.text)) return r;
      // A prefix this user cannot write (a distro Node under /usr): the new copy
      // goes to ~/.local, whose bin the resolver reads before PATH.
      prefix = path.join(home, '.local');
      await protect(engine, npmPaths(engine, prefix, home, platform), was);
      current.tail = '';
      return into(prefix);
    };
    let r = await go();
    // Files held open (Windows): the agent's own copy may have started again
    // meanwhile, so it is stopped once more and the update runs a second time.
    if (!r.ok && heldOpen(r.text)) {
      current.tail = '';
      await clear(engine);
      await new Promise((res) => setTimeout(res, retryMs));
      r = await go();
    }
    return settleUpdate(engine, r, plan, prefix, was, trial && trial.line);
  }

  // Once, when the agent starts: an update the last run never finished. The CLI is
  // asked first; only one that does not start is put back from its copy. Held as
  // an update in progress, so no chat starts on it meanwhile.
  async function recover() {
    if (current) return false;
    const j = readJournal();
    if (!j) return false; // a trial left behind is cleared by the next update
    const engine = j.engine;
    current = { engine, action: 'update', child: null, startedAt: Date.now(), tail: '', journal: j };
    try {
      // An npm that outlived the agent is left to finish. Bounded: the number may
      // belong to another program by now.
      for (let i = 0; i < 120 && j.pid && alive(j.pid); i += 1) await new Promise((res) => setTimeout(res, recoverPollMs));
      const now = await ask(engine);
      if (now) {
        log(`The ${nameOf(engine)} update was cut short, and ${now} starts, so it is kept.`);
        await done(engine, { ok: true, text: '' }, null, { version: now });
        return true;
      }
      for (const e of j.entries) if (e.was === 'dir') await clearNpmLeftovers(e.at);
      await putBack(j.entries);
      const again = await ask(engine);
      log(again ? `The ${nameOf(engine)} update was cut short and left it not starting, so ${again} was put back.` : `The ${nameOf(engine)} update was cut short. Its old files are back, but it does not start.`);
      await done(engine, { ok: false, text: '' }, null, { rolledBack: !!again, version: again, error: again ? `The update was cut short (the machine or its agent stopped), so ${again} was put back. Press Update to try again.` : `The update was cut short and ${nameOf(engine)} does not start. Reinstall it on the machine.` });
    } catch (e) {
      // The journal stays, so the next start tries again.
      log(`Could not put ${nameOf(engine)} back after an update that was cut short: ${e.message}`);
      finish(engine, { ok: false, text: `The update was cut short and the old files could not be put back: ${e.message}` });
    }
    return true;
  }

  // The engine being installed or updated right now, or null. A chat does not
  // start on a CLI whose files are being replaced.
  const busyWith = () => (current ? current.engine : null);

  function start(engine) {
    const pkg = PACKAGES[engine];
    if (!pkg) throw Object.assign(new Error(`Unknown engine: ${engine}`), { code: 'BAD_ENGINE' });
    if (current && current.engine === engine && current.action === 'install') return { started: true, engine, joined: true };
    if (current) throw Object.assign(new Error(`${nameOf(current.engine)} is being ${current.action === 'update' ? 'updated' : 'installed'} on this machine. Try again when that finishes.`), { code: 'BUSY' });
    current = { engine, action: 'install', child: null, startedAt: Date.now(), tail: '' };
    last = null;
    // npm says nothing when a package's program for this processor is missing, so
    // an install is only called done once the CLI starts.
    const settle = async (r, prefix) => {
      const now = r.ok ? await ask(engine) : undefined;
      if (now !== null) return finish(engine, r, prefix, { version: now || null });
      return finish(engine, { ok: false, text: '' }, prefix, { error: `npm finished, but ${nameOf(engine)} does not start on this machine (${platform} ${process.arch}). Run ${engine} --version there to see why.` });
    };
    const install = () => run(engine, ['install', '-g', '--include=optional', pkg], (r) => {
      if (r.ok || platform === 'win32' || !permissionDenied(r.text)) return settle(r);
      const prefix = path.join(home, '.local');
      current.tail = '';
      run(engine, ['install', '-g', '--include=optional', '--prefix', prefix, pkg], (r2) => settle(r2, prefix));
    });
    removeReplaced(engine, install);
    return { started: true, engine };
  }

  function status() {
    if (current) return { inProgress: true, engine: current.engine, action: current.action, startedAt: current.startedAt, tail: current.tail.slice(-800) };
    if (waiting) return { inProgress: true, engine: waiting.engine, action: 'update', waiting: 'chat', startedAt: waiting.startedAt, tail: '' };
    return { inProgress: false, ...(last ? { engine: last.engine, action: last.action, result: { ok: last.ok, error: last.error, prefix: last.prefix, version: last.version, rolledBack: last.rolledBack } } : {}) };
  }

  return { start, update, status, busyWith, recover };
}

// Windows will not replace a program that is running (a Codex app-server, say).
const busyFile = (text) => /\bEBUSY\b|resource busy or locked/i.test(String(text || ''));

module.exports = { nameOf, PACKAGES, REPLACES, binDirs, widenPath, usableDirs, shellDirs, createFinder, createInstaller, updatePlan, npmOwner, versionOf, probeVersion };
