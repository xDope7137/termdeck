'use strict';

// Engine runs, owned by the machine they run on.
//
// The master used to drive each CLI across the tunnel: it spawned `claude` through
// the 'spawn' capability, read raw stdout over the socket and decided on its own
// what every frame meant. So a dropped link meant parking the child (park.js), and
// every turn-boundary rule had to survive a gap in the middle of the stream it was
// reading. Here the CLI, its protocol and those rules sit on the same box: the
// agent reads stdout itself, turns it into engine events (lib/engine-events.js via
// the adapter, lib/claude-events.js), and keeps a per-run log. The master
// subscribes from a sequence number. A link gap is just a subscriber going away;
// the run carries on and the next subscriber asks for everything after the last
// seq it saw.
//
// A PROCESS can serve more than one run. A turn that ends while its CLI still owns
// background shells keeps the CLI (killing it takes the shells with it), and the
// master may HOLD it as the chat's shell host. From there the CLI starts turns of
// its own when a shell finishes, and a user's follow-up can be submitted into it
// instead of starting a second CLI on the same transcript. Each of those turns is a
// run of its own, and the run before it says so with `run.continued`, so a reader
// follows the chain the same way it reads anything else.
//
// Codex is the other shape. Its CLI is a SERVER (`codex app-server`, JSON-RPC over
// stdio) that holds many threads at once, and the thread lock it takes on a
// rollout is the same whichever client asks, so one machine runs ONE of them for
// every Codex chat, the way Codex Desktop does. A Codex run is one turn on one
// thread of that shared child: its lines are routed to it by threadId, it ends on
// turn/completed, and the child outlives it. Stop interrupts the turn instead of
// killing anything, since the child is serving other chats. lib/codex-events.js is
// its translator; the approval policy stays on the master, which answers every
// approval the run raises.
//
// Codex has two harnesses on that one shape while the native one is proven
// (docs/codex-native.md). The NATIVE one (agent/codex-harness.js, the default)
// drives the same shared server through lib/codex-rpc.js and lets Codex's own
// notifications through as `codex.event`, and the agent says so with `codexNative`
// in its hello caps. The LEGACY one (TERMDECK_CODEX_HARNESS=legacy) is the code
// below that translates Codex into Claude's blocks with lib/codex-events.js; it is
// deleted once nothing needs it. One harness per process, never both: two
// app-servers on one machine would each take thread locks the other then refuses.
// Either way the runs live here, in the same registry, sequenced log and
// subscriptions as every other engine.
//
// Grok has the same shape over a different protocol: ONE `grok agent stdio` (the
// Agent Client Protocol) per machine, a run is one session/prompt on one session,
// lines are routed by sessionId, and Stop is session/cancel. lib/grok-events.js is
// its translator. Codex and Grok runs are both `shared`: they own no process.
//
// Module-level singleton: capabilities are remade
// per connection, a run has to outlive one.

const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { createEventLog, droppable = () => false } = require('./engine-events');
const { createClaudeTranslator, turnStarting } = require('./claude-events');
const { createCodexTranslator } = require('./codex-events');
const { createGrokTranslator } = require('./grok-events');
// Guarded: an agent that pulled this file before the two Antigravity files landed
// keeps every other engine; an Antigravity turn is refused until they arrive.
let agyEvents; try { agyEvents = require('./antigravity-events'); } catch { agyEvents = null; }
let agyJournal; try { agyJournal = require('./antigravity-journal'); } catch { agyJournal = null; }
// Optional: an agent without it runs Antigravity turns with no restore points.
let agyCheckpoints; try { agyCheckpoints = require('./agy-checkpoints'); } catch { agyCheckpoints = null; }
// Guarded: an agent that pulled this file before the native harness's three files
// (codex-harness.js, codex-rpc.js, codex-turn.js) landed keeps the legacy one.
let codexHarnessLib; try { codexHarnessLib = require('./codex-harness'); } catch { codexHarnessLib = null; }
// Guarded like capabilities.js guards it: an agent that pulled this file before
// proc-tree.js landed still runs turns, it only cannot reap a stopped exec.
let procTree; try { procTree = require('./proc-tree'); } catch { procTree = null; }
// Same guard: without it a run only loses its live command output (bugs.md B7).
let liveOutputLib; try { liveOutputLib = require('./live-output'); } catch { liveOutputLib = null; }

let AGENT_VERSION = '0.0.0';
try { AGENT_VERSION = require('./package.json').version; } catch {}

// The cost a resumed Claude CLI starts from. Since 2.1.3xx the CLI writes a
// `cost-state` record (the session's running total) into the transcript and
// restores it on --resume, so the first result of a resumed process reports the
// WHOLE chat's spend as total_cost_usd, not this process's. Measured live
// 2026-11-12 on 2.1.323: a ~$0.04 turn was shown as $0.285, the chat's total.
// Reading the last cost-state back gives the translator the right starting point.
// A CLI that writes none (older, or a fresh chat) starts from 0 as before.
const COST_TAIL_BYTES = 512 * 1024;
function claudeProjectSlug(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}
function sessionTranscript(env, cwd, sessionId) {
  const fs = require('fs');
  const path = require('path');
  const root = path.join((env && env.CLAUDE_CONFIG_DIR) || require('os').homedir() + path.sep + '.claude', 'projects');
  const name = `${sessionId}.jsonl`;
  if (cwd) {
    const direct = path.join(root, claudeProjectSlug(cwd), name);
    if (fs.existsSync(direct)) return direct;
  }
  // A long cwd's folder name is shortened by the CLI, so look for the file instead.
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, name);
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}
function restoredClaudeCost({ env, cwd, sessionId }) {
  if (!sessionId || !/^[0-9a-zA-Z-]+$/.test(sessionId)) return 0;
  const fs = require('fs');
  const file = sessionTranscript(env, cwd, sessionId);
  if (!file) return 0;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, COST_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"cost-state"')) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.type === 'cost-state' && (!r.sessionId || r.sessionId === sessionId) && typeof r.totalCostUSD === 'number' && r.totalCostUSD > 0) return r.totalCostUSD;
      } catch {}
    }
  } catch {} finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
  return 0;
}

const DEFAULTS = {
  // A background Agent that never reports back stops holding the reap after this.
  asyncAgentMaxMs: 20 * 60 * 1000,
  // A steer whose second result frame never arrives stops holding the turn after this.
  steerMaxMs: 5 * 60 * 1000,
  // The CLI said idle with a frame of ours unanswered: how long it gets to start
  // it before its idle is believed. It goes idle only on an empty queue, so this
  // guards our counting, not a wait anyone should see.
  idleConfirmMs: 2000,
  // How long a resumed turn's CLI stays up for its follow-up suggestion.
  suggestionGraceMs: 5000,
  // A turn that ended holding shells keeps its CLI until the master says hold or
  // stop. This is the ceiling on waiting for either.
  undecidedMs: 60_000,
  controlTimeoutMs: 10_000,
  // No subscriber for this long and the run (or the shell host) is abandoned:
  // nobody can answer its approvals or read its output, and its transcript is on
  // disk regardless.
  orphanTtlMs: Number(process.env.TERMDECK_AGENT_RUN_ORPHAN_MS) || 240_000,
  // Off unless set: where each run's translator calls are taped (see taped()).
  tapeDir: process.env.TERMDECK_TAPE_DIR || null,
  // A finished run stays readable this long, so a master that reconnects just after
  // the finish still hears how the turn ended.
  retainFinishedMs: 120_000,
  killGraceMs: 8000,
  // Token deltas are held this long and sent as one frame. Anything else flushes at once.
  batchMs: 30,
  logLimit: 4000,
  // Codex: a JSON-RPC call's budget, and thread/resume's, which re-reads the whole
  // rollout (a 124 MB one was measured) and so gets a work budget, not a call one.
  codexRpcMs: 30_000,
  codexResumeMs: 5 * 60 * 1000,
  codexInjectMs: 3000, // a stopped turn's partial reply (codexKeepPartial)
  // turn/start's ack timed out: how long turn/started still has to show up before
  // the run is declared dead. A late ack says nothing about whether the turn runs.
  codexStartGraceMs: 30_000,
  // Grok: a control call's budget (initialize, session/load|new, set_model). A
  // timeout there means the child is wedged (a 6 h OIDC token wants a reauth nobody
  // can answer), so it is killed and the next turn spawns a fresh one. session/prompt
  // is a whole turn and has no budget at all.
  grokRpcMs: 20_000,
  // session/cancel has no ack: how long the prompt gets to settle before the child
  // is taken for wedged and killed.
  grokAbortWatchdogMs: 15_000,
  // Antigravity: one `agy acp` per chat. A control call's budget (initialize,
  // authenticate, session/new|resume, the option setters); session/load replays the
  // whole chat and gets a work budget; session/prompt is a turn and has none.
  agyRpcMs: 45_000,
  agyLoadMs: 3 * 60 * 1000,
  agyAbortWatchdogMs: 15_000,
  // A chat's child stays warm this long after its last turn (a follow-up skips the
  // 2 to 6 s start), and at most this many idle ones are kept (about 250 MB each).
  agyIdleMs: 5 * 60 * 1000,
  agyMaxIdle: 3,
  // Importing chats made outside Termdeck: the least gap between two passes, how
  // many chats one pass replays, and how soon the next follows while more wait.
  agySyncMinMs: 5 * 60 * 1000,
  agyImportMax: 25,
  agyImportAgainMs: 20_000,
  // A chat touched this recently is probably open in a terminal right now; it is
  // imported on a later pass instead of being opened under its user.
  agyImportQuietMs: 2 * 60 * 1000,
  // How long a failed `agy models` (signed out, or no such command) stands.
  agyModelsRetryMs: 30 * 1000,
  // How long a turn waits for its restore point (lib/agy-checkpoints.js). One that
  // is not ready by then is dropped rather than taken late: a snapshot that might
  // already hold the turn's first edit would restore to the wrong moment.
  agyCheckpointMs: 3000,
};

// What the master may ask the shared Codex child outside a turn. Everything else
// goes through a run, where it is sequenced and logged.
const CODEX_RPC = new Set(['model/list', 'config/read', 'account/rateLimits/read', 'account/rateLimitResetCredit/consume', 'mcpServerStatus/list', 'skills/list']);
// default_mode_request_user_input is gated off by default; without it the model's
// request_user_input tool errors instead of asking.
const CODEX_ARGS = ['app-server', '-c', 'features.default_mode_request_user_input=true'];
const GROK_ARGS = ['agent', 'stdio'];
const AGY_ARGS = ['acp'];
// An npm install on Windows puts a .cmd shim on PATH, and a .cmd only runs through
// cmd.exe. `shell: true` joined the argv with spaces and no quoting, so an allowed-tool
// rule such as `Bash(x & calc.exe)` ran calc, and an ordinary `Bash(npm run test:*)` or a
// folder with a space in it broke the command line. This is cross-spawn's escaping:
// CommandLineToArgvW quoting for the argument, then every cmd metacharacter caret-escaped,
// twice, because a .cmd shim re-parses its %* once more.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
function cmdEscapeArg(arg) {
  let a = String(arg);
  a = a.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  a = a.replace(/(?=(\\+?)?)\1$/, '$1$1');
  a = `"${a}"`;
  return a.replace(CMD_META, '^$1').replace(CMD_META, '^$1');
}
// Best of all is no cmd.exe at all. npm's shims (cmd-shim) name their real target as
// "%dp0%\<relative path>": a .js runs under node (this agent's own, which is what
// npm would pick on a box that has only one), a native .exe runs as itself. Anything
// unrecognised falls back to the escaped cmd.exe line below.
function shimTarget(exe) {
  let text;
  try { text = require('fs').readFileSync(exe, 'utf8'); } catch { return null; }
  if (text.length > 64 * 1024) return null;
  const pw = require('path').win32;
  // The shim names node.exe too (the interpreter it prefers), so the target is the
  // last quoted %dp0% path that is not node itself.
  const hits = [...text.matchAll(/"%(?:~)?dp0%\\?([^"%]+?\.(?:js|cjs|mjs|exe))"/gi)]
    .map((m) => m[1]).filter((rel) => !/(^|\\)node\.exe$/i.test(rel));
  if (!hits.length) return null;
  const target = pw.join(pw.dirname(exe), hits[hits.length - 1]);
  try { if (!require('fs').statSync(target).isFile()) return null; } catch { return null; }
  return target;
}
function cmdShimSpawn(exe, args, { resolveShim = shimTarget } = {}) {
  const target = resolveShim(exe);
  if (target && /\.exe$/i.test(target)) return { file: target, args: [...args], verbatim: false };
  if (target) return { file: process.execPath, args: [target, ...args], verbatim: false };
  const command = [require('path').win32.normalize(exe).replace(CMD_META, '^$1'), ...args.map(cmdEscapeArg)].join(' ');
  return { file: process.env.comspec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
}

// The Claude argv the master may ask for, checked here because this is the side that
// spawns it. lib/cloud/claude-turn-args.js builds exactly these; anything else would be
// the master choosing how the CLI runs rather than relaying a turn, and several flags do
// that with no prompt at all: --settings can carry a SessionStart hook (a command that
// runs before any model output), --mcp-config starts an arbitrary process, and
// --dangerously-skip-permissions or another --permission-prompt-tool remove the approval
// this product exists to show. tests/claude-args-policy.mjs holds the builder to this list.
const CLAUDE_FLAG_VALUES = {
  '--output-format': (v) => v === 'stream-json',
  '--input-format': (v) => v === 'stream-json',
  '--permission-prompt-tool': (v) => v === 'stdio',
  '--permission-mode': (v) => ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'].includes(v),
  '--prompt-suggestions': (v) => v === 'true' || v === 'false',
  '--resume': (v) => /^[0-9a-f-]{8,64}$/i.test(v),
  // A new chat's id, chosen by the master so the chat opens before the CLI's
  // init frame (which waits on every SessionStart and UserPromptSubmit hook).
  '--session-id': (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  '--model': (v) => !v.startsWith('-') && /^[\w.:\[\]/@-]{1,120}$/.test(v),
  '--fallback-model': (v) => !v.startsWith('-') && /^[\w.:\[\]/@-]{1,120}$/.test(v),
  '--effort': (v) => /^[a-z]{1,16}$/.test(v),
  '--max-budget-usd': (v) => /^\d+(\.\d+)?$/.test(v),
  // What `--autocompact <auto|tokens>` takes, and what lib/session-settings.js
  // emits. It used to read true/false, which the CLI itself refuses, so saving
  // Auto-compact made every later turn of that chat fail here.
  '--autocompact': (v) => v === 'auto' || (/^\d{6,7}$/.test(v) && Number(v) >= 100_000 && Number(v) <= 1_000_000),
  '--max-turns': (v) => /^[1-9]\d{0,3}$/.test(v) && Number(v) <= 1000,
  '--add-dir': (v) => !!v && !v.startsWith('-'),
};
const CLAUDE_FLAG_BARE = new Set(['--verbose', '--include-partial-messages', '--include-hook-events']);
const CLAUDE_FLAG_LISTS = new Set(['--allowedTools', '--disallowedTools']);
function checkClaudeArgs(args) {
  const bad = (why) => { throw refuse(`claude argument refused: ${why}`, 'BAD_ARGS'); };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (CLAUDE_FLAG_BARE.has(a)) continue;
    if (Object.prototype.hasOwnProperty.call(CLAUDE_FLAG_VALUES, a)) {
      const v = args[i + 1];
      if (typeof v !== 'string' || !CLAUDE_FLAG_VALUES[a](v)) bad(`${a} ${v === undefined ? '(missing)' : JSON.stringify(v).slice(0, 80)}`);
      i += 1;
      continue;
    }
    if (CLAUDE_FLAG_LISTS.has(a)) {
      let n = 0;
      while (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) { i += 1; n += 1; }
      if (!n) bad(`${a} with no tools`);
      continue;
    }
    if (a === '--worktree') {
      const v = args[i + 1];
      if (typeof v === 'string' && !v.startsWith('-')) {
        if (!/^[\w./-]{1,200}$/.test(v)) bad(`--worktree ${JSON.stringify(v).slice(0, 80)}`);
        i += 1;
      }
      continue;
    }
    bad(JSON.stringify(String(a)).slice(0, 80));
  }
  return args;
}

const isActiveWriterRefusal =(err) => /active writer/i.test(String((err && (err.message || err)) || ''));

const ADAPTERS = {
  claude: { translator: (opts) => createClaudeTranslator(opts), turnStarting },
};

// Reap the whole process tree, not just the direct child. The engine is often a
// grandchild of a shim or a shell, and a bare kill would orphan it: its
// live-registry pid then view-only-locks the session at turn end. Children are
// spawned detached on POSIX so each is a process-group leader; Windows has no
// groups and taskkill /T walks the tree instead.
function killTree(child, signal) {
  if (!child || child.pid == null) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F']);
    } else {
      try { process.kill(-child.pid, signal); } // negative pid = the whole group (detached leader)
      catch { child.kill(signal); }             // not a group leader: best effort
    }
  } catch { try { child.kill(signal); } catch {} }
}

