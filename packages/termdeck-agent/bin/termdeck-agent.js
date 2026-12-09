#!/usr/bin/env node
'use strict';

// The npm front door for the Termdeck agent: `npx termdeck-agent install --token agt_...`.
//
// The published package carries the agent itself (agent/, every file the master serves
// plus its signed release manifest) and the lifecycle scripts (install/: install.sh,
// install.ps1, heal.*, uninstall.*), all copied from the public repo by build.mjs and
// published from GitHub Actions with npm provenance. So installing from npm downloads
// no code from termdeck.io: the scripts run with TERMDECK_AGENT_SOURCE pointing here
// and copy the agent from agent/. Before that, this file checks every bundled agent
// file against agent/update-signature.json under the release key pinned in
// agent/update-signature.js, the same check the agent runs on its own updates.
//
// The scripts are the same files the dashboard's one-liner fetches; a second install
// path here would drift from their years of supervisor, lingering and UAC fixes. So
// this file only parses flags, validates the values it hands on, and reports status.
//
// An unbuilt package (a repo checkout, no agent/ yet) falls back to fetching the
// scripts from the master, which is what every version before 1.1 did.
//
// No dependencies, Node 18+ (global fetch), CommonJS so it runs under any npx.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const VERSION = require('../package.json').version;
const DEFAULT_MASTER = 'https://termdeck.io';
// randomToken('agt_') in lib/cloud/tokens.js: the prefix plus base64url. Checked here
// because install.ps1 re-splices the token into a quoted command for its elevated
// relaunch, and anything outside this alphabet could break out of that string.
const TOKEN_RE = /^agt_[A-Za-z0-9_-]{16,}$/;

const HELP = `termdeck-agent ${VERSION}: connect this machine to Termdeck (https://termdeck.io)

Usage:
  termdeck-agent install --token agt_...   Install the agent and keep it running
  termdeck-agent status                    Is the agent installed and running here?
  termdeck-agent logs [--lines N]          Print the end of the agent log
  termdeck-agent repair                    Reinstall, reusing the token on this machine
  termdeck-agent uninstall                 Stop the agent and remove it

Options:
  --token agt_...   Machine token from Settings, Machines & accounts, Add machine.
                    TERMDECK_AGENT_TOKEN in the environment works too.
  --yes             Skip the "read the source first?" prompt
  --master URL      Termdeck server (default ${DEFAULT_MASTER})
  -v, --version     Print this CLI's version
  -h, --help        Print this help

Docs: https://termdeck.io/docs/install`;