// The contract tapes (tests/engine-tapes.mjs). With cfg.tapeDir set, every call the
// driver makes on a run's translator, its arguments and the events it returned, is
// appended to <tapeDir>/<engine>-<runId>.jsonl. The translators are pure, so replaying
// those calls into a fresh translator must give the same events; that is what lets a
// recorded session stand in for the CLI. scripts/record-tapes.js is the only caller.
const TAPE_QUERIES = new Set(['liveShells', 'pendingApprovals', 'unfinishedText']);

// The app-server's server requests a person answers (lib/codex-events.js has the
// same list). A worker's that names no known parent is looked up before refusal.
const APPROVAL_REQUESTS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
  'item/permissions/requestApproval',
]);
// Sub-agent threads remembered per app-server, oldest forgotten first.
const CODEX_PARENTS_MAX = 2000;
function taped(tr, dir, engine, runId, opts) {
  if (!dir) return tr;
  const file = require('path').join(dir, `${engine}-${runId}.jsonl`);
  const out = (o) => { try { require('fs').appendFileSync(file, JSON.stringify(o) + '\n'); } catch {} };
  out({ tape: 1, engine, opts });
  return new Proxy(tr, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function' || TAPE_QUERIES.has(prop)) return v;
      return (...args) => {
        const line = { call: prop, args: JSON.parse(JSON.stringify(args)) };
        const r = v.apply(target, args);
        if (r && Array.isArray(r.events)) line.events = r.events;
        out(line);
        return r;
      };
    },
  });
}

const refuse = (message, code) => Object.assign(new Error(message), { code });

// Which Codex harness this process runs: cfg.codexHarness, else the env, else native.
function codexNativeWanted(cfg, env = process.env) {
  const mode = String(cfg.codexHarness || env.TERMDECK_CODEX_HARNESS || 'native').trim().toLowerCase();
  return mode !== 'legacy';
}