function fail(msg) {
  process.stderr.write(`termdeck-agent: ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { cmd: null, flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') out.flags.help = true;
    else if (a === '-v' || a === '--version') out.flags.version = true;
    else if (a === '--yes' || a === '-y') out.flags.yes = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (!['token', 'master', 'lines'].includes(key)) fail(`unknown option ${a}. Run termdeck-agent --help.`);
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (val == null || val === '') fail(`${a} needs a value.`);
      out.flags[key] = val;
    } else if (!out.cmd) out.cmd = a;
    else fail(`unexpected argument ${a}. Run termdeck-agent --help.`);
  }
  return out;
}

// Normalised to the URL's origin, so the value spliced into the PowerShell command can
// only be scheme://host[:port] and never carries a quote or a path.
function masterOrigin(raw) {
  let u;
  try { u = new URL(raw); } catch { fail(`--master is not a URL: ${raw}`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') fail(`--master must be http(s): ${raw}`);
  return u.origin;
}

// Where the agent keeps its state. Mirrors agent/log.js: TERMDECK_HOME on macOS and
// Linux, always %USERPROFILE%\.termdeck on Windows.
function homeDir() {
  if (process.platform !== 'win32' && process.env.TERMDECK_HOME) return process.env.TERMDECK_HOME;
  return path.join(os.homedir(), '.termdeck');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const PKG_ROOT = path.join(__dirname, '..');
const BUNDLE = path.join(PKG_ROOT, 'agent');
const bundled = () => fs.existsSync(path.join(BUNDLE, 'manifest.json'));

// Every bundled agent file has to match the signed release, and the release has to name
// exactly the files the install script will copy. Returns the agent version.
function verifyBundle() {
  const sig = require(path.join(BUNDLE, 'update-signature.js'));
  const manifest = readJson(path.join(BUNDLE, 'manifest.json'));
  const signed = readJson(path.join(BUNDLE, 'update-signature.json'));
  let release;
  try { release = sig.verifySigned(signed); } catch (e) { fail(`this package's agent is not a signed Termdeck release: ${e.message}. Reinstall with npx termdeck-agent@latest.`); }
  if (!Array.isArray(manifest)) fail('agent/manifest.json is missing or not a list. Reinstall with npx termdeck-agent@latest.');
  const want = Object.keys(release.files).sort().join(',');
  if ([...manifest].sort().join(',') !== want) fail('agent/manifest.json does not list the files the release signed.');
  for (const name of manifest) {
    let body;
    try { body = fs.readFileSync(path.join(BUNDLE, name)); } catch { fail(`agent/${name} is missing from this package.`); }
    try { sig.checkBody(release.files, name, body); } catch (e) { fail(`refusing to install: ${e.message}.`); }
  }
  const pkg = readJson(path.join(BUNDLE, 'package.json'));
  if (!pkg || pkg.version !== release.version) fail('agent/package.json does not carry the signed version.');
  return release.version;
}

// Runs a lifecycle script from this package (or, unbuilt, from the master) exactly as
// the docs' one-liner would, with this process's exit code following the script's.
async function runScript(name, master, env, masterGiven) {
  if (bundled()) {
    const version = verifyBundle();
    if (name === 'install') console.log(`termdeck-agent: installing agent ${version}, checked against its release signature.`);
    env.TERMDECK_AGENT_SOURCE = PKG_ROOT;
    if (masterGiven) env.TERMDECK_MASTER_URL = master;
    else delete env.TERMDECK_MASTER_URL;
    const file = path.join(PKG_ROOT, 'install', `${name}.${process.platform === 'win32' ? 'ps1' : 'sh'}`);
    if (!fs.existsSync(file)) fail(`${file} is missing from this package. Reinstall with npx termdeck-agent@latest.`);
    if (process.platform === 'win32') {
      // Get-Content | iex, not -File: the scripts are written to run under iex (they
      // throw rather than exit), and it keeps a Restricted execution policy out of it.
      const q = file.replace(/'/g, "''");
      const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Get-Content -Raw -Encoding UTF8 '${q}' | iex`], { stdio: 'inherit', env });
      return waitFor(child);
    }
    return waitFor(spawn('sh', [file], { stdio: 'inherit', env }));
  }
  if (process.platform === 'win32') {
    const cmd = `iwr '${master}/${name}.ps1' -UseBasicParsing | iex`;
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { stdio: 'inherit', env });
    return waitFor(child);
  }
  // Fetched here rather than through `curl | sh` so an unreachable master is one clear
  // line, not a shell parse error. The script still reads its prompts from /dev/tty,
  // exactly as it does under curl.
  const url = `${master}/${name}.sh`;
  let script;
  try {
    const res = await fetch(url);
    if (!res.ok) fail(`${url} answered HTTP ${res.status}.`);
    script = await res.text();
  } catch (e) {
    fail(`could not reach ${master} (${e.cause ? e.cause.code || e.cause.message : e.message}). Check this machine can open ${master} over HTTPS.`);
  }
  const child = spawn('sh', ['-s'], { stdio: ['pipe', 'inherit', 'inherit'], env });
  child.stdin.end(script);
  return waitFor(child);
}

function waitFor(child) {
  return new Promise((resolve) => {
    child.on('error', (e) => fail(`could not start ${child.spawnfile}: ${e.message}`));
    child.on('exit', (code, signal) => resolve(signal ? 1 : code));
  });
}

function status() {
  const home = homeDir();
  const pkg = readJson(path.join(home, 'agent', 'package.json'));
  if (!pkg) {
    console.log(`Agent: not installed (nothing in ${path.join(home, 'agent')})`);
    console.log('Install it with: npx termdeck-agent install --token agt_...');
    return 1;
  }
  const lock = readJson(path.join(home, 'agent.lock'));
  const pid = lock && Number.isInteger(lock.pid) && lock.pid > 0 ? lock.pid : null;
  const running = pid != null && pidAlive(pid);
  const persistence = readJson(path.join(home, 'persistence.json'));
  console.log(`Agent:    installed, version ${pkg.version || 'unknown'}`);
  console.log(`Process:  ${running ? `running (pid ${pid})` : 'not running'}`);
  if (persistence && persistence.mode) console.log(`Service:  ${persistence.mode}`);
  console.log(`Home:     ${home}`);
  console.log(`Log:      ${path.join(home, 'logs', 'agent.log')}`);
  if (!running) console.log('\nThe agent is not running. Try: npx termdeck-agent repair');
  return running ? 0 : 1;
}

function logs(lines) {
  const n = Number(lines || 50);
  if (!Number.isInteger(n) || n < 1) fail(`--lines must be a positive whole number, not ${lines}.`);
  const file = path.join(homeDir(), 'logs', 'agent.log');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { fail(`no agent log at ${file}. Is the agent installed here?`); }
  const all = text.replace(/\n$/, '').split('\n');
  process.stdout.write(all.slice(-n).join('\n') + '\n');
  return 0;
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) { console.log(VERSION); return 0; }
  if (flags.help || !cmd || cmd === 'help') { console.log(HELP); return cmd || flags.help ? 0 : 1; }

  const master = masterOrigin(flags.master || DEFAULT_MASTER);
  const env = { ...process.env };
  if (flags.yes) env.TERMDECK_NO_PROMPT = '1';

  switch (cmd) {
    case 'install': {
      const token = flags.token || process.env.TERMDECK_AGENT_TOKEN;
      if (!token) fail('install needs your machine token: termdeck-agent install --token agt_...\nGet one from Settings, Machines & accounts, Add machine at https://termdeck.io.');
      if (!TOKEN_RE.test(token)) fail('that does not look like a machine token. It starts with agt_ and is copied from the Add machine wizard.');
      env.TERMDECK_AGENT_TOKEN = token;
      return runScript('install', master, env, Boolean(flags.master));
    }
    case 'repair': return runScript('heal', master, env, Boolean(flags.master));
    case 'uninstall': return runScript('uninstall', master, env, Boolean(flags.master));
    case 'status': return status();
    case 'logs': return logs(flags.lines);
    default: fail(`unknown command ${cmd}. Run termdeck-agent --help.`);
  }
}

main().then((code) => process.exit(code || 0), (e) => fail(e.message));