function createRunRegistry(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const spawnFn = cfg.spawn || spawn;
  const kill = cfg.killTree || killTree;
  const reapCommands = cfg.reapCommands || (procTree && procTree.reapCommands) || null;
  const now = cfg.now || Date.now;
  const runs = new Map(); // runId -> run
  // The native Codex harness, or null for the legacy one. Spawns nothing until a
  // Codex run, op or rpc first needs the server.
  const harnessLib = cfg.codexHarnessLib || codexHarnessLib;
  const codexNative = codexNativeWanted(cfg) && !!harnessLib;
  const harness = codexNative ? harnessLib.createCodexHarness({
    spawn: spawnFn,
    kill,
    reapCommands,
    rpcMs: cfg.codexRpcMs,
    resumeMs: cfg.codexResumeMs,
    exeKey: cfg.codexExeKey,
    injectMs: cfg.codexInjectMs,
    startGraceMs: cfg.codexStartGraceMs,
  }) : null;
  // The native harness runs only on a codex that speaks the protocol it was written
  // against (MIN_CODEX_VERSION, lib/codex-rpc.js). agent/capabilities.js probes the
  // installed one once at load and says so through gateCodexNative; until then, and
  // in a registry nobody gates (the tests), native is on whenever it was wanted. A
  // codex too old for it keeps this machine on the legacy harness, where its chats
  // still work, instead of refusing every one of them with "update codex".
  let nativeAllowed = null;
  const nativeOn = () => !!harness && nativeAllowed !== false;
  // A running command's output, tailed off the CLI's own task file (Claude) or paced
  // from the engine's deltas (Codex), into the run's log as `tool.output`.
  const liveOut = liveOutputLib && cfg.liveOutput !== false
    ? liveOutputLib.createLiveOutput({ ...(cfg.liveOutput || {}), emit: (run, ev) => push(run, ev) })
    : null;
  const liveCtx = (run) => ({
    engine: run.codex ? 'codex' : run.shared ? 'shared' : run.proc.engine,
    sessionId: () => run.log.sessionId,
    cwd: run.proc && run.proc.cwd,
    env: run.proc && run.proc.env,
  });
  // Every engine event goes into the log through here.
  const emitAll = (run, events) => {
    for (const e of events) if (!liveOut || !liveOut.intercept(run, e, liveCtx(run))) push(run, e);
  };

  function timer(fn, ms) {
    const t = setTimeout(fn, ms);
    if (t.unref) t.unref();
    return t;
  }
  const rid = () => 'c' + randomUUID().slice(0, 12);

  // Best-effort, not a security boundary: grok's OIDC token is a JWT, claude's stderr can echo an API key,, and a 403 line
  // has been seen echoing request context. stderr reaches the browser as an error.
  const redact = (text) => String(text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[REDACTED]');

  function start(spec) {
    if (spec && spec.engine === 'codex') return nativeOn() ? startCodexNative(spec) : startCodex(spec);
    if (spec && spec.engine === 'grok') return startGrok(spec);
    if (spec && spec.engine === 'antigravity') return startAntigravity(spec);
    const { engine, exe, args = [], cwd = null, env = process.env, content, thinking = null, sessionId = null, resumed = false, permissionMode = null, model = null } = spec;
    const adapter = ADAPTERS[engine];
    if (!adapter) throw refuse(`no run adapter for engine ${engine}`, 'BAD_ENGINE');
    if (!Array.isArray(content) || !content.length) throw refuse('a run needs message content', 'BAD_RUN');
    const runId = spec.runId || randomUUID();
    if (runs.has(runId)) throw refuse(`run ${runId} already exists`, 'BAD_RUN');
    // Read before the spawn, so the CLI's own next cost-state cannot be mistaken for it.
    const restoredCost = engine === 'claude' && resumed ? (cfg.restoredCost || restoredClaudeCost)({ env, cwd, sessionId }) : 0;

    let child;
    try {
      const viaCmd = /\.(cmd|bat)$/i.test(exe) ? cmdShimSpawn(exe, args) : null;
      child = viaCmd
        ? spawnFn(viaCmd.file, viaCmd.args, { cwd: cwd || undefined, env, windowsVerbatimArguments: viaCmd.verbatim, detached: false })
        : spawnFn(exe, args, { cwd: cwd || undefined, env, detached: process.platform !== 'win32' });
    } catch (e) {
      throw refuse(e.message, 'SPAWN_FAILED');
    }
    const proc = {
      engine,
      adapter,
      child,
      pid: child.pid ?? null,
      cwd,
      env,
      model,
      permissionMode,
      current: null,       // the run this process is serving, or last served
      held: false,         // the master holds it as a shell host
      exited: false,
      controls: new Map(), // our control_request id -> { resolve, timer }
      timers: { kill: null, undecided: null },
    };
    child.stdin.on('error', () => {}); // EPIPE from a child that already went: its exit says the rest
    const run = newRun(proc, { runId, sessionId, resumed, priorCostUsd: restoredCost });

    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        route(proc, m);
      }
    });
    // Drained so a chatty CLI cannot block on a full pipe, and the tail kept: a CLI
    // that dies before its first frame (bad flag, broken install, auth) says why
    // only here, and without it the turn failed as a bare "exited with code 1".
    let stderrTail = '';
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000); });
    const onGone = (code, error) => {
      if (proc.exited) return;
      proc.exited = true;
      const cur = proc.current;
      const tail = stderrTail.trim();
      if (!error && code && tail) error = redact(`claude exited with code ${code} before finishing the turn: ${tail}`);
      apply(cur, cur.tr.exit({ code, error }));
      for (const id of [...proc.controls.keys()]) settleControl(proc, id, { ok: false, response: null });
      for (const t of Object.values(proc.timers)) clearTimeout(t);
      for (const r of runs.values()) if (r.proc === proc) { clearTimeout(r.timers.suggestion); clearTimeout(r.timers.orphan); scheduleRetain(r); }
    };
    child.on('exit', (code) => onGone(code, null));
    child.on('error', (e) => onGone(null, e && e.message));

    writePrompt(proc, content, thinking);
    return { runId, pid: proc.pid };
  }

  function newRun(proc, { runId = randomUUID(), sessionId = null, resumed = true, shells = [], selfStarted = false, priorCostUsd } = {}) {
    const trOpts = { sessionId, resumed, permissionMode: proc.permissionMode, shells, selfStarted };
    // Claude's result reports the process's total cost; the next turn subtracts it.
    if (typeof priorCostUsd === 'number' && priorCostUsd > 0) trOpts.priorCostUsd = priorCostUsd;
    const run = {
      runId,
      proc,
      tr: taped(proc.adapter.translator(trOpts), cfg.tapeDir, proc.engine, runId, trOpts),
      log: createEventLog({ runId, sessionId, limit: cfg.logLimit, now }),
      subs: new Set(),
      finishedAt: null,
      nextRunId: null,
      timers: { async: null, steer: null, idle: null, suggestion: null, orphan: null, retain: null },
      startedAt: now(),
    };
    runs.set(runId, run);
    proc.current = run;
    const started = { type: 'run.started', engine: proc.engine };
    if (proc.model) started.model = proc.model;
    if (proc.cwd) started.cwd = proc.cwd;
    if (proc.permissionMode) started.permissionMode = proc.permissionMode;
    push(run, started);
    if (Number.isFinite(proc.pid)) push(run, { type: 'run.process', pid: proc.pid });
    armOrphan(run);
    return run;
  }

  // The process goes on to another turn. The finished run points at it, so anyone
  // reading the old one follows along.
  function continueOn(proc, selfStarted) {
    const prev = proc.current;
    clearTimeout(prev.timers.suggestion);
    clearTimeout(proc.timers.undecided);
    const run = newRun(proc, { sessionId: prev.log.sessionId, shells: prev.tr.liveShells(), selfStarted, priorCostUsd: prev.tr.processCostUsd });
    prev.nextRunId = run.runId;
    push(prev, { type: 'run.continued', nextRunId: run.runId });
    scheduleRetain(prev);
    return run;
  }

  function route(proc, m) {
    let run = proc.current;
    if (run.finishedAt && proc.adapter.turnStarting(m)) run = continueOn(proc, true); // the CLI began this one itself
    // The steer backstop is for a CLI gone quiet, not a turn still working: armed
    // once at the steer, it ended every steered turn that ran on past steerMaxMs
    // as "Claude exited (code null)" and killed the CLI mid-answer.
    if (run.timers.steer && !run.finishedAt) armSteer(run);
    apply(run, run.tr.frame(m));
  }

  function write(proc, frame) {
    if (proc.exited) return false;
    try { proc.child.stdin.write(JSON.stringify(frame) + '\n'); return true; } catch { return false; }
  }

  // The thinking dial goes out AHEAD of the prompt: the turn is fixed the moment
  // the user frame lands, so a dial that arrives later has nothing to apply to
  // (measured on chat fa7b341e, 2026-08-19: a dial sent at init applied to nothing).
  function writePrompt(proc, content, thinking) {
    if (thinking) {
      write(proc, { type: 'control_request', request_id: rid(), request: { subtype: 'set_max_thinking_tokens', max_thinking_tokens: thinking.maxTokens ?? null, thinking_display: thinking.display ?? null } });
    }
    return write(proc, { type: 'user', message: { role: 'user', content } });
  }

  // Stamp one event into the log and hand it to every subscriber.
  function push(run, payload) {
    let ev;
    try {
      ev = run.log.append(payload);
    } catch {
      return; // after the finish, only the AFTER_FINISH types are the run's news
    }
    for (const sub of run.subs) deliver(sub, ev);
  }

  function deliver(sub, ev) {
    sub.pending.push(ev);
    // A native Codex run's streaming deltas batch the same way (droppable is
    // engine-events.js's word for them).
    if (ev.type === 'block.delta' || (ev.type === 'codex.event' && droppable(ev))) {
      if (!sub.timer) sub.timer = timer(() => flush(sub), cfg.batchMs);
      return;
    }
    flush(sub);
  }

  function flush(sub) {
    clearTimeout(sub.timer);
    sub.timer = null;
    if (!sub.pending.length) return;
    const events = sub.pending;
    sub.pending = [];
    sub.sink({ runId: sub.runId, events });
  }

  function apply(run, r) {
    for (const f of r.writes) write(run.proc, f);
    emitAll(run, r.events);
    if (r.control) settleControl(run.proc, r.control.requestId, { ok: r.control.ok, response: r.control.response });
    if (r.holding) {
      clearTimeout(run.timers.async);
      run.timers.async = timer(() => apply(run, run.tr.expire()), cfg.asyncAgentMaxMs);
    }
    if (r.confirmIdle) {
      const gen = r.confirmIdle;
      clearTimeout(run.timers.idle);
      run.timers.idle = timer(() => apply(run, run.tr.idleConfirmed(gen)), cfg.idleConfirmMs);
    }
    if (r.ended) onFinished(run);
  }

  function onFinished(run) {
    if (run.finishedAt) return;
    run.finishedAt = now();
    clearTimeout(run.timers.async);
    clearTimeout(run.timers.steer);
    clearTimeout(run.timers.idle);
    const proc = run.proc;
    if (proc.exited) return scheduleRetain(run);
    // A held host keeps its CLI until the master releases it.
    if (proc.held) return armOrphan(run);
    // A CLI still owning background shells is kept (killing it takes its whole
    // process group, shells included), and so is one whose shell ended during the
    // turn: it owes the chat a turn about it. The master decides which with hold or
    // stop; the ceiling is for a master that never says.
    if (run.tr.liveShells().length || run.tr.shellEndedDuringTurn) {
      proc.timers.undecided = timer(() => { if (!proc.held) reap(proc); }, cfg.undecidedMs);
      return;
    }
    if (run.tr.awaitingSuggestion) {
      run.timers.suggestion = timer(() => { if (proc.current === run && !proc.held) reap(proc); }, cfg.suggestionGraceMs);
      return;
    }
    reap(proc);
  }

  function reap(proc) {
    if (proc.exited) return;
    for (const r of runs.values()) if (r.proc === proc) clearTimeout(r.timers.suggestion);
    clearTimeout(proc.timers.undecided);
    try { proc.child.stdin.end(); } catch {}
    kill(proc.child, 'SIGTERM');
    clearTimeout(proc.timers.kill);
    proc.timers.kill = timer(() => { if (!proc.exited) kill(proc.child, 'SIGKILL'); }, cfg.killGraceMs);
  }

  // A run leaves the registry once it is finished and nothing more can happen on
  // it: its process is gone, or has moved on to the next run.
  function scheduleRetain(run) {
    if (!run.finishedAt || !(run.shared || run.proc.exited || run.proc.current !== run)) return;
    clearTimeout(run.timers.retain);
    run.timers.retain = timer(() => {
      for (const sub of run.subs) flush(sub);
      runs.delete(run.runId);
    }, cfg.retainFinishedMs);
  }

  // Nobody listening to a run that is still going, or to a held host, for the TTL:
  // stop it. A finished run on a CLI the master has not held needs no watch; its
  // own timers end it.
  function armOrphan(run) {
    clearTimeout(run.timers.orphan);
    if (run.shared) {
      // Nobody can answer this turn's approvals or read it: interrupt the turn. The
      // shared child stays, it is serving other chats.
      if (run.subs.size || run.finishedAt) return;
      run.timers.orphan = timer(() => { if (!run.subs.size && !run.finishedAt) sharedInterrupt(run); }, cfg.orphanTtlMs);
      return;
    }
    const watched = () => !run.subs.size && run.proc.current === run && !run.proc.exited && (!run.finishedAt || run.proc.held);
    if (!watched()) return;
    run.timers.orphan = timer(() => {
      if (!watched()) return;
      run.tr.abort();
      reap(run.proc);
    }, cfg.orphanTtlMs);
  }

  function settleControl(proc, requestId, value) {
    const entry = proc.controls.get(requestId);
    if (!entry) return;
    proc.controls.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(value);
  }


  /* ---------------- Codex: one shared app-server, a run per turn ---------------- */

  let codex = null; // { child, pid, exited, pending, nextId, init, serverInfo, threads, collab, stderr }

  function codexServer(spec) {
    if (codex && !codex.exited) return codex;
    let child;
    try {
      child = spawnFn(spec.exe, CODEX_ARGS, { env: spec.env || process.env, shell: /\.(cmd|bat)$/i.test(spec.exe), detached: process.platform !== 'win32' });
    } catch (e) {
      throw refuse(e.message, 'SPAWN_FAILED');
    }
    const server = {
      engine: 'codex',
      child,
      pid: child.pid ?? null,
      exited: false,
      pending: new Map(),   // our rpc id -> { resolve, reject, timer }
      nextId: 1,
      init: null,
      serverInfo: null,
      threads: new Map(),   // threadId -> the run serving that thread's current turn
      parents: new Map(),   // sub-agent threadId -> the thread that spawned it (codexOwner)
      collab: new Set(),    // threads left in the `plan` collaboration mode (sticky on the thread)
      stderr: [],
    };
    codex = server;
    child.stdin.on('error', () => {});
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        codexRoute(server, m);
      }
    });
    child.stderr.on('data', (d) => {
      server.stderr.push(String(d));
      if (server.stderr.length > 50) server.stderr.shift();
    });
    const onGone = (code, error) => {
      if (server.exited) return;
      server.exited = true;
      if (codex === server) codex = null;
      const tail = server.stderr.join('').trim();
      const why = (error || `codex app-server exited${code != null ? ` (code ${code})` : ''}`) + (tail ? `\n\nstderr:\n${tail.slice(-2000)}` : '');
      for (const [, p] of server.pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error(why), { code: 'CODEX_EXITED' })); }
      server.pending.clear();
      for (const run of runs.values()) {
        if (run.proc === server && !run.finishedAt) codexApply(run, run.tr.exit({ error: why }));
      }
    };
    child.on('exit', (code) => onGone(code, null));
    child.on('error', (e) => onGone(null, e && e.message));
    server.init = codexRequest(server, 'initialize', {
      clientInfo: { name: 'termdeck', version: AGENT_VERSION },
      // experimentalApi unlocks turn/start.collaborationMode, which is plan mode.
      capabilities: { experimentalApi: true },
    }).then((res) => {
      server.serverInfo = res || {};
      codexWrite(server, { jsonrpc: '2.0', method: 'initialized', params: {} });
      return server.serverInfo;
    });
    server.init.catch(() => {});
    return server;
  }

  function codexWrite(server, msg) {
    if (server.exited) return false;
    try { server.child.stdin.write(JSON.stringify(msg) + '\n'); return true; } catch { return false; }
  }

  function codexRequest(server, method, params, timeoutMs = cfg.codexRpcMs) {
    const id = server.nextId++;
    return new Promise((resolve, reject) => {
      const t = timer(() => {
        server.pending.delete(id);
        reject(Object.assign(new Error(`codex ${method} timed out`), { code: 'CODEX_RPC_TIMEOUT' }));
      }, timeoutMs);
      server.pending.set(id, { resolve, reject, timer: t });
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      if (!codexWrite(server, msg)) {
        clearTimeout(t);
        server.pending.delete(id);
        reject(Object.assign(new Error('codex app-server is not running'), { code: 'CODEX_DOWN' }));
      }
    });
  }

  // Does this build say it supports a capability? null when it says nothing.
  function codexHas(server, name) {
    const info = server.serverInfo || {};
    const caps = info.capabilities || (info.serverInfo && info.serverInfo.capabilities);
    if (!caps || typeof caps !== 'object' || !(name in caps)) return null;
    return !!caps[name];
  }

  function codexRoute(server, m) {
    if (m.id !== undefined && !m.method) {
      const p = server.pending.get(m.id);
      if (!p) return;
      server.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(Object.assign(new Error(m.error.message || 'codex error'), { code: 'CODEX_RPC', data: m.error.data }));
      else p.resolve(m.result);
      return;
    }
    const params = m.params || {};
    const threadId = params.threadId || params.thread_id || null;
    const own = threadId ? server.threads.get(threadId) : null;
    // A sub-agent's thread has no run of its own: it works for the turn that
    // spawned it, and that turn's chat is where its questions and progress go.
    const owner = !own && threadId ? codexOwner(server, threadId) : null;
    if (owner) return codexRouteChild(server, owner, threadId, m);
    const run = own;
    if (m.method && m.id !== undefined) {
      if (!run && threadId && !m.retried && APPROVAL_REQUESTS.has(m.method)) {
        // A worker whose spawn this agent never saw (it started before a restart
        // of the agent): ask the server whose it is before refusing it.
        codexAdopt(server, threadId).then(() => codexRoute(server, { ...m, retried: true }));
        return;
      }
      if (!run || run.finishedAt) {
        codexWrite(server, { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'No active Termdeck run for this thread' } });
        return;
      }
      if (m.method === 'item/commandExecution/requestApproval' && params.itemId) noteExec(run, params.itemId, params.command);
      codexApply(run, run.tr.request(m.method, params, m.id));
      return;
    }
    if (!m.method || !run || run.finishedAt) return;
    if (m.method === 'turn/completed' && !run.partialKept && codexKeepPartial(server, run, m)) return;
    const item = params.item;
    if (item && item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string' && item.agentThreadId) {
      codexLink(server, item.agentThreadId, threadId, run);
    }
    if (item && item.type === 'commandExecution' && item.id) {
      // A unified exec (the code-mode `tools.exec_command`) keeps its item open until
      // the process exits, past the call that started it, so this tracks the process.
      if (m.method === 'item/started') noteExec(run, item.id, item.command);
      else if (m.method === 'item/completed') run.execs.delete(item.id);
    }
    codexApply(run, run.tr.notification(m.method, params));
    if (m.method === 'turn/started') {
      clearTimeout(run.timers.startAck);
      // Stop landed before there was a turn id to interrupt. Now there is.
      if (run.abortRequested) codexInterrupt(run);
    }
  }

  // Sub-agents (Codex's spawn_agent). Each worker is a thread of its own on this
  // server, and the server says whose only on the parent's side: a
  // subAgentActivity item naming the worker's thread, which arrives before the
  // worker asks anything. A worker can spawn workers, so the owner is found by
  // walking up to the thread a Termdeck run is serving.
  // `run`, when given, is the turn that will hear about this worker: the first
  // time it is linked its thread is read once for the name the chat knows it by.
  function codexLink(server, child, parent, run = null) {
    if (!child || !parent || child === parent) return;
    const known = server.parents.has(child);
    server.parents.delete(child);
    server.parents.set(child, parent);
    while (server.parents.size > CODEX_PARENTS_MAX) server.parents.delete(server.parents.keys().next().value);
    if (!known && run) {
      codexRequest(server, 'thread/read', { threadId: child }, cfg.codexRpcMs)
        .then((res) => {
          const t = (res && res.thread) || {};
          if (run.finishedAt) return;
          codexApply(run, run.tr.subagentMeta(child, { nickname: t.agentNickname || null, role: t.agentRole || null }));
        })
        .catch(() => {});
    }
  }

  function codexOwner(server, threadId) {
    let id = threadId;
    for (let depth = 0; depth < 16; depth++) {
      id = server.parents.get(id);
      if (!id) return null;
      const run = server.threads.get(id);
      if (run) return run.finishedAt ? null : run;
    }
    return null;
  }

  // The worker's own record names its parent; read it once, when a worker this
  // agent never saw spawn asks for something.
  function codexAdopt(server, threadId) {
    return codexRequest(server, 'thread/read', { threadId }, cfg.codexRpcMs)
      .then((res) => {
        const t = (res && res.thread) || {};
        const spawn = t.source && t.source.subAgent && t.source.subAgent.thread_spawn;
        const parent = t.parentThreadId || (spawn && spawn.parent_thread_id) || null;
        codexLink(server, threadId, parent);
        const run = codexOwner(server, threadId);
        if (run) codexApply(run, run.tr.subagentMeta(threadId, { nickname: t.agentNickname || null, role: t.agentRole || null, agentPath: (spawn && spawn.agent_path) || null }));
      })
      .catch(() => {});
  }

  // One line from a worker's thread, for the run its owner is serving. Its
  // approvals are the run's to answer; the rest is telemetry about the worker.
  // Its commands are the run's to reap on Stop, and its turn the run's to stop.
  function codexRouteChild(server, run, threadId, m) {
    const params = m.params || {};
    if (m.id !== undefined) {
      if (m.method === 'item/commandExecution/requestApproval' && params.itemId) noteExec(run, params.itemId, params.command);
      codexApply(run, run.tr.subagentRequest(threadId, m.method, params, m.id));
      return;
    }
    const item = params.item;
    if (item && item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string' && item.agentThreadId) {
      codexLink(server, item.agentThreadId, threadId, run);
    }
    if (item && item.type === 'commandExecution' && item.id) {
      if (m.method === 'item/started') noteExec(run, item.id, item.command);
      else if (m.method === 'item/completed') run.execs.delete(item.id);
    }
    if (!run.children) run.children = new Map();
    if (m.method === 'turn/started' && params.turn && params.turn.id) run.children.set(threadId, params.turn.id);
    if (m.method === 'turn/completed') run.children.delete(threadId);
    codexApply(run, run.tr.subagentNotification(threadId, m.method, params));
  }

  // A stopped turn's half-written reply. Codex writes an agentMessage to the
  // rollout only when the item completes, and an interrupted one never does, so
  // the words the user watched arrive vanished on the next disk read and never
  // came back (QA 2026-10-08, 5.1). thread/inject_items appends them to the
  // thread's history the way Codex writes everything else, so the rollout stays
  // the one source and the model sees what it had said. The turn's end waits
  // for the answer, briefly, so the next turn cannot start in between.
  function codexKeepPartial(server, run, m) {
    run.partialKept = true;
    const turn = (m.params && m.params.turn) || {};
    if (!(run.abortRequested || turn.status === 'interrupted') || !run.threadId) return false;
    const text = run.tr.unfinishedText ? run.tr.unfinishedText() : '';
    if (!text) return false;
    codexRequest(server, 'thread/inject_items', {
      threadId: run.threadId,
      items: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    }, cfg.codexInjectMs).catch(() => {}).then(() => codexRoute(server, m));
    return true;
  }

  function codexApply(run, r) {
    for (const w of r.writes) codexWrite(run.proc, w);
    emitAll(run, r.events);
    if (r.ended) codexFinished(run);
  }

  function codexFinished(run) {
    if (run.finishedAt) return;
    run.finishedAt = now();
    clearTimeout(run.timers.startAck);
    clearTimeout(run.timers.orphan);
    const server = run.proc;
    if (run.threadId && server.threads.get(run.threadId) === run) server.threads.delete(run.threadId);
    scheduleRetain(run);
  }

  function codexFail(run, message, detail = null) {
    if (run.finishedAt) return;
    codexApply(run, run.tr.fail(message, detail));
  }

  function codexInterrupt(run) {
    run.abortRequested = true;
    run.tr.abort();
    if (run.finishedAt || run.proc.exited) return;
    const turnId = run.tr.turnId;
    if (!turnId) return; // turn/started fires it (codexRoute), or prepare sees the flag first
    reapExecs(run);
    codexRequest(run.proc, 'turn/interrupt', { threadId: run.threadId, turnId }).catch(() => {});
    // Its sub-agents are part of what Stop stops.
    for (const [threadId, childTurn] of run.children || []) {
      codexRequest(run.proc, 'turn/interrupt', { threadId, turnId: childTurn }).catch(() => {});
    }
  }

  // Stop on a shared server ends the TURN, and the server lets the command it was
  // running carry on (it is a child of the server, not of the turn). Kill those,
  // by the command lines the engine reported, and nothing else under the server.
  // Taken before the interrupt goes out: the server's own item/completed for the
  // exec would otherwise empty the list first. See proc-tree.js reapCommands.
  // Other turns on the same server pass what they have in flight as `others`, so
  // the same script running in two chats is left alone rather than killed in both.
  function reapExecs(run) {
    if (!reapCommands || !run.execs || !run.execs.size) return;
    const pid = run.proc && run.proc.pid;
    if (!Number.isFinite(pid)) return;
    const commands = [...run.execs.values()].flat();
    run.execs.clear();
    const others = [];
    for (const r of runs.values()) {
      if (r !== run && r.proc === run.proc && !r.finishedAt && r.execs) others.push(...[...r.execs.values()].flat());
    }
    Promise.resolve().then(() => reapCommands(pid, commands, { others })).catch(() => {});
  }

  // One item can carry more than one command line: its approval and its start, or
  // the several approvals of a zsh-exec-bridge item. Keep every one of them.
  function noteExec(run, id, command) {
    if (!id || !command || !run.execs) return;
    const line = Array.isArray(command) ? command.join(' ') : String(command);
    const seen = run.execs.get(id);
    const list = Array.isArray(seen) ? seen : seen ? [seen] : [];
    if (!list.includes(line)) list.push(line);
    run.execs.set(id, list);
  }

  // spec: { runId?, exe, env, sessionId (a thread id, or null for a new chat), cwd,
  //   content (the turn's UserInput array), turn (turn/start settings: approvalPolicy,
  //   sandboxPolicy, model, effort, summary), thread (thread/start settings:
  //   approvalPolicy, sandbox), collab ('plan' or null), permissionMode, model }
  function startCodex(spec) {
    const { content, sessionId = null, cwd = null, permissionMode = null, model = null } = spec;
    if (!Array.isArray(content) || !content.length) throw refuse('a run needs message content', 'BAD_RUN');
    if (!spec.exe) throw refuse('codex is not installed on this machine', 'BAD_ENGINE');
    const runId = spec.runId || randomUUID();
    if (runs.has(runId)) throw refuse(`run ${runId} already exists`, 'BAD_RUN');
    if (sessionId && codex && !codex.exited) {
      const busyRun = codex.threads.get(sessionId);
      if (busyRun && !busyRun.finishedAt) throw refuse('A turn is already running for this session', 'BUSY');
    }
    const server = codexServer(spec);
    const run = {
      runId,
      proc: server,
      shared: true,
      codex: true,
      threadId: sessionId,
      execs: new Map(), // itemId -> command lines of an exec in flight (noteExec, reapExecs)
      tr: taped(createCodexTranslator({ threadId: sessionId }), cfg.tapeDir, 'codex', runId, { threadId: sessionId }),
      log: createEventLog({ runId, sessionId, limit: cfg.logLimit, now }),
      subs: new Set(),
      finishedAt: null,
      nextRunId: null,
      abortRequested: false,
      timers: { orphan: null, retain: null, startAck: null },
      startedAt: now(),
    };
    runs.set(runId, run);
    // Claimed at once, so a second start on the same thread is refused while this
    // one is still resuming.
    if (sessionId) server.threads.set(sessionId, run);
    const started = { type: 'run.started', engine: 'codex' };
    if (model) started.model = model;
    if (cwd) started.cwd = cwd;
    if (permissionMode) started.permissionMode = permissionMode;
    push(run, started);
    if (Number.isFinite(server.pid)) push(run, { type: 'run.process', pid: server.pid });
    armOrphan(run);
    codexPrepare(run, spec).catch((e) => codexFail(run, (e && e.message) || 'Codex could not start the turn'));
    return { runId, pid: server.pid };
  }

  async function codexPrepare(run, spec) {
    const server = run.proc;
    const { cwd = null, content } = spec;
    const turn = spec.turn || {};
    await server.init;
    let threadId = run.threadId;
    let threadModel = null;
    let transcriptPath = null;
    if (threadId) {
      // Resume EVERY turn, not only the first: it re-reads the rollout, so turns a
      // terminal appended in between are picked up.
      try {
        const res = await codexRequest(server, 'thread/resume', { threadId, cwd }, cfg.codexResumeMs);
        threadModel = (res && res.model) || null;
      } catch (e) {
        if (isActiveWriterRefusal(e)) return codexFail(run, 'Another Codex client is writing this chat. It unlocks when that turn ends.', { code: 'SESSION_ATTACHED' });
        throw e;
      }
    } else {
      const th = spec.thread || {};
      const res = await codexRequest(server, 'thread/start', { cwd, approvalPolicy: th.approvalPolicy, sandbox: th.sandbox });
      const thread = (res && res.thread) || {};
      if (!thread.id) return codexFail(run, 'thread/start returned no thread id', { code: 'CODEX_RPC' });
      threadId = thread.id;
      transcriptPath = thread.path || null;
      threadModel = (res && res.model) || null;
      run.threadId = threadId;
      server.threads.set(threadId, run);
    }
    if (run.abortRequested) return codexFail(run, 'Stopped before the turn began');

    // `/compact` (features/02 4.6c): the app-server's own compaction, not a
    // prompt. It runs as a turn of its own (turn/started, a contextCompaction
    // item, turn/completed), so the translator follows it like any other. A new
    // chat has nothing to compact; the master only asks this of a resumed one.
    if (spec.compact && spec.sessionId && threadId === spec.sessionId) {
      codexApply(run, run.tr.bound(threadId, { cwd, transcriptPath }));
      try {
        await codexRequest(server, 'thread/compact/start', { threadId });
      } catch (e) {
        if (run.finishedAt) return undefined;
        if (e && e.code === 'CODEX_RPC_TIMEOUT' && !run.tr.turnId) {
          run.timers.startAck = timer(() => { if (!run.tr.turnId) codexFail(run, e.message); }, cfg.codexStartGraceMs);
          return undefined;
        }
        if (!run.tr.turnId) {
          const why = (e && e.message) || 'thread/compact/start failed';
          return codexFail(run, /method not found|unknown (?:variant|method)/i.test(why) ? `This codex build cannot compact on request (${why}); update codex` : why);
        }
      }
      return undefined;
    }

    const params = { threadId, input: content };
    for (const k of ['approvalPolicy', 'sandboxPolicy', 'model', 'effort', 'summary']) {
      if (turn[k] != null) params[k] = turn[k];
    }
    // The cwd again, on the turn. thread/resume's cwd does not move a thread this
    // shared app-server already has loaded, so a chat the index followed into a
    // worktree it made (lib/session-head.js codexTailWorktree) kept running every
    // later turn in the base repo. turn/start's cwd is "this turn and subsequent
    // turns" (codex app-server schema, 0.158).
    if (cwd) params.cwd = cwd;
    // Plan mode rides turn/start.collaborationMode and needs a model. The mode is
    // STICKY on the thread, so leaving plan has to reset it to 'default' explicitly
    // or the next turn stays in plan and the model will not act.
    const settingsModel = params.model || threadModel;
    if (spec.collab === 'plan') {
      if (!settingsModel) return codexFail(run, 'Codex plan mode requires a resolved model; pick a specific model and try again', { code: 'CODEX_PLAN_MODEL_REQUIRED' });
      if (codexHas(server, 'experimentalApi') === false) {
        const v = (server.serverInfo && server.serverInfo.serverInfo && server.serverInfo.serverInfo.version) || 'unknown version';
        return codexFail(run, `This codex build (${v}) does not offer the experimental API plan mode needs; pick another mode, or update codex`, { code: 'CODEX_NO_PLAN_MODE' });
      }
      params.collaborationMode = { mode: 'plan', settings: { model: settingsModel, ...(params.effort ? { reasoning_effort: params.effort } : {}) } };
      server.collab.add(threadId);
    } else if (server.collab.has(threadId) && settingsModel) {
      params.collaborationMode = { mode: 'default', settings: { model: settingsModel } };
      server.collab.delete(threadId);
    }

    codexApply(run, run.tr.bound(threadId, { cwd, transcriptPath }));
    if (settingsModel) push(run, { type: 'session.info', model: settingsModel, ...(cwd ? { cwd } : {}) });

    try {
      await codexRequest(server, 'turn/start', params);
    } catch (e) {
      if (run.finishedAt) return undefined;
      // A late ack is not a refusal: the turn usually runs. Give turn/started a
      // window before calling it dead (KNOWN-BUGS #22).
      if (e && e.code === 'CODEX_RPC_TIMEOUT' && !run.tr.turnId) {
        run.timers.startAck = timer(() => { if (!run.tr.turnId) codexFail(run, e.message); }, cfg.codexStartGraceMs);
        return undefined;
      }
      if (!run.tr.turnId) return codexFail(run, (e && e.message) || 'turn/start failed');
    }
    return undefined;
  }

  // turn/steer: a message into the running turn. Refused while there is no turn id
  // yet, and when the model or effort changed (the master checks that; turn/steer
  // carries neither).
  async function codexSteer(run, content) {
    if (run.finishedAt || run.proc.exited) throw refuse('the turn is over', 'NO_RUN');
    if (!run.tr.turnId) throw refuse('Codex turn is not ready for steering yet', 'STEER_NOT_READY');
    try {
      await codexRequest(run.proc, 'turn/steer', { threadId: run.threadId, expectedTurnId: run.tr.turnId, input: content });
    } catch (e) {
      throw refuse((e && e.message) || 'turn/steer failed', run.finishedAt ? 'NO_RUN' : 'STEER_FAILED');
    }
  }

  /* ---------------- Codex, native: agent/codex-harness.js drives the turn ---------------- */

  // The same run record every shared-child run has, with the harness's handle as
  // its `tr` and a stand-in for its process: the server is the harness's, and a
  // run only ever needs its pid and whether it is still there.
  function startCodexNative(spec) {
    const runId = spec.runId || randomUUID();
    if (runs.has(runId)) throw refuse(`run ${runId} already exists`, 'BAD_RUN');
    let run = null;
    const early = []; // anything the harness says before the run exists (nothing, today)
    let endedEarly = false;
    const sink = {
      emit: (events) => { if (run) for (const e of events) push(run, e); else early.push(...events); },
      finished: () => { if (run) nativeFinished(run); else endedEarly = true; },
    };
    const h = harness.start(spec, sink); // BUSY, BAD_RUN, BAD_ENGINE, SPAWN_FAILED throw from here
    run = {
      runId,
      proc: { engine: 'codex', native: true, held: false, timers: {}, get pid() { return h.pid; }, get exited() { return h.exited; } },
      shared: true,
      codex: true,
      native: true,
      tr: h,
      log: createEventLog({ runId, sessionId: spec.sessionId || null, limit: cfg.logLimit, now }),
      subs: new Set(),
      finishedAt: null,
      nextRunId: null,
      timers: { orphan: null, retain: null },
      startedAt: now(),
    };
    runs.set(runId, run);
    const started = { type: 'run.started', engine: 'codex' };
    if (spec.model) started.model = spec.model;
    if (spec.cwd) started.cwd = spec.cwd;
    if (spec.permissionMode) started.permissionMode = spec.permissionMode;
    push(run, started);
    if (Number.isFinite(h.pid)) push(run, { type: 'run.process', pid: h.pid });
    for (const e of early.splice(0)) push(run, e);
    if (endedEarly) nativeFinished(run);
    else armOrphan(run);
    return { runId, pid: h.pid };
  }

  function nativeFinished(run) {
    if (run.finishedAt) return;
    run.finishedAt = now();
    clearTimeout(run.timers.orphan);
    scheduleRetain(run);
  }

  // What leaves this machine of a Codex call outside a turn, whichever harness made it.
  function codexRpcResult(method, result) {
    // config/read is the whole of ~/.codex/config.toml, MCP server env values and
    // bearer tokens included. The master asks it for one field (lib/codex-settings.js
    // configuredEffort), so that field is all that leaves this machine.
    if (method === 'config/read') {
      const c = result && result.config;
      const out = {};
      if (c && c.model_reasoning_effort != null) out.model_reasoning_effort = c.model_reasoning_effort;
      if (c && typeof c.model === 'string' && c.model) out.model = c.model; // the default model's name, for the pill
      return { config: out };
    }
    // The Extensions section's health read (features/01-extensions). Each server
    // row carries every tool's full schema, and the section wants a status and a
    // count, so that is all that leaves the child.
    if (method === 'mcpServerStatus/list') {
      const data = result && Array.isArray(result.data) ? result.data : [];
      return { data: data.map((r) => ({
        name: r && r.name, runtimeStatus: r && r.runtimeStatus != null ? r.runtimeStatus : null, pluginId: (r && r.pluginId) || null,
        authStatus: (r && r.authStatus) || null, toolsError: r && r.toolsError ? String(r.toolsError.message || r.toolsError).slice(0, 400) : null,
        tools: Object.fromEntries(Object.keys((r && r.tools) || {}).slice(0, 500).map((k) => [k, true])),
      })) };
    }
    return result;
  }

  // A call to the shared child outside any turn: the model list, the account's
  // rate limits. Spawns it if nothing has yet.
  async function rpc(spec) {
    const { method, params, timeoutMs } = spec;
    if (spec.engine === 'grok') return grokRpc(spec);
    if (spec.engine === 'antigravity') return agyRpc(spec);
    if (spec.engine !== 'codex') throw refuse(`no rpc for engine ${spec.engine}`, 'BAD_ENGINE');
    if (!CODEX_RPC.has(method)) throw refuse(`codex ${method} is not allowed here`, 'BAD_RUN');
    if (!spec.exe) throw refuse('codex is not installed on this machine', 'BAD_ENGINE');
    if (nativeOn()) {
      const result = codexRpcResult(method, await harness.request(method, params, { timeoutMs: Number(timeoutMs) || cfg.codexRpcMs }, spec));
      const s = harness.servers();
      return { result: result === undefined ? null : result, pid: s ? s.pid : null };
    }
    const server = codexServer(spec);
    await server.init;
    const result = codexRpcResult(method, await codexRequest(server, method, params, Number(timeoutMs) || cfg.codexRpcMs));
    return { result: result === undefined ? null : result, pid: server.pid };
  }

  // Drop the shared Codex child so the next turn spawns one on whatever login is on
  // disk now (an account switch rewrote auth.json; a running app-server read the old
  // one when it started). Running turns are interrupted first, then it goes.
  function recycle(engine) {
    if (engine === 'grok') return grokRecycle();
    if (engine === 'antigravity') return agyRecycle();
    // Native: a promise, settled once the old server is gone (agent/codex-harness.js).
    if (engine === 'codex' && nativeOn()) return harness.recycle();
    if (engine !== 'codex' || !codex || codex.exited) return false;
    const server = codex;
    codex = null; // the next start spawns a fresh one even while this one winds down
    for (const run of runs.values()) if (run.proc === server && !run.finishedAt) codexInterrupt(run);
    timer(() => { if (!server.exited) kill(server.child, 'SIGTERM'); }, 500);
    return true;
  }

  /* ---------------- Grok: one shared `grok agent stdio`, a run per prompt ---------------- */

  let grok = null; // { child, pid, exited, pending, nextId, init, modelState, sessions, stderr }

  function grokServer(spec) {
    if (grok && !grok.exited) return grok;
    let child;
    try {
      // spec.env comes without XAI_API_KEY / GROK_DEPLOYMENT_KEY (capabilities.js
      // engineEnv): turns run on the CLI's own subscription login, never metered.
      child = spawnFn(spec.exe, GROK_ARGS, { cwd: spec.home || undefined, env: spec.env || process.env, shell: /\.(cmd|bat)$/i.test(spec.exe), detached: process.platform !== 'win32' });
    } catch (e) {
      throw refuse(e.message, 'SPAWN_FAILED');
    }
    const server = {
      engine: 'grok',
      child,
      pid: child.pid ?? null,
      exited: false,
      pending: new Map(),  // our rpc id -> { resolve, reject, timer }
      nextId: 1,
      init: null,
      modelState: null,    // initialize's _meta.modelState: the only model catalogue grok has
      sessions: new Map(), // sessionId -> the run serving that session's current prompt
      stderr: [],
    };
    grok = server;
    child.stdin.on('error', () => {});
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        grokRoute(server, m);
      }
    });
    child.stderr.on('data', (d) => {
      server.stderr.push(redact(d));
      if (server.stderr.length > 50) server.stderr.shift();
    });
    const onGone = (code, error) => {
      if (server.exited) return;
      server.exited = true;
      if (grok === server) grok = null;
      const tail = server.stderr.join('').trim();
      const why = redact((error || `grok agent stdio exited${code != null ? ` (code ${code})` : ''}`) + (tail ? `\n\nstderr:\n${tail.slice(-2000)}` : ''));
      for (const [, p] of server.pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error(why), { code: 'GROK_EXITED' })); }
      server.pending.clear();
      for (const run of runs.values()) {
        if (run.proc === server && !run.finishedAt) grokApply(run, run.tr.exit({ error: why }));
      }
    };
    child.on('exit', (code) => onGone(code, null));
    child.on('error', (e) => onGone(null, e && e.message));
    // No `initialized` notification follows on this surface: session/new right after
    // initialize's answer works every time.
    server.init = grokRequest(server, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    }).then((res) => {
      server.modelState = (res && res._meta && res._meta.modelState) || null;
      return res;
    });
    server.init.catch(() => {});
    return server;
  }

  function grokWrite(server, msg) {
    if (server.exited) return false;
    try { server.child.stdin.write(JSON.stringify(msg) + '\n'); return true; } catch { return false; }
  }

  // timeoutMs null = no budget (session/prompt only). A control call that times out
  // kills the child: one wedged session must not hold every other grok chat.
  function grokRequest(server, method, params, timeoutMs = cfg.grokRpcMs) {
    const id = server.nextId++;
    return new Promise((resolve, reject) => {
      const t = timeoutMs ? timer(() => {
        server.pending.delete(id);
        reject(Object.assign(new Error(`grok ${method} timed out after ${timeoutMs}ms`), { code: 'GROK_RPC_TIMEOUT' }));
        if (!server.exited) kill(server.child, 'SIGKILL');
      }, timeoutMs) : null;
      server.pending.set(id, { resolve, reject, timer: t });
      if (!grokWrite(server, { jsonrpc: '2.0', id, method, params })) {
        clearTimeout(t);
        server.pending.delete(id);
        reject(Object.assign(new Error('grok agent stdio is not running'), { code: 'GROK_DOWN' }));
      }
    });
  }

  const grokErr = (e) => {
    if (!e) return 'unknown error';
    const dataCode = e.data && e.data.code;
    return redact(dataCode ? `${e.message} (${dataCode})` : e.message);
  };

  function grokRoute(server, m) {
    if (m.id !== undefined && !m.method) {
      const p = server.pending.get(m.id);
      if (!p) return;
      server.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(Object.assign(new Error(m.error.message || 'grok error'), { code: 'GROK_RPC', data: m.error.data }));
      else p.resolve(m.result);
      return;
    }
    const params = m.params || {};
    const run = params.sessionId ? server.sessions.get(params.sessionId) : null;
    if (m.method && m.id !== undefined) {
      if (!run || run.finishedAt) {
        grokWrite(server, { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'No active Termdeck run for this session' } });
        return;
      }
      grokApply(run, run.tr.request(m.method, params, m.id));
      return;
    }
    if (!m.method || !run || run.finishedAt) return;
    grokTrackExec(run, params.update);
    grokApply(run, run.tr.notification(m));
  }

  // ACP names a shell call kind 'execute' and carries its command in rawInput.
  function grokTrackExec(run, update) {
    if (!update || !update.toolCallId) return;
    const id = update.toolCallId;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null;
      const command = raw && (raw.command || raw.cmd);
      if (command && (update.kind === 'execute' || run.execs.has(id))) run.execs.set(id, Array.isArray(command) ? command.join(' ') : String(command));
      if (['completed', 'failed', 'error', 'cancelled'].includes(update.status)) run.execs.delete(id);
    }
  }

  function grokApply(run, r) {
    for (const w of r.writes) grokWrite(run.proc, w);
    emitAll(run, r.events);
    if (r.ended) grokFinished(run);
  }

  function grokFinished(run) {
    if (run.finishedAt) return;
    run.finishedAt = now();
    clearTimeout(run.timers.orphan);
    clearTimeout(run.timers.watchdog);
    const server = run.proc;
    if (run.sessionKey && server.sessions.get(run.sessionKey) === run) server.sessions.delete(run.sessionKey);
    scheduleRetain(run);
  }

  function grokFail(run, message, detail = null) {
    if (run.finishedAt) return;
    grokApply(run, run.tr.fail(message, detail));
  }

  // session/cancel is a notification: the prompt then resolves with stopReason
  // cancelled. If it does not settle, the child is taken for wedged.
  function grokInterrupt(run) {
    run.abortRequested = true;
    run.tr.abort();
    if (run.finishedAt || run.proc.exited) return;
    if (!run.sessionKey || !run.prompting) return; // prepare sees the flag before the prompt goes out
    reapExecs(run);
    grokWrite(run.proc, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: run.sessionKey } });
    clearTimeout(run.timers.watchdog);
    run.timers.watchdog = timer(() => {
      if (!run.finishedAt && !run.proc.exited) kill(run.proc.child, 'SIGKILL');
    }, cfg.grokAbortWatchdogMs);
  }

  function sharedInterrupt(run) {
    if (run.native) return run.tr.interrupt();
    if (run.antigravity) return agyInterrupt(run);
    return run.grok ? grokInterrupt(run) : codexInterrupt(run);
  }

  // Grok's one out-of-turn read: the model catalogue initialize answered with.
  // ACP has no model list call, so this is it, spawning the child if need be.
  async function grokRpc(spec) {
    if (spec.method !== 'modelState') throw refuse(`grok ${spec.method} is not allowed here`, 'BAD_RUN');
    if (!spec.exe) throw refuse('grok is not installed on this machine', 'BAD_ENGINE');
    const server = grokServer(spec);
    await server.init;
    return { result: server.modelState || null, pid: server.pid };
  }

  // Same as Codex's: a login switch is only read by a fresh child.
  function grokRecycle() {
    if (!grok || grok.exited) return false;
    const server = grok;
    grok = null;
    for (const run of runs.values()) if (run.proc === server && !run.finishedAt) grokInterrupt(run);
    timer(() => { if (!server.exited) kill(server.child, 'SIGTERM'); }, 500);
    return true;
  }

  // grok's session/new answers no path, so the session's folder is looked up under
  // the sessions root: <root>/<group>/<sessionId>/updates.jsonl.
  function grokSessionDir(root, sessionId) {
    if (!root || !sessionId) return null;
    const fs = require('fs');
    const path = require('path');
    let groups = [];
    try { groups = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
    for (const g of groups) {
      if (!g.isDirectory()) continue;
      const dir = path.join(root, g.name, sessionId);
      try { if (fs.statSync(dir).isDirectory()) return dir; } catch {}
    }
    return null;
  }

  // signals.json is what the CLI's own /context meter is built from.
  function grokSignals(dir) {
    if (!dir) return null;
    try {
      const raw = JSON.parse(require('fs').readFileSync(require('path').join(dir, 'signals.json'), 'utf8'));
      const n = (v) => (Number.isFinite(v) ? v : null);
      return { contextTokensUsed: n(raw.contextTokensUsed), contextWindowTokens: n(raw.contextWindowTokens) };
    } catch {
      return null;
    }
  }

  function grokContextWindow(modelState, modelId) {
    const list = (modelState && modelState.availableModels) || [];
    const window = (m) => (m && m._meta && Number.isFinite(m._meta.totalContextTokens) ? m._meta.totalContextTokens : null);
    if (modelId) {
      const hit = list.find((m) => m.modelId === modelId);
      if (window(hit) != null) return window(hit);
    }
    if (list.length === 1 && window(list[0]) != null) return window(list[0]);
    return null;
  }

  // spec: { runId?, exe, env, home, sessionsRoot, sessionId (or null for a new chat),
  //   cwd, content (the ACP prompt blocks), model, effort, modeId, permissionMode }
  function startGrok(spec) {
    const { content, sessionId = null, cwd = null, permissionMode = null, model = null } = spec;
    if (!Array.isArray(content) || !content.length) throw refuse('a run needs message content', 'BAD_RUN');
    if (!spec.exe) throw refuse('grok is not installed on this machine', 'BAD_ENGINE');
    const runId = spec.runId || randomUUID();
    if (runs.has(runId)) throw refuse(`run ${runId} already exists`, 'BAD_RUN');
    if (sessionId && grok && !grok.exited) {
      const busyRun = grok.sessions.get(sessionId);
      if (busyRun && !busyRun.finishedAt) throw refuse('A turn is already running for this session', 'BUSY');
    }
    const server = grokServer(spec);
    const run = {
      runId,
      proc: server,
      shared: true,
      grok: true,
      sessionKey: sessionId,
      execs: new Map(), // toolCallId -> command line of an execute call in flight (reapExecs)
      prompting: false,
      tr: taped(createGrokTranslator({ sessionId }), cfg.tapeDir, 'grok', runId, { sessionId }),
      log: createEventLog({ runId, sessionId, limit: cfg.logLimit, now }),
      subs: new Set(),
      finishedAt: null,
      nextRunId: null,
      abortRequested: false,
      timers: { orphan: null, retain: null, watchdog: null },
      startedAt: now(),
    };
    runs.set(runId, run);
    if (sessionId) server.sessions.set(sessionId, run);
    const started = { type: 'run.started', engine: 'grok' };
    if (model) started.model = model;
    if (cwd) started.cwd = cwd;
    if (permissionMode) started.permissionMode = permissionMode;
    push(run, started);
    if (Number.isFinite(server.pid)) push(run, { type: 'run.process', pid: server.pid });
    armOrphan(run);
    grokPrepare(run, spec).catch((e) => grokFail(run, (e && e.message) || 'Grok could not start the turn'));
    return { runId, pid: server.pid };
  }

  async function grokPrepare(run, spec) {
    const server = run.proc;
    const { cwd = null, content, model = null, effort = null, modeId = null } = spec;
    await server.init;
    let sessionId = run.sessionKey;
    let res;
    if (sessionId) {
      // Load EVERY turn: it re-reads the session folder, so turns a terminal
      // appended in between are picked up. A missing folder is a clean error.
      try {
        res = await grokRequest(server, 'session/load', { sessionId, cwd, mcpServers: [] });
      } catch (e) {
        return grokFail(run, `Could not load grok session: ${grokErr(e)}`, { code: 'GROK_LOAD_FAILED' });
      }
    } else {
      try {
        res = await grokRequest(server, 'session/new', { cwd, mcpServers: [] });
      } catch (e) {
        return grokFail(run, `Could not start grok session: ${grokErr(e)}`, { code: 'GROK_NEW_FAILED' });
      }
      sessionId = res && res.sessionId;
      if (!sessionId) return grokFail(run, 'session/new returned no sessionId', { code: 'GROK_RPC' });
      run.sessionKey = sessionId;
      server.sessions.set(sessionId, run);
    }
    const threadModel = (res && res.models && res.models.currentModelId) || null;
    if (run.abortRequested) return grokFail(run, 'Stopped before the turn began');

    // Both best-effort: a refusal means the turn runs on grok's own default, not
    // that it fails. session/set_mode changes nothing on current builds (the master
    // enforces the mode on each approval) and is sent in case a later one listens.
    if (model || effort) {
      const modelId = model || threadModel;
      if (modelId) {
        try { await grokRequest(server, 'session/set_model', { sessionId, modelId, ...(effort ? { reasoningEffort: effort } : {}) }); } catch {}
      }
    }
    if (modeId) {
      try { await grokRequest(server, 'session/set_mode', { sessionId, modeId }); } catch {}
    }
    if (run.abortRequested) return grokFail(run, 'Stopped before the turn began');

    const dir = grokSessionDir(spec.sessionsRoot, sessionId);
    const usedModel = model || threadModel;
    grokApply(run, run.tr.bound(sessionId, {
      cwd,
      transcriptPath: dir ? require('path').join(dir, 'updates.jsonl') : null,
      window: grokContextWindow(server.modelState, usedModel),
    }));
    if (usedModel) push(run, { type: 'session.info', model: usedModel, ...(cwd ? { cwd } : {}) });
    run.prompting = true;
    grokApply(run, run.tr.prompting());
    grokRequest(server, 'session/prompt', { sessionId, prompt: content }, null)
      .then((result) => grokApply(run, run.tr.promptResolved(result, { signals: grokSignals(dir) })))
      .catch((e) => grokFail(run, grokErr(e)));
    return undefined;
  }

  /* ---------------- Antigravity: one `agy acp` per chat, a run per prompt ---------------- */

  // Unlike Grok's one shared child, each chat gets its own: `agy acp` holds a
  // session/prompt open for as long as anything it started is still running, and
  // the only cure for one that will not end is killing its process, which must not
  // take the machine's other chats with it. A child stays warm for follow-ups and
  // is reaped when idle. History is the journal this file writes next to each turn
  // (lib/antigravity-journal.js): agy's own store is SQLite and is never read.

  const agyAll = new Set();       // every live child
  const agyBySession = new Map(); // sessionId -> the child holding that chat
  let agyCatalogue = null;        // { availableModels, configModels, currentModelId, contextWindow }
  let agyCommands = null;         // the newest available_commands_update, [{ name, description }]
  let agySync = { running: null, lastAt: 0, again: null };

  const agyLive = () => [...agyAll].filter((s) => !s.exited);
  // The journal is history, not the turn: a write that fails (a full disk, a folder
  // removed under it) must not take the run, or the agent, down with it.
  const agyLog = (server, fn) => { if (server && server.journal) { try { fn(server.journal); } catch {} } };
  // Whether agy turned out to be signed in, for the machine card (capabilities.js
  // antigravityLogin reads it). Only a session call can tell.
  let agyLoginSeen = null;
  function agyNoteLogin(root, loggedIn, authMethod) {
    const key = `${loggedIn}:${authMethod || ''}`;
    if (!root || agyLoginSeen === key) return;
    agyLoginSeen = key;
    try {
      const fs = require('fs');
      const file = require('path').join(require('path').dirname(root), 'login.json');
      fs.mkdirSync(require('path').dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ loggedIn, authMethod: authMethod || null }));
      fs.renameSync(`${file}.tmp`, file);
    } catch {}
  }
  const agyReady = () => !!(agyEvents && agyJournal);

  function agyNoteCatalogue(server, res, root) {
    const models = res && res.models;
    const opts = res && Array.isArray(res.configOptions) ? res.configOptions : null;
    if (!models && !opts) return;
    const modelOpt = opts && opts.find((o) => o && o.id === 'model');
    const next = {
      availableModels: models && Array.isArray(models.availableModels) ? models.availableModels.map((m) => ({ modelId: m.modelId, name: m.name || m.modelId })) : (agyCatalogue && agyCatalogue.availableModels) || [],
      configModels: modelOpt && Array.isArray(modelOpt.options) ? modelOpt.options.map((o) => ({ value: o.value, name: o.name || o.value })) : (agyCatalogue && agyCatalogue.configModels) || null,
      currentModelId: (models && models.currentModelId) || (agyCatalogue && agyCatalogue.currentModelId) || null,
      contextWindow: server.contextWindow || (agyCatalogue && agyCatalogue.contextWindow) || null,
      // The account's plan ("Google AI Pro"), which agent/limits.js puts on the quota.
      tier: agyTier(res) || (agyCatalogue && agyCatalogue.tier) || null,
      // The slash commands agy announced (available_commands_update), for the catalogue.
      commands: agyCommands || (agyCatalogue && agyCatalogue.commands) || null,
    };
    if (!next.availableModels.length) return;
    agyCatalogue = next;
    agySaveCatalogue(root);
  }

  function agyTier(res) {
    const t = res && res._meta && res._meta.antigravity && res._meta.antigravity.tier;
    return t && typeof t.name === 'string' && t.name ? { name: t.name.slice(0, 60), id: typeof t.id === 'string' ? t.id.slice(0, 60) : null } : null;
  }

  // agy announces its commands (built-ins like /goal and /compact, and every skill)
  // on each session it opens. Only names and one-line descriptions are kept, capped,
  // and only when the set changed.
  function agyNoteCommands(server, list) {
    if (!Array.isArray(list)) return;
    const commands = list
      .filter((c) => c && typeof c.name === 'string' && /^[A-Za-z0-9][\w:.-]{0,63}$/.test(c.name))
      .slice(0, 200)
      .map((c) => ({ name: c.name, description: typeof c.description === 'string' ? c.description.slice(0, 300) : '' }));
    if (!commands.length) return;
    agyCommands = commands;
    // The announcement lands before session/new's reply is handled, so on a first
    // run there is no catalogue yet: agyNoteCatalogue picks agyCommands up then.
    const base = agyCatalogue || agyLoadCatalogue(server.spec.sessionsRoot);
    if (!base) return;
    if (JSON.stringify(base.commands || null) === JSON.stringify(commands)) { agyCatalogue = base; return; }
    agyCatalogue = { ...base, commands };
    agySaveCatalogue(server.spec.sessionsRoot);
  }

  // Kept beside the journals so a restarted agent can answer the model list without
  // opening a chat (a probe session would leave an empty conversation behind).
  const agyCatalogueFile = (root) => (root ? require('path').join(require('path').dirname(root), 'models.json') : null);
  function agySaveCatalogue(root) {
    const file = agyCatalogueFile(root);
    if (!file || !agyCatalogue) return;
    try {
      const fs = require('fs');
      fs.mkdirSync(require('path').dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(agyCatalogue));
      fs.renameSync(`${file}.tmp`, file);
    } catch {}
  }
  function agyLoadCatalogue(root) {
    const file = agyCatalogueFile(root);
    if (!file) return null;
    try {
      const c = JSON.parse(require('fs').readFileSync(file, 'utf8'));
      return c && Array.isArray(c.availableModels) && c.availableModels.length ? c : null;
    } catch {
      return null;
    }
  }

  function agySpawn(spec, cwd) {
    let child;
    try {
      child = spawnFn(spec.exe, AGY_ARGS, { cwd: cwd || spec.home || undefined, env: spec.env || process.env, shell: /\.(cmd|bat)$/i.test(spec.exe), detached: process.platform !== 'win32' });
    } catch (e) {
      throw refuse(e.message, 'SPAWN_FAILED');
    }
    const server = {
      engine: 'antigravity',
      child,
      pid: child.pid ?? null,
      exited: false,
      pending: new Map(),  // our rpc id -> { resolve, reject, timer }
      nextId: 1,
      init: null,
      sessionId: null,
      opened: false,       // the session is open on this child (new, resumed or loaded)
      run: null,           // the run serving the current prompt
      journal: null,
      lastPromptId: null,  // work after a turn's end is journalled under its last id
      used: null,          // usage_update.used: context occupancy
      contextWindow: null, // usage_update.size
      collect: null,       // an import's replay frames (agySyncPass)
      spec,
      timers: { idle: null },
      idleSince: null,
      stderr: [],
    };
    agyAll.add(server);
    child.stdin.on('error', () => {});
    // A streaming decoder: a multi-byte character split across two chunks would
    // otherwise come out as two replacement characters.
    const decoder = new (require('string_decoder').StringDecoder)('utf8');
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += decoder.write(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; } // a sign-in hint or other plain text
        agyRoute(server, m);
      }
    });
    child.stderr.on('data', (d) => {
      server.stderr.push(redact(d));
      if (server.stderr.length > 50) server.stderr.shift();
    });
    const onGone = (code, error) => {
      if (server.exited) return;
      server.exited = true;
      agyAll.delete(server);
      if (server.sessionId && agyBySession.get(server.sessionId) === server) agyBySession.delete(server.sessionId);
      clearTimeout(server.timers.idle);
      const tail = server.stderr.join('').trim();
      const why = redact((error || `agy acp exited${code != null ? ` (code ${code})` : ''}`) + (tail ? `\n\nstderr:\n${tail.slice(-2000)}` : ''));
      for (const [, p] of server.pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error(why), { code: 'AGY_EXITED' })); }
      server.pending.clear();
      const run = server.run;
      if (run && !run.finishedAt) agyApply(run, run.tr.exit({ error: why }));
      agyLog(server, (j) => j.close());
    };
    child.on('exit', (code) => onGone(code, null));
    child.on('error', (e) => onGone(null, e && e.message));
    server.init = agyRequest(server, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'termdeck', title: 'Termdeck', version: AGENT_VERSION },
    });
    server.init.catch(() => {});
    return server;
  }

  function agyWrite(server, msg) {
    if (server.exited) return false;
    try { server.child.stdin.write(JSON.stringify(msg) + '\n'); return true; } catch { return false; }
  }

  // timeoutMs null = no budget (session/prompt only). A control call that times out
  // kills the child: it is this chat's alone.
  function agyRequest(server, method, params, timeoutMs = cfg.agyRpcMs) {
    const id = server.nextId++;
    return new Promise((resolve, reject) => {
      const t = timeoutMs ? timer(() => {
        server.pending.delete(id);
        reject(Object.assign(new Error(`agy ${method} timed out after ${timeoutMs}ms`), { code: 'AGY_RPC_TIMEOUT' }));
        if (!server.exited) kill(server.child, 'SIGKILL');
      }, timeoutMs) : null;
      server.pending.set(id, { resolve, reject, timer: t });
      if (!agyWrite(server, { jsonrpc: '2.0', id, method, params })) {
        clearTimeout(t);
        server.pending.delete(id);
        reject(Object.assign(new Error('agy acp is not running'), { code: 'AGY_DOWN' }));
      }
    });
  }

  const agyErr = (e) => redact((e && e.message) || 'unknown error');
  const agyNeedsAuth = (e) => !!e && (e.rpcCode === -32000 || /authentication required/i.test(e.message || ''));

  // agy uses a Gemini API key only when its own settings say so (modelProvider
  // "gemini"); a key that merely sits in the environment is not a sign-in.
  function agyKeyMode(spec) {
    const env = spec.env || process.env;
    if (!env.GEMINI_API_KEY) return false;
    try {
      const file = require('path').join(spec.home || require('os').homedir(), '.gemini', 'antigravity-cli', 'settings.json');
      return JSON.parse(require('fs').readFileSync(file, 'utf8')).modelProvider === 'gemini';
    } catch {
      return false;
    }
  }

  // A session call, signed in on the way if that is all it lacked.
  async function agySessionCall(server, method, params, timeoutMs = cfg.agyRpcMs) {
    const root = server.spec && server.spec.sessionsRoot;
    try {
      const res = await agyRequest(server, method, params, timeoutMs);
      agyNoteLogin(root, true, server.keyAuth ? 'gemini-api-key' : 'google');
      return res;
    } catch (e) {
      if (!agyNeedsAuth(e)) throw e;
      if (!agyKeyMode(server.spec)) {
        agyNoteLogin(root, false, null);
        throw Object.assign(new Error('Antigravity is not signed in on this machine. Sign in from Settings, Machines (or run `agy` on the machine once).'), { code: 'AGY_AUTH' });
      }
      await agyRequest(server, 'authenticate', { methodId: 'gemini-api-key' });
      server.keyAuth = true;
      const res = await agyRequest(server, method, params, timeoutMs);
      agyNoteLogin(root, true, 'gemini-api-key');
      return res;
    }
  }

  const AGY_JOURNALLED = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);

  function agyRoute(server, m) {
    if (m.id !== undefined && !m.method) {
      const p = server.pending.get(m.id);
      if (!p) return;
      server.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(Object.assign(new Error(m.error.message || 'agy error'), { code: 'AGY_RPC', rpcCode: m.error.code, data: m.error.data }));
      else p.resolve(m.result);
      return;
    }
    const params = m.params || {};
    const run = server.run && !server.run.finishedAt ? server.run : null;
    if (m.method && m.id !== undefined) {
      if (!run) {
        // Nobody is on this chat to answer: work a finished turn left running asks
        // into the void, and gets a refusal rather than a hang.
        const options = Array.isArray(params.options) ? params.options : null;
        agyWrite(server, m.method === 'session/request_permission' && options
          ? { jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } }
          : { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'No active Termdeck run for this session' } });
        return;
      }
      agyApply(run, run.tr.request(m.method, params, m.id));
      return;
    }
    const update = params.update;
    if (!m.method || !update || typeof update.sessionUpdate !== 'string') return;
    if (update.sessionUpdate === 'available_commands_update') { agyNoteCommands(server, update.availableCommands); return; }
    if (server.collect) { server.collect.push(m); return; }
    if (update.sessionUpdate === 'usage_update') {
      if (Number.isFinite(update.used)) server.used = update.used;
      if (Number.isFinite(update.size) && update.size > 0) {
        server.contextWindow = update.size;
        if (agyCatalogue && agyCatalogue.contextWindow !== update.size) { agyCatalogue.contextWindow = update.size; agySaveCatalogue(server.spec.sessionsRoot); }
      }
    }
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title) {
      agyLog(server, (j) => j.summary({ title: update.title }));
    }
    // The journal takes a turn's frames, and whatever a finished turn's background
    // work still says (agy answers again by itself when such a task ends): that is
    // written under the last turn so it is not lost, and no run is invented for it.
    const prompting = run && run.prompting;
    if (AGY_JOURNALLED.has(update.sessionUpdate) && (prompting || (!run && server.lastPromptId))) {
      agyLog(server, (j) => j.update(update, { promptId: prompting ? run.promptId : server.lastPromptId, totalTokens: server.used, contextWindow: server.contextWindow }));
    }
    if (!run) return;
    agyTrackExec(run, update);
    agyApply(run, run.tr.notification(m));
  }

  // The command line of an execute call in flight, for reapExecs.
  function agyTrackExec(run, update) {
    const id = update.toolCallId;
    if (!id || (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')) return;
    const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null;
    const command = raw && (raw.CommandLine || raw.command);
    if (command && (update.kind === 'execute' || run.execs.has(id))) run.execs.set(id, String(command));
    if (['completed', 'failed', 'error', 'cancelled'].includes(update.status)) run.execs.delete(id);
  }

  function agyApply(run, r) {
    for (const w of r.writes) agyWrite(run.proc, w);
    emitAll(run, r.events);
    if (r.ended) agyFinished(run, r.journal || null);
  }

  function agyFinished(run, closing) {
    if (run.finishedAt) return;
    run.finishedAt = now();
    clearTimeout(run.timers.orphan);
    clearTimeout(run.timers.watchdog);
    const server = run.proc;
    if (server.run === run) server.run = null;
    if (run.prompting) {
      agyLog(server, (j) => {
        // The last usage_update lands after the turn's final chunk, so the closing
        // line is the only one that can carry the occupancy the turn ended on.
        j.turnCompleted({ promptId: run.promptId, stopReason: (closing && closing.stopReason) || 'error', usage: (closing && closing.usage) || null, totalTokens: server.used, contextWindow: server.contextWindow });
        j.summary({});
      });
    }
    scheduleRetain(run);
    agyIdle(server);
  }

  function agyFail(run, message, detail = null) {
    if (run.finishedAt) return;
    agyApply(run, run.tr.fail(message, detail));
  }

  // The chat's child goes quiet: keep it for a follow-up, but not forever and not
  // too many of them.
  function agyIdle(server) {
    clearTimeout(server.timers.idle);
    if (server.exited) return;
    // No chat ever opened on it (the start failed before a session existed): nothing to keep warm.
    if (!server.sessionId) return agyReap(server);
    server.idleSince = now();
    server.timers.idle = timer(() => { if (!server.run) agyReap(server); }, cfg.agyIdleMs);
    const idle = agyLive().filter((s) => !s.run && s.idleSince != null).sort((a, b) => a.idleSince - b.idleSince);
    while (idle.length > cfg.agyMaxIdle) agyReap(idle.shift());
  }

  // Closing stdin is agy's own clean exit; the signals are for one that ignores it.
  function agyReap(server) {
    clearTimeout(server.timers.idle);
    if (server.exited) return;
    if (server.sessionId && agyBySession.get(server.sessionId) === server) agyBySession.delete(server.sessionId);
    try { server.child.stdin.end(); } catch {}
    timer(() => { if (!server.exited) kill(server.child, 'SIGTERM'); }, 2000);
    timer(() => { if (!server.exited) kill(server.child, 'SIGKILL'); }, 2000 + cfg.killGraceMs);
  }

  // session/cancel is a notification: the prompt then resolves `cancelled`. One that
  // does not settle has its child killed, which ends this chat's turn and no other.
  function agyInterrupt(run) {
    run.abortRequested = true;
    run.tr.abort();
    if (run.finishedAt || run.proc.exited) return;
    if (!run.sessionKey || !run.prompting) return; // prepare sees the flag before the prompt goes out
    reapExecs(run);
    agyWrite(run.proc, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: run.sessionKey } });
    clearTimeout(run.timers.watchdog);
    run.timers.watchdog = timer(() => {
      if (!run.finishedAt && !run.proc.exited) kill(run.proc.child, 'SIGKILL');
    }, cfg.agyAbortWatchdogMs);
  }

  const agyPromptText = (content) => (Array.isArray(content) ? content : [])
    .map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n');

  // The project as it is before a turn, or null: not a git repo, no git, or not
  // ready in cfg.agyCheckpointMs (then it is dropped, never written late).
  function agyCheckpoint(cwd) {
    if (!agyCheckpoints || !cwd) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      const t = timer(() => { if (!done) { done = true; resolve(null); } }, cfg.agyCheckpointMs);
      agyCheckpoints.snapshot(cwd).then((r) => r, () => null).then((r) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(r);
      });
    });
  }

  // The image blocks of a prompt (checked on the master, lib/image-check.js), for the journal.
  const agyPromptImages = (content) => (Array.isArray(content) ? content : []).filter((b) => b && b.type === 'image' && typeof b.data === 'string');

  // One session/prompt, as the turn's opening or as a steer. Only the newest
  // request's answer ends the run: agy resolves the one before it at once.
  function agyPrompt(run, content) {
    const server = run.proc;
    const seq = ++run.promptSeq;
    agyRequest(server, 'session/prompt', { sessionId: run.sessionKey, prompt: content }, null)
      .then((result) => {
        if (run.finishedAt) return;
        agyApply(run, run.tr.promptResolved(result, { superseded: seq !== run.promptSeq }));
      })
      .catch((e) => { if (seq === run.promptSeq) agyFail(run, agyErr(e)); });
  }

  // A message for a running turn. agy takes it as part of that turn; in the journal
  // and in the stream it opens a new bubble after the user's new line.
  function agySteer(run, content) {
    if (run.finishedAt || run.proc.exited) throw refuse('the turn is over', 'NO_RUN');
    if (!run.prompting) throw refuse('the turn has not started yet; the message waits for it', 'STEER_BUSY');
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const text = agyPromptText(blocks);
    const images = agyPromptImages(blocks);
    if (!text.trim() && !images.length) throw refuse('a steer needs message text', 'BAD_RUN');
    const server = run.proc;
    const promptId = randomUUID();
    agyApply(run, run.tr.steered(promptId));
    run.promptId = promptId;
    server.lastPromptId = promptId;
    agyLog(server, (j) => j.user(text, { modelId: run.model || undefined, images }));
    agyPrompt(run, blocks);
    return { ok: true };
  }

  // spec: { runId?, exe, env, home, sessionsRoot, sessionId (or null for a new chat),
  //   cwd, content (the ACP prompt blocks), model, effort, modeId, permissionMode }
  function startAntigravity(spec) {
    const { content, sessionId = null, cwd = null, permissionMode = null, model = null } = spec;
    if (!agyReady()) throw refuse('this agent is still updating; Antigravity turns start once it has', 'BAD_ENGINE');
    if (!Array.isArray(content) || !content.length) throw refuse('a run needs message content', 'BAD_RUN');
    if (!spec.exe) throw refuse('agy is not installed on this machine', 'BAD_ENGINE');
    const runId = spec.runId || randomUUID();
    if (runs.has(runId)) throw refuse(`run ${runId} already exists`, 'BAD_RUN');
    let server = sessionId ? agyBySession.get(sessionId) : null;
    if (server && server.exited) server = null;
    if (server && server.run && !server.run.finishedAt) throw refuse('A turn is already running for this session', 'BUSY');
    if (!server) server = agySpawn(spec, cwd);
    else { server.spec = spec; clearTimeout(server.timers.idle); server.idleSince = null; }
    const run = {
      runId,
      proc: server,
      shared: true, // the run owns no process: the chat's child outlives it
      antigravity: true,
      sessionKey: sessionId,
      execs: new Map(), // toolCallId -> command line of an execute call in flight (reapExecs)
      prompting: false,
      promptId: null,
      promptSeq: 0,
      model,
      tr: taped(agyEvents.createAntigravityTranslator({ sessionId }), cfg.tapeDir, 'antigravity', runId, { sessionId }),
      log: createEventLog({ runId, sessionId, limit: cfg.logLimit, now }),
      subs: new Set(),
      finishedAt: null,
      nextRunId: null,
      abortRequested: false,
      timers: { orphan: null, retain: null, watchdog: null },
      startedAt: now(),
    };
    runs.set(runId, run);
    server.run = run;
    const started = { type: 'run.started', engine: 'antigravity' };
    if (model) started.model = model;
    if (cwd) started.cwd = cwd;
    if (permissionMode) started.permissionMode = permissionMode;
    push(run, started);
    if (Number.isFinite(server.pid)) push(run, { type: 'run.process', pid: server.pid });
    armOrphan(run);
    agyPrepare(run, spec).catch((e) => agyFail(run, (e && e.message) || 'Antigravity could not start the turn', e && e.code ? { code: e.code } : null));
    return { runId, pid: server.pid };
  }

  async function agyPrepare(run, spec) {
    const server = run.proc;
    const { cwd = null, content, model = null, effort = null, modeId = null } = spec;
    try {
      await server.init;
    } catch (e) {
      return agyFail(run, `Could not start agy: ${agyErr(e)}`, { code: 'AGY_INIT_FAILED' });
    }
    let sessionId = run.sessionKey;
    let res = null;
    if (!sessionId) {
      try {
        res = await agySessionCall(server, 'session/new', { cwd, mcpServers: [] });
      } catch (e) {
        return agyFail(run, e.code === 'AGY_AUTH' ? e.message : `Could not start an Antigravity chat: ${agyErr(e)}`, { code: e.code === 'AGY_AUTH' ? 'AGY_AUTH' : 'AGY_NEW_FAILED' });
      }
      sessionId = res && res.sessionId;
      if (!sessionId) return agyFail(run, 'session/new returned no sessionId', { code: 'AGY_RPC' });
      run.sessionKey = sessionId;
    } else if (!server.opened) {
      // resume reopens the chat without replaying it. An older build without it
      // gets load, whose replay the translator ignores (nothing is prompting yet).
      try {
        res = await agySessionCall(server, 'session/resume', { sessionId, cwd, mcpServers: [] });
      } catch (e) {
        if (e.code === 'AGY_AUTH') return agyFail(run, e.message, { code: 'AGY_AUTH' });
        if (e.rpcCode === -32002) return agyFail(run, 'This chat is no longer in Antigravity on this machine', { code: 'AGY_SESSION_MISSING' });
        if (server.exited) return agyFail(run, `Could not reopen the Antigravity chat: ${agyErr(e)}`, { code: 'AGY_LOAD_FAILED' });
        try {
          res = await agySessionCall(server, 'session/load', { sessionId, cwd, mcpServers: [] }, cfg.agyLoadMs);
        } catch (e2) {
          return agyFail(run, e2.rpcCode === -32002 ? 'This chat is no longer in Antigravity on this machine' : `Could not reopen the Antigravity chat: ${agyErr(e2)}`, { code: e2.rpcCode === -32002 ? 'AGY_SESSION_MISSING' : 'AGY_LOAD_FAILED' });
        }
      }
    }
    if (!server.opened) {
      server.opened = true;
      server.sessionId = sessionId;
      agyBySession.set(sessionId, server);
    }
    agyNoteCatalogue(server, res, spec.sessionsRoot);
    if (run.abortRequested) return agyFail(run, 'Stopped before the turn began');

    // The model does not stick to a chat across reopenings (it falls back to the
    // account default), so it is set every turn. A refusal is told, not fatal: the
    // turn then runs on whatever agy has.
    let usedModel = model || null;
    if (model) {
      try {
        await agyRequest(server, 'session/set_config_option', { sessionId, configId: 'model', value: String(model) });
      } catch (e) {
        usedModel = null;
        push(run, { type: 'notice', level: 'warn', code: 'model-unavailable', message: `Antigravity would not switch to ${model}: ${agyErr(e)}` });
      }
    }
    if (effort) {
      try { await agyRequest(server, 'session/set_config_option', { sessionId, configId: 'thought_level', value: String(effort) }); } catch {}
    }
    if (modeId) {
      try { await agyRequest(server, 'session/set_mode', { sessionId, modeId }); } catch {}
    }
    if (run.abortRequested) return agyFail(run, 'Stopped before the turn began');

    if (!server.journal) {
      try {
        server.journal = agyJournal.openJournal({ root: spec.sessionsRoot, sessionId, now });
      } catch (e) {
        return agyFail(run, `Could not open the chat history file: ${agyErr(e)}`, { code: 'AGY_JOURNAL' });
      }
    }
    const journal = server.journal;
    const fresh = !spec.sessionId;
    agyLog(server, (j) => j.summary({ cwd, ...(usedModel ? { model: usedModel } : {}), ...(effort ? { effort } : {}), ...(fresh ? { source: 'termdeck' } : {}) }));
    agyApply(run, run.tr.bound(sessionId, { cwd, transcriptPath: journal.updatesPath, window: server.contextWindow || (agyCatalogue && agyCatalogue.contextWindow) || null }));
    if (run.finishedAt) return undefined;
    if (usedModel) push(run, { type: 'session.info', model: usedModel, ...(cwd ? { cwd } : {}) });
    run.promptId = randomUUID();
    server.lastPromptId = run.promptId;
    const ck = await agyCheckpoint(cwd);
    if (run.finishedAt) return undefined;
    if (run.abortRequested) return agyFail(run, 'Stopped before the turn began');
    if (ck) agyLog(server, (j) => j.checkpoint({ checkpointId: run.promptId, tree: ck.tree, root: ck.root }));
    agyLog(server, (j) => j.user(agyPromptText(content), { modelId: usedModel || undefined, images: agyPromptImages(content) }));
    run.prompting = true;
    agyApply(run, run.tr.prompting(run.promptId));
    agyPrompt(run, content);
    return undefined;
  }

  // `agy models` prints "slug  Label" lines and needs no chat. Signed out, it says
  // so and the catalogue stays empty.
  function agyModelsCli(spec) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnFn(spec.exe, ['models'], { cwd: spec.home || undefined, env: spec.env || process.env, shell: /\.(cmd|bat)$/i.test(spec.exe) });
      } catch {
        return resolve(null);
      }
      let text = '';
      const done = (v) => { clearTimeout(t); resolve(v); };
      const t = timer(() => { kill(child, 'SIGKILL'); done(null); }, cfg.agyRpcMs);
      child.stdout.on('data', (d) => { text += d; });
      child.stderr.on('data', () => {});
      child.on('error', () => done(null));
      child.on('exit', (code) => {
        if (code !== 0) return done(null);
        const models = parseAgyModels(text);
        done(models.length ? models : null);
      });
    });
  }

  const agyModelsTry = { at: 0, running: null };

  // The out-of-turn door: the model catalogue, and the import of outside chats.
  async function agyRpc(spec) {
    if (!spec.exe) throw refuse('agy is not installed on this machine', 'BAD_ENGINE');
    if (spec.method === 'modelState') {
      if (!agyCatalogue) agyCatalogue = agyLoadCatalogue(spec.sessionsRoot);
      // `agy models` takes seconds to say it is signed out, and the picker asks on
      // every open: one call at a time, and a failed one is not repeated at once.
      if (!agyCatalogue && !(agyModelsTry.at && now() - agyModelsTry.at < cfg.agyModelsRetryMs)) {
        if (!agyModelsTry.running) {
          agyModelsTry.running = agyModelsCli(spec).finally(() => { agyModelsTry.running = null; agyModelsTry.at = now(); });
        }
        const models = await agyModelsTry.running;
        if (models && !agyCatalogue) { agyCatalogue = { availableModels: models, configModels: null, currentModelId: null, contextWindow: null }; agySaveCatalogue(spec.sessionsRoot); }
      }
      return { result: agyCatalogue || { availableModels: [], configModels: null, currentModelId: null, contextWindow: null }, pid: null };
    }
    if (spec.method === 'syncSessions') return { result: await agySyncSessions(spec), pid: null };
    throw refuse(`antigravity ${spec.method} is not allowed here`, 'BAD_RUN');
  }

  // Chats made in the agy terminal UI or an editor: session/list names them and
  // session/load replays one, which lib/antigravity-journal.js writes as a journal.
  // Rate limited here, so the master may ask as often as it likes.
  function agySyncSessions(spec, force = false) {
    if (!agyReady()) return Promise.resolve({ listed: 0, imported: 0, skipped: 0 });
    if (agySync.running) return agySync.running;
    if (!force && agySync.lastAt && now() - agySync.lastAt < cfg.agySyncMinMs) return Promise.resolve({ listed: 0, imported: 0, skipped: 0, throttled: true });
    agySync.lastAt = now();
    clearTimeout(agySync.again);
    agySync.running = agySyncPass(spec)
      .catch((e) => ({ listed: 0, imported: 0, skipped: 0, error: agyErr(e), ...(e && e.code === 'AGY_AUTH' ? { signedOut: true } : {}) }))
      .then((r) => {
        agySync.running = null;
        if (r.backlog) agySync.again = timer(() => { agySyncSessions(spec, true).catch(() => {}); }, cfg.agyImportAgainMs);
        return r;
      });
    return agySync.running;
  }

  // A chat listed but not replayed yet has this beside its (empty) journal.
  const agyPendingFile = (root, sessionId) => require('path').join(agyJournal.sessionDir(root, sessionId), '.import-pending');
  // An imported journal is as old as the chat, not as old as the import: a file
  // written just now would sort first and read as another client writing it.
  function agyBackdate(root, sessionId, ms) {
    if (!Number.isFinite(ms)) return;
    try { require('fs').utimesSync(require('path').join(agyJournal.sessionDir(root, sessionId), 'updates.jsonl'), ms / 1000, ms / 1000); } catch {}
  }

  async function agySyncPass(spec) {
    const fs = require('fs');
    const root = spec.sessionsRoot;
    if (!root) return { listed: 0, imported: 0, skipped: 0 };
    const server = agySpawn(spec, spec.home);
    const out = { listed: 0, imported: 0, skipped: 0 };
    try {
      await server.init;
      const listed = [];
      let cursor;
      for (let page = 0; page < 20; page++) {
        const res = await agySessionCall(server, 'session/list', cursor ? { cursor } : {});
        for (const s of (res && res.sessions) || []) if (s && typeof s.sessionId === 'string') listed.push(s);
        cursor = res && res.nextCursor;
        if (!cursor) break;
      }
      out.listed = listed.length;
      listed.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      let replayed = 0;
      for (const s of listed) {
        const holder = agyBySession.get(s.sessionId);
        if (holder && !holder.exited) { out.skipped += 1; continue; } // ours, live: its journal is being written
        const summary = agyJournal.readSummary(root, s.sessionId);
        const seen = summary && summary.termdeck && summary.termdeck.listUpdatedAt;
        const pending = agyPendingFile(root, s.sessionId);
        const stub = !!pending && fs.existsSync(pending);
        if (seen && seen === s.updatedAt && !stub) { out.skipped += 1; continue; }
        const at = Date.parse(s.updatedAt || '');
        const busyElsewhere = Number.isFinite(at) && now() - at < cfg.agyImportQuietMs;
        if (replayed >= cfg.agyImportMax || busyElsewhere) {
          // Listed in the sidebar now, filled in by a later pass (the marker says so).
          if (!summary) {
            agyJournal.importReplay({ root, sessionId: s.sessionId, frames: [], listed: { title: s.title, cwd: s.cwd, updatedAt: s.updatedAt }, now });
            try {
              fs.mkdirSync(agyJournal.sessionDir(root, s.sessionId), { recursive: true });
              fs.writeFileSync(pending, '');
              fs.writeFileSync(require('path').join(agyJournal.sessionDir(root, s.sessionId), 'updates.jsonl'), '', { flag: 'a' });
            } catch {}
            agyBackdate(root, s.sessionId, at);
          }
          out.backlog = true;
          continue;
        }
        replayed += 1;
        server.collect = [];
        let frames = null;
        try {
          await agySessionCall(server, 'session/load', { sessionId: s.sessionId, cwd: s.cwd || spec.home, mcpServers: [] }, cfg.agyLoadMs);
          frames = server.collect;
        } catch (e) {
          if (server.exited) throw e;
        } finally {
          server.collect = null;
        }
        if (!frames) { out.skipped += 1; continue; }
        const r = agyJournal.importReplay({ root, sessionId: s.sessionId, frames, listed: { title: s.title, cwd: s.cwd, updatedAt: s.updatedAt }, now });
        try { fs.rmSync(pending, { force: true }); } catch {}
        if (r && r.written && r.written !== 'unchanged') { out.imported += 1; agyBackdate(root, s.sessionId, at); } else out.skipped += 1;
        try { await agyRequest(server, 'session/close', { sessionId: s.sessionId }, 10_000); } catch { if (server.exited) throw new Error('agy acp exited during the import'); }
      }
      return out;
    } finally {
      agyReap(server);
    }
  }

  // A login switch is only read by a fresh child.
  function agyRecycle() {
    agyModelsTry.at = 0; // a catalogue that failed signed out is asked for again at once
    agyLoginSeen = null; // a new sign-in is news; the next verdict is written again
    const live = agyLive();
    if (!live.length) return false;
    for (const server of live) {
      if (server.run && !server.run.finishedAt) agyInterrupt(server.run);
      timer(() => agyReap(server), 500);
    }
    agyCatalogue = null;
    return true;
  }

  function agyShutdown() {
    clearTimeout(agySync.again);
    for (const server of [...agyAll]) {
      clearTimeout(server.timers.idle);
      agyLog(server, (j) => j.close());
      server.journal = null; // the exit that follows has nothing left to write to
      if (!server.exited) kill(server.child, 'SIGKILL');
    }
  }

  // The shared children and their pids: the master tells its own app-server apart
  // from a terminal's by this when it reads who holds a thread.
  const servers = () => ({
    codex: nativeOn() ? harness.servers() : codex && !codex.exited ? { pid: codex.pid, threads: [...codex.threads.keys()] } : null,
    grok: grok && !grok.exited ? { pid: grok.pid, sessions: [...grok.sessions.keys()] } : null,
    antigravity: agyLive().length ? { pids: agyLive().map((s) => s.pid), sessions: agyLive().map((s) => s.sessionId).filter(Boolean) } : null,
  });

  function need(runId) {
    const run = runs.get(runId);
    if (!run) throw refuse(`no such run ${runId}`, 'NO_RUN');
    return run;
  }

  // Replay everything after `afterSeq`, then stream live. A reader further behind
  // than the log holds is told so with `gap`, and rereads the transcript.
  function subscribe(runId, afterSeq, sink) {
    const run = need(runId);
    const sub = { runId, sink, pending: [], timer: null };
    const missed = run.log.since(Number(afterSeq) || 0);
    if (missed === null) sink({ runId, gap: true, seq: run.log.seq });
    else if (missed.length) sink({ runId, events: missed });
    run.subs.add(sub);
    clearTimeout(run.timers.orphan);
    return () => {
      if (!run.subs.delete(sub)) return;
      flush(sub);
      armOrphan(run);
    };
  }

  function answer(runId, requestId, decision) {
    const run = need(runId);
    if (run.native) return run.tr.answer(requestId, decision);
    if (run.codex) return codexApply(run, run.tr.answer(requestId, decision));
    if (run.grok) return grokApply(run, run.tr.answer(requestId, decision));
    if (run.antigravity) return agyApply(run, run.tr.answer(requestId, decision));
    apply(run, run.tr.answer(requestId, decision));
  }

  function armSteer(run) {
    clearTimeout(run.timers.steer);
    run.timers.steer = timer(() => apply(run, run.tr.expire()), cfg.steerMaxMs);
  }

  function steer(runId, content) {
    const run = need(runId);
    if (run.native) return run.tr.steer(content);
    if (run.codex) return codexSteer(run, content);
    // ACP has no mid-turn input: the master queues the message for the next turn.
    if (run.grok) throw refuse('Grok cannot take a message mid-turn', 'STEER_UNSUPPORTED');
    if (run.antigravity) return agySteer(run, content);
    if (run.finishedAt || run.proc.exited) throw refuse('the turn is over', 'NO_RUN');
    // priority 'now' would abort the running sub-agents and discard their work
    // (lib/claude-events.js agentCalls). The master queues on this code instead.
    if (run.tr.agentCallsInFlight) throw refuse('a sub-agent is running; the message waits for the turn', 'STEER_BUSY');
    run.tr.steer();
    armSteer(run);
    write(run.proc, { type: 'user', priority: 'now', message: { role: 'user', content } });
  }

  // A user's follow-up, written into a CLI whose last turn is over (a shell host)
  // instead of starting a second CLI on the same transcript. Answers the new run.
  function submit(runId, content, thinking = null) {
    if (need(runId).shared) throw refuse('a shared-child turn starts with start, on its session', 'BAD_ENGINE');
    const proc = need(runId).proc;
    if (proc.exited) throw refuse('the CLI holding this chat is gone', 'NO_RUN');
    if (!proc.current.finishedAt) throw refuse('a turn is already running on this CLI', 'BUSY');
    if (!Array.isArray(content) || !content.length) throw refuse('a run needs message content', 'BAD_RUN');
    const run = continueOn(proc, false);
    if (!writePrompt(proc, content, thinking)) throw refuse('the CLI holding this chat is gone', 'NO_RUN');
    return { runId: run.runId, pid: proc.pid };
  }

  // The master keeps this CLI as the chat's shell host: it is not reaped when its
  // turn ends, only when the master releases it (stop) or stops listening (TTL).
  function hold(runId) {
    const run = need(runId);
    if (run.shared) return null;
    const proc = run.proc;
    if (proc.exited) return null;
    proc.held = true;
    clearTimeout(proc.timers.undecided);
    clearTimeout(run.timers.suggestion);
    armOrphan(proc.current);
    return { pid: proc.pid };
  }

  function interrupt(runId) {
    const run = need(runId);
    if (run.shared) return sharedInterrupt(run);
    run.tr.abort();
    // A steer the CLI has not taken up yet is a queued turn, and an interrupt only
    // closes the running one: the CLI then starts the queued message, which the
    // browser has already put back in the composer, and the stop waited out the
    // master's 10s fallback while it ran (bugs.md B13). There is no way to take a
    // queued message back out of the CLI, so the CLI goes, as a stop would take
    // it. The run finishes 'aborted' on its exit, and the next message resumes
    // the session on a fresh CLI.
    if (!run.finishedAt && run.proc.current === run && run.tr.steerPending) {
      run.proc.held = false;
      reap(run.proc);
      return;
    }
    write(run.proc, { type: 'control_request', request_id: rid(), request: { subtype: 'interrupt' } });
  }

  function control(runId, request, timeoutMs = cfg.controlTimeoutMs) {
    if (need(runId).shared) return Promise.resolve({ ok: false, response: null });
    const proc = need(runId).proc;
    return new Promise((resolve) => {
      if (proc.exited) return resolve({ ok: false, response: null });
      const requestId = rid();
      proc.controls.set(requestId, { resolve, timer: timer(() => settleControl(proc, requestId, { ok: false, response: null }), timeoutMs) });
      if (request && request.subtype === 'set_permission_mode' && typeof request.mode === 'string') proc.permissionMode = request.mode;
      if (request && request.subtype === 'set_model') proc.model = request.model || null;
      if (!write(proc, { type: 'control_request', request_id: requestId, request })) settleControl(proc, requestId, { ok: false, response: null });
    });
  }

  // Stop the turn and the CLI. A finished turn on a CLI nobody holds is already on
  // its way out (reaped, or waiting out the suggestion window), so there is nothing
  // to do for it.
  function stop(runId) {
    const run = runs.get(runId);
    if (!run) return false;
    if (run.shared) {
      if (run.finishedAt || run.proc.exited) return false;
      sharedInterrupt(run);
      return true;
    }
    const proc = run.proc;
    if (proc.exited) return false;
    const cur = proc.current;
    if (cur.finishedAt && !proc.held && cur.timers.suggestion) return true;
    if (!cur.finishedAt) cur.tr.abort();
    proc.held = false;
    reap(proc);
    return true;
  }

  // The pid of a live CLI a run belongs to, for the shell reconciler.
  function livePid(runId) {
    const run = runs.get(runId);
    if (run && run.shared) return null; // a Codex or Grok run owns no process of its own
    return run && !run.proc.exited ? run.proc.pid : null;
  }

  function list() {
    return [...runs.values()].map((run) => ({
      runId: run.runId,
      engine: run.proc.engine,
      sessionId: run.log.sessionId,
      seq: run.log.seq,
      pid: run.proc.pid,
      finished: !!run.finishedAt,
      exited: run.proc.exited,
      current: run.shared ? !run.finishedAt : run.proc.current === run,
      held: !!run.proc.held,
      nextRunId: run.nextRunId,
      pendingApprovals: run.tr.pendingApprovals(),
      liveShells: run.shared ? 0 : run.tr.liveShells().length,
      startedAt: run.startedAt,
    }));
  }

  // What self-update's busy() gate must not cut off: unfinished turns, and every
  // CLI the master holds as a shell host. The agent restarts to apply an update,
  // and its service manager kills the whole process tree with it, so a held host's
  // background shells (a dev server, a watcher, a migration) died at every update
  // that landed while only they were running, which reads as idle (chat c5a2bcae,
  // 2026-10-31). Counting them means an update waits for as long as a shell runs;
  // the master releases the host once its last shell ends, and the update follows.
  const busy = () => {
    let n = 0;
    const held = new Set();
    for (const r of runs.values()) {
      if (r.proc.exited) continue;
      if (!r.finishedAt) n += 1;
      else if (r.proc.held && !r.shared && !held.has(r.proc)) { held.add(r.proc); n += 1; }
    }
    return n;
  };

  // Process shutdown: nothing may outlive the agent, or an orphaned CLI's pid
  // view-only-locks its session.
  function destroyAll() {
    const procs = new Set();
    for (const run of runs.values()) {
      for (const t of Object.values(run.timers)) clearTimeout(t);
      if (!run.native) procs.add(run.proc); // a native run's server is the harness's to kill
    }
    for (const proc of procs) {
      for (const t of Object.values(proc.timers || {})) clearTimeout(t);
      if (!proc.exited) kill(proc.child, 'SIGKILL');
    }
    if (harness) harness.shutdown();
    if (codex && !codex.exited) kill(codex.child, 'SIGKILL');
    if (grok && !grok.exited) kill(grok.child, 'SIGKILL');
    agyShutdown();
    runs.clear();
  }

  // `codexHarness`: the native harness itself, for the `codex` capability ops, the
  // codexWatch stream and the session index's thread records; null on legacy.
  return { start, subscribe, answer, steer, submit, hold, interrupt, control, stop, rpc, recycle, servers, livePid, list, busy, destroyAll,
    get codexNative() { return codexNative && nativeOn(); },
    gateCodexNative(ok) { nativeAllowed = ok === null ? null : !!ok; },
    codexHarness: harness, get size() { return runs.size; } };
}

// `agy models` lists one model per line: its id, then its name. 1.5.22 padded the
// id with spaces; 1.5.26 puts one tab between them. Either is a separator, a
// single space is not (names have spaces), and the "Fetching..." banner has none.
function parseAgyModels(text) {
  const models = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*([a-z0-9][a-z0-9._-]*)(?:\t+\s*| {2,})(\S.*?)\s*$/i.exec(line);
    if (m) models.push({ modelId: m[1], name: m[2] });
  }
  return models;
}

const registry = createRunRegistry();

module.exports = { createRunRegistry, registry, DEFAULTS, parseAgyModels, restoredClaudeCost, killTree, cmdShimSpawn, checkClaudeArgs };
