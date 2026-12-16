'use strict';

// The thin agent's capability handlers — the ONLY things it will do for the master. This is
// the security boundary (trust inversion): the agent is a narrow typed capability, never a
// generic "run this". readFile/stat/watch are confined to the two transcript roots; spawn is
// limited to the two known engines. A master compromise still can't read arbitrary files or
// run arbitrary commands on the customer's box.

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { registry: DEFAULT_RUNS, checkClaudeArgs, cmdShimSpawn, killTree } = require('./engine-runs');
const { scratchRoots } = require('./live-output');
let engineInstallLib; try { engineInstallLib = require('./engine-install'); } catch { engineInstallLib = null; }
// The wire protocol, written down: every frame this file answers has a row there
// naming its reply type, its legal ops and the master's timeout for it. The switch
// below and that table are pinned to each other by tests/agent-protocol.mjs, so a
// case with no row (or a row with no case) fails the suite instead of shipping as a
// capability one side advertises and the other cannot serve.
const protocol = require('./agent-protocol');
const diffLib = require('./diff'); // stub → ../lib/diff (repo run); shipped as diff.js on installed agents
// Tail reads — how the master gets "the last fifteen messages" without pulling
// the whole transcript across the tunnel. Guarded like the readers below: an
// agent that pulled a new capabilities.js before tail-read.js landed still
// boots, and the master falls back to the whole-file read it used before.
let tailReadLib; try { tailReadLib = require('./tail-read'); } catch { tailReadLib = null; }
// The parsers, for the three reads that decide something ABOUT a transcript on
// this side of the tunnel (features/04 phase 4): whether a tail window filled,
// the whole-file totals a tail cannot see, and the background shells a chat
// recorded. Same guard as the rest: an agent that pulled a new capabilities.js
// before transcript.js landed still boots, and those ops answer AGENT_OUTDATED.
let transcriptLib; try { transcriptLib = require('./transcript'); } catch { transcriptLib = null; }
// The session index's head/tail parse, run agent-side so the bytes stay here.
// Guarded like the rest: a missing module degrades `indexHeads` to AGENT_OUTDATED
// and the master falls back to reading the file itself, rather than crash-looping.
let indexHeadLib; try { indexHeadLib = require('./index-head'); } catch { indexHeadLib = null; }
// The machine's own session index (features/04 phase 8), persisted under the
// agent's state dir. Guarded like the rest: a missing module answers
// `indexSync` with AGENT_OUTDATED and the master walks the roots itself.
let sessionIndexLib; try { sessionIndexLib = require('./session-index'); } catch { sessionIndexLib = null; }
// Concurrency-capped Promise.all, for the batch above. Not guarded like the
// libs around it: pool.js has shipped in AGENT_FILES since the scan layers took
// it, it has no dependencies of its own, and `indexHeads` is the only caller
// here. A guard would have to degrade the op rather than the width, which is
// the wrong trade for a helper that cannot fail to load on its own.
const { mapLimit } = require('./pool');
// Per-chat preferences on this machine (the thinking dial). Guarded like the
// rest: a missing module degrades the capability, never crash-loops boot.
let sessionSettingsLib; try { sessionSettingsLib = require('./session-settings'); } catch { sessionSettingsLib = null; }
// U5/U8 readers — distributed like diff. Guarded so an agent that pulled a new
// capabilities.js before these files land (self-update ordering) still boots and
// serves every other capability; the op below returns a clean "outdated" error.
// /rewind — the same lib/checkpoints.js the hub restores from, so a cloud restore
// and a local one resolve the same backups by the same rules. Guarded like the
// rest: an agent that pulled a new capabilities.js before checkpoints.js landed
// still boots and answers AGENT_OUTDATED for this one op.
let checkpointsLib; try { checkpointsLib = require('./checkpoints'); } catch { checkpointsLib = null; }
let agyCheckpointsLib; try { agyCheckpointsLib = require('./agy-checkpoints'); } catch { agyCheckpointsLib = null; }
// Read-only browsing of a session's PROJECT folder — the one READ that lands
// outside the transcript roots, and the module that IS its confinement. Guarded
// like the rest: an agent that pulled a new capabilities.js before this file
// landed still boots, and the op answers AGENT_OUTDATED instead of crash-looping.
let projectFilesLib; try { projectFilesLib = require('./project-files'); } catch { projectFilesLib = null; }
let promptHistoryLib; try { promptHistoryLib = require('./prompt-history'); } catch { promptHistoryLib = null; }
// Background shells: which processes a parked shell host still owns, and which
// output file each one writes to. Guarded like the rest — an agent that pulled a
// new capabilities.js before this file landed still boots and answers
// AGENT_OUTDATED for the two ops that need it.
let procTreeLib; try { procTreeLib = require('./proc-tree'); } catch { procTreeLib = null; }
let machineConfigLib; try { machineConfigLib = require('./machine-config'); } catch { machineConfigLib = null; }
// MCP servers, plugins and skills, with a switch for each (features/01-extensions).
// Guarded like the rest: an agent that pulled a new capabilities.js before these
// files landed still boots, and `extensions` answers AGENT_OUTDATED.
let extensionsLib; try { extensionsLib = require('./extensions'); } catch { extensionsLib = null; }
let commandCatalogLib; try { commandCatalogLib = require('./command-catalog'); } catch { commandCatalogLib = null; }
let usageBehaviourLib; try { usageBehaviourLib = require('./usage-behaviour'); } catch { usageBehaviourLib = null; }
let codexAttachmentLib; try { codexAttachmentLib = require('./codex-attachment'); } catch { codexAttachmentLib = null; }
// The attachment allowlist, shared with the master so both sides refuse the same
// file for the same reason. Guarded like the rest: an agent that pulled a new
// capabilities.js before upload-types.js landed still boots, and `upload`
// answers AGENT_OUTDATED until the next self-update brings the file.
let uploadTypesLib; try { uploadTypesLib = require('./upload-types'); } catch { uploadTypesLib = null; }
// Account switching (cloud path) — same lib/accounts.js the hub uses, via the
// agent/accounts.js stub. Its cache-invalidation hooks point at THIS agent's
// own caches (claudeModelCache below, agent/limits.js's), not the hub's.
let accountsLib; try { accountsLib = require('./accounts'); } catch { accountsLib = null; }
if (accountsLib) {
  accountsLib.setInvalidateHooks({
    invalidateModels: () => { claudeModelCache = null; },
    invalidateClaude: () => { try { require('./limits').invalidateClaudeCache(); } catch {} },
  });
}
// ChatGPT (Codex) account switching, same deal one engine over. There is no
// reloadCodex hook here: the master asks for the shared `codex app-server`
// (engine-runs.js) to be recycled after a switch, through engineRun 'recycle',
// and passes in the in-flight turn count it sees.
// The usage cache IS this process's to drop, though — it holds percentages read
// under the outgoing account, and serving them under the incoming account's name
// is exactly the mislabelling this hook exists to prevent.
let codexAccountsLib; try { codexAccountsLib = require('./codex-accounts'); } catch { codexAccountsLib = null; }
// Antigravity's sign-in from the dashboard (`agy acp --login`) and its login state.
// Absent from an install that predates it, which keeps the old login.json read.
let agyLoginLib; try { agyLoginLib = require('./antigravity-login'); } catch { agyLoginLib = null; }
if (codexAccountsLib) {
  codexAccountsLib.setInvalidateHooks({
    invalidateModels: () => {},
    reloadCodex: () => { try { require('./limits').invalidateCodexCache(); } catch {} },
  });
}
let chokidar; try { chokidar = require('chokidar'); } catch { /* watch degrades to unavailable */ }

// Where this box keeps each engine's data. Read from the environment ONCE, here,
// and nowhere else: everything below takes its roots from a CONFINEMENT built out
// of these rather than reaching for a module constant.
//
// That is not tidiness. makeCapabilities() closed over env-derived module state, so
// one process had one root set, a test could hold exactly one fixture, and 30 of
// the 40 capabilities in this file had no test at all as a direct result.
// agent/engine-runs.js solves the same problem next door with createRunRegistry(opts),
// and its tests build a registry per case because of it.
const DEFAULT_ROOTS = {
  // CLAUDE_CONFIG_DIR relocates Claude Code's whole data dir (SDK-supported var).
  // The confinement root MUST follow it: an agent that reads from the configured
  // dir but confines to the hardcoded default would authorise nothing and refuse
  // its own reads (or worse, authorise the wrong tree). Unset means today's ~/.claude.
  claudeDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  codexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  // Grok's ~/.grok holds auth.json (the OIDC access + refresh token) directly at its
  // root. Unlike claudeDir/codexHome (whole-home roots with no bare secret file at
  // the top level), granting the whole dir would make that token readable over the
  // tunnel, so only its SESSIONS SUBTREE becomes a root: the one thing the master
  // needs to render transcripts (mirrors lib/grok-data.js's SESSIONS_DIR).
  grokDir: process.env.GROK_HOME || path.join(os.homedir(), '.grok'),
  // Antigravity keeps its conversations as SQLite files nobody outside it can read,
  // so the history Termdeck renders is a journal the agent writes itself
  // (lib/antigravity-journal.js), in Termdeck's own state dir and never in Google's
  // ~/.gemini. Like Grok, only the SESSIONS SUBTREE becomes a root.
  agyDir: process.env.TERMDECK_ANTIGRAVITY_HOME || path.join(process.env.TERMDECK_HOME || path.join(os.homedir(), '.termdeck'), 'antigravity'),
};

// Defense in depth (on top of the root scoping above, not instead of it): refuse these
// basenames outright even if some future root ever widened to cover them — auth.json
// (grok's OIDC token) and .credentials.json (Claude's OAuth token, which already sits
// INSIDE the whole-home CLAUDE_DIR root today) must never cross the tunnel as a plain
// file read, however a root gets misconfigured.
//
// The config files are here too, and that is not defense in depth: they sit inside the
// whole-home roots TODAY and hold plaintext secrets. settings.json's `env` block is where
// ANTHROPIC_API_KEY lives, config.toml and .claude.json carry MCP server env values and
// bearer tokens. The machineConfig and extensions capabilities read them HERE and send a
// redacted view; a raw readFile used to send the unredacted file and make that redaction
// decorative. Nothing on the master reads them raw.
const DENYLIST_BASENAMES = new Set([
  'auth.json', '.credentials.json', 'settings.json', 'settings.local.json', 'config.toml', '.claude.json', '.env',
]);
// Account switching writes these through temp names (lib/accounts.js), briefly outside
// an exact-name list, and so do the Extensions switches (lib/machine-config.js
// rewriteFile: `settings.json.termdeck-<hex>.tmp`), whose leftovers after a crash
// hold the same secrets as the file.
const DENYLIST_PREFIXES = ['auth.json.', '.credentials.json.', '.claude.json.', '.env.', 'settings.json.', 'settings.local.json.', 'config.toml.'];
const deniedName = (rp) => {
  const b = path.basename(rp);
  return DENYLIST_BASENAMES.has(b) || DENYLIST_PREFIXES.some((p) => b.startsWith(p));
};

// A root's real path when it does not exist yet: the nearest folder that does,
// resolved, with the rest re-appended. The Antigravity journal tree is made by the
// first chat, long after this runs, and a state dir behind a symlink would otherwise
// be remembered by its unresolved name and refuse every read under it.
function realOrNearest(p) {
  const abs = path.resolve(p);
  const tail = [];
  let cur = abs;
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail); } catch {}
    const up = path.dirname(cur);
    if (up === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = up;
  }
}

// One confinement: the roots, resolved through their own symlinks once, and
// every question this file asks about a path. A guard anywhere below goes through
// the `confined` of the confinement it was built with, never a module constant, so
// two of these can answer about two different fixtures in one process.
function makeConfinement(roots = {}) {
  const dirs = { ...DEFAULT_ROOTS, ...roots };
  // A fixture that names its own roots and no agyDir gets NO Antigravity root, not
  // the real home's: a test must never be able to read or write this box's journals
  // because it forgot a fourth key.
  if (Object.keys(roots).length && !roots.agyDir) dirs.agyDir = null;
  const agySessions = dirs.agyDir ? path.join(dirs.agyDir, 'sessions') : null;
  // Antigravity's goes LAST: the master reads this array by position.
  const ROOTS = [dirs.claudeDir, dirs.codexHome, path.join(dirs.grokDir, 'sessions'), ...(agySessions ? [agySessions] : [])];
  // Resolve the roots' own symlinks once at startup so the prefix check compares real paths.
  const REAL_ROOTS = ROOTS.map((r) => (r === agySessions ? realOrNearest(r) : (() => { try { return fs.realpathSync(r); } catch { return path.resolve(r); } })()));

  const within = (rp) => REAL_ROOTS.some((r) => rp === r || rp.startsWith(r + path.sep));
  const rootOf = (rp) => REAL_ROOTS.find((r) => rp === r || rp.startsWith(r + path.sep));

  // Containment mirrors resolveTranscriptPath but resolves SYMLINKS too (path.resolve only
  // collapses `..`): realpath the target so a symlink inside a root that points outside can't
  // smuggle an out-of-root read. For a path that doesn't exist yet (e.g. watch-before-create)
  // resolve the parent and re-append the basename. Fail closed on any resolve error.
  const confined = async (p) => {
    try {
      const rp = await fsp.realpath(p);
      if (deniedName(rp)) return false;
      return within(rp);
    } catch {
      try {
        const parent = await fsp.realpath(path.dirname(path.resolve(p)));
        const candidate = path.join(parent, path.basename(p));
        if (deniedName(candidate)) return false;
        return within(candidate);
      } catch { return false; }
    }
  };

  // Where a WRITE may land: the session subtrees, never the rest of a root. The roots
  // also hold CLAUDE.md, agents/*.md, settings.json and config.toml, and a title append
  // or a trash aimed at one of those is a lasting prompt injection or a deleted deny rule.
  const SESSION_TREES = [
    path.join(dirs.claudeDir, 'projects'),
    path.join(dirs.codexHome, 'sessions'),
    path.join(dirs.codexHome, 'archived_sessions'),
    path.join(dirs.grokDir, 'sessions'),
    ...(agySessions ? [agySessions] : []),
  ].map((r) => (r === agySessions ? realOrNearest(r) : (() => { try { return fs.realpathSync(r); } catch { return path.resolve(r); } })()));
  const inSessionTree = (rp) => SESSION_TREES.some((r) => rp.startsWith(r + path.sep));

  return { dirs, ROOTS, REAL_ROOTS, within, rootOf, confined, inSessionTree };
}

// The one built from the environment. The module's exports are its members, so
// agent.js's hello frame and tests/bg-shell-confinement.mjs keep reading exactly
// what they always read.
const DEFAULT_CONFINEMENT = makeConfinement();
const { ROOTS, REAL_ROOTS, rootOf, confined, inSessionTree } = DEFAULT_CONFINEMENT;
const CLAUDE_DIR = DEFAULT_CONFINEMENT.dirs.claudeDir;
const CODEX_HOME = DEFAULT_CONFINEMENT.dirs.codexHome;
const GROK_DIR = DEFAULT_CONFINEMENT.dirs.grokDir;
const AGY_DIR = DEFAULT_CONFINEMENT.dirs.agyDir;

// Background-shell output files. These are the one READ that lands outside the
// transcript roots AND takes a path from the master, so the rule has to be tight
// enough to state in a sentence: a file named <backgroundTaskId>.output, in a
// directory named `tasks`, somewhere under this user's own Claude scratchpad root
// in the OS temp dir. Nothing else resolves, whatever the master asks for.
//
// The path is VALIDATED here rather than trusted, like every other argument the
// master forwards. It reaches us because only the CLI's own tool_result names it
// (and it embeds the ROOT session id, not the resumed one, so it cannot be
// derived) — but "we can't compute it" is not "we'll read whatever we're told".
//
// The root is agent/live-output.js's, the one the agent already tails a running
// command under, so the two reads cannot disagree about where the CLI writes. A
// prefix match here used to refuse every Windows log (the CLI's dir there is plain
// `claude`), any machine with CLAUDE_CODE_TMPDIR set, and let `claude-10000` pass
// for `claude-1000`. `where` is for tests; the op passes the path alone.
const BG_LOG_RE = /^b[a-z0-9]+\.output$/i;

function bgLogPathOk(p, where = undefined) {
  if (typeof p !== 'string' || !p) return false;
  let rp;
  // realpath, not resolve: the temp dir is a symlink on macOS (/tmp → /private/tmp),
  // so an un-resolved compare rejects every legitimate path there.
  try { rp = fs.realpathSync(p); } catch { return false; }
  if (!BG_LOG_RE.test(path.basename(rp))) return false;
  if (path.basename(path.dirname(rp)) !== 'tasks') return false;
  // Under this user's own scratch root and nowhere else, or any world-writable
  // `*/tasks/b*.output` under /tmp would qualify.
  const inRoot = scratchRoots(where).some((root) => {
    let real;
    try { real = fs.realpathSync(root); } catch { return false; }
    return rp.startsWith(real + path.sep);
  });
  if (!inRoot) return false;
  try { return fs.statSync(rp).isFile(); } catch { return false; }
}

// Where an attachment lands on its way to a CLI: ~/.termdeck/uploads, with
// TERMDECK_HOME overriding the home the same way every other consumer of that
// var does (lib/cloud/db.js, agent/agent.js).
//
// Read at CALL time, not at module load. A module-level constant here would bake
// whatever the environment held when this file was first required, which is the
// trap that has already bitten the db (a test that sets TERMDECK_HOME after the
// first require gets the developer's real home instead of its fixture).
function uploadsRoot() {
  const home = process.env.TERMDECK_HOME || path.join(os.homedir(), '.termdeck');
  return path.join(home, 'uploads');
}

// Delete staging buckets nothing has touched for a week. Runs on the write path
// rather than on a timer: a machine that never uploads never sweeps, and one
// that uploads constantly sweeps constantly, which is the shape the cost should
// have. Every failure is swallowed on purpose: a bucket that will not stat is
// not a reason to refuse the upload the user is waiting on.
async function sweepUploads(root, now = Date.now()) {
  const ttl = (uploadTypesLib && uploadTypesLib.UPLOAD_TTL_MS) || 7 * 24 * 60 * 60 * 1000;
  let entries;
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    try {
      const s = await fsp.stat(dir);
      if (now - s.mtimeMs < ttl) continue;
      await fsp.rm(dir, { recursive: true, force: true });
    } catch { /* next bucket */ }
  }
}

// How a converted handler refuses. Anything else it throws is an UNEXPECTED failure
// and gets reported the way the hand-written catch reported it: `e.code || e.message`,
// so an ENOENT still reaches the master as ENOENT rather than as a sentence.
const fail = (message, code = null, extra = null) => Object.assign(new Error(message), { capRefusal: true, capCode: code, capExtra: extra });

// The only thing a fire-and-forget op can do with a failure. Lazy require and a
// bare catch for the same reason the log module is lazy everywhere else in this
// file: this runs on the path that exists to STOP a throw from reaching an
// uncaught handler, so it must not be able to throw itself.
function logSwallowed(t, e) {
  try { require('./log').warn(`capability ${t} failed with no reply channel: ${(e && (e.stack || e.message)) || e}`); } catch { /* nothing left to try */ }
}

// Cross-mount-safe move (the in-root trash dir is always same-filesystem, but keep
// the fallback in case a root is itself a mount/symlink to another device).
async function moveFile(src, dst) {
  try {
    await fsp.rename(src, dst);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.copyFile(src, dst);
    await fsp.unlink(src);
  }
}

const RECORD_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


const WORKTREES_TTL_MS = 5000;
const worktreesMemo = new Map(); // base cwd -> { at, promise of `git worktree list` entries | null }
function worktreeList(base) {
  const hit = worktreesMemo.get(base);
  if (hit && Date.now() - hit.at < WORKTREES_TTL_MS) return hit.promise;
  const promise = diffLib.listWorktrees(base)
    .then((r) => r.worktrees || [])
    .catch(() => null);
  worktreesMemo.set(base, { at: Date.now(), promise });
  if (worktreesMemo.size > 200) worktreesMemo.delete(worktreesMemo.keys().next().value);
  return promise;
}
// The repo's linked checkouts (not the main one).
function worktreesOf(base) {
  return worktreeList(base).then((ws) => (ws ? ws.filter((w) => !w.main && !w.bare && w.path).map((w) => w.path) : null));
}
// The repo's main checkout, the project a linked one belongs to. Same list,
// same memo: asking both about one folder is one `git worktree list`.
function mainCheckoutOf(dir) {
  return worktreeList(dir).then((ws) => {
    const main = ws && ws.find((w) => w.main && !w.bare && w.path);
    return main ? main.path : null;
  });
}

// The injected reader lib/index-head.js's parse runs against — local fs, since
// this is the box that holds the disk. Two callers now (`indexHeads` batches it
// across the session list, `projectFiles` runs it on ONE transcript to learn
// where that chat's project folder is), so it is built in one place: two copies
// would be two answers to "what is this chat's cwd", and the second one would be
// the one that decides what may be read.
function headIo() {
  return {
    path,
    // Only used to confirm a directory a rollout NAMES still exists (index-head's
    // codex worktree promotion). Deliberately not `confined` — it answers about the
    // user's project tree, which is where their code lives, and it returns one bool
    // about a path the transcript already contains.
    isDir: async (p) => {
      try { return (await fsp.stat(p)).isDirectory(); } catch { return false; }
    },
    // The repo's linked checkouts, so a Codex chat working in `../hotfix` can be
    // followed there (session-head.js codexTailWorktree). Same reach as isDir: a
    // folder the rollout already names. Cached briefly, since a live chat's head is
    // read on every append and each answer is two git spawns.
    worktreesOf,
    // The main checkout of the repo a linked one belongs to, for a head built
    // off a thread record (index-head.js codexThreadWorktreeOf). Same reach.
    mainCheckoutOf,
    readFile: async (p, offset = 0, len = null) => {
      const fd = await fsp.open(p, 'r');
      try {
        const st = await fd.stat();
        const length = len == null ? Math.max(0, st.size - offset) : len;
        const buf = Buffer.alloc(Math.max(0, length));
        const { bytesRead } = length > 0 ? await fd.read(buf, 0, length, Math.max(0, offset)) : { bytesRead: 0 };
        return buf.subarray(0, bytesRead);
      } finally { await fd.close(); }
    },
    readAll: (p) => fsp.readFile(p),
  };
}

// Could this file be a session transcript for `kind`? A coarse structural test,
// used only to keep `indexScan` from putting obviously-irrelevant files on the
// wire — the master re-checks every survivor against its own exact patterns, so
// a false positive here costs nothing and this never becomes a second, drifting
// copy of those rules. Erring towards INCLUDING a file is therefore always safe;
// excluding one that is really a session is not, which is why each branch tests
// a fact about where the engine puts its files rather than how it names them.
function indexCandidate(kind, root, dir, name) {
  // Grok: <root>/<group>/<sessionId>/updates.jsonl — the filename is the constant.
  // Antigravity's journal is written in the same layout (lib/antigravity-journal.js).
  if (kind === 'grok' || kind === 'antigravity') return name === 'updates.jsonl';
  // Codex: rollouts nest under dated directories, so depth is not a signal;
  // a warm rollout is .jsonl and an archived one is .jsonl.zst.
  if (kind === 'codex') return name.endsWith('.jsonl') || name.endsWith('.jsonl.zst');
  // Claude: sessions live at exactly <root>/<slug>/<uuid>.jsonl. Anything deeper
  // (a session's own subagents/ dir) is not a session row — and on a working box
  // that is most of the tree.
  return name.endsWith('.jsonl') && path.resolve(path.dirname(dir)) === root;
}

// Resolve an engine binary the way a shell would. The old default (~/.local/bin/<name>,
// no extension) only ever existed on Linux/macOS — on Windows the binary is <name>.exe (or
// an npm .cmd shim) and lives elsewhere, so codex/claude were invisible there (empty
// availability flag + ENOENT on spawn). Order: explicit override, ~/.local/bin, the
// standalone install's bin (mirrors this box's ~/.codex/packages/.../bin/codex), then PATH.
// Returns an absolute path when found (so fs.existsSync gives an accurate availability
// flag); falls back to the bare name for spawn's own PATH lookup.
// The file an engine's CLI is called, where it is not the engine's own name.
const ENGINE_BINARY = { antigravity: 'agy' };
// exe -> { key, version }: each binary's `--version` line, until its file changes.
// Up here because resolveEngine can read it while the module is still loading.
const versionMemo = new Map();
function resolveEngine(kind, envVar, extraDirs = [], lastDirs = []) {
  if (process.env[envVar]) return process.env[envVar];
  const bin = ENGINE_BINARY[kind] || kind;
  const names = process.platform === 'win32' ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...extraDirs, ...(process.env.PATH || process.env.Path || '').split(path.delimiter), ...lastDirs];
  const found = [];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      try { if (fs.statSync(full).isFile() && !found.includes(full)) found.push(full); } catch {} // statSync follows the ~/.local/bin symlink
    }
    // Every other engine takes the first hit, as a shell would. Grok keeps
    // looking: see grokPick below.
    if (found.length && kind !== 'grok') return found[0];
  }
  if (kind === 'grok' && found.length) return grokPick(found);
  return names[0]; // not found on disk — let spawn try PATH; the availability flag reads false
}

// Two programs are called `grok`: xAI's CLI, the one Termdeck drives, and the
// community @vibe-kit/grok-cli an earlier Termdeck installed, which has no
// `agent stdio`. Taking the first on the search path, as for every other engine,
// meant a box with both read "Grok not installed" whenever the community copy
// sat earlier, while a connection with a different PATH found the real one
// (bugreports #5). So with more than one candidate, the first that answers
// `--version` the way xAI's does wins. One candidate is returned as it is, with
// no spawn: cliStatus checks it anyway and says plainly when it is the other one.
const OFFICIAL_GROK_VERSION = /^grok\s+v?\d/i;
function grokPick(found) {
  if (found.length === 1) return found[0];
  return found.find((exe) => grokIsOfficial(exe) === true) || found[0];
}

// true / false from the version line, null when it could not be run. Memoized
// on the file's stat in versionMemo, so a file is asked once until it changes,
// and the async runVersion that cliStatus calls reads the same answer.
function grokIsOfficial(exe) {
  const version = versionSync(exe);
  return version == null ? null : OFFICIAL_GROK_VERSION.test(version);
}
function versionSync(exe) {
  const key = statKey(exe);
  if (!key) return null;
  const hit = versionMemo.get(exe);
  if (hit && hit.key === key) return hit.version;
  try {
    const win = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    const out = require('child_process').execFileSync(win ? `"${exe}"` : exe, ['--version'], {
      timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, ...(win ? { shell: true } : {}),
    });
    const version = (String(out || '').trim().split('\n')[0] || '').slice(0, 80) || null;
    if (version) versionMemo.set(exe, { key, version });
    return version;
  } catch {
    return null;
  }
}

// Live, not resolved once. This used to be a plain object filled at module load,
// so a CLI installed AFTER the agent started (exactly what onboarding asks for:
// connect the machine, then `npm install -g`, then press Recheck) stayed "Not
// installed" until the agent restarted. Each read now re-stats the remembered
// path and walks the candidates again only when it is gone or never existed, so
// the common case stays one stat and a fresh install or a relocated upgrade is
// picked up on the next cliStatus or spawn. The env override still wins outright.
const ENGINE_CANDIDATES = {
  claude: ['TERMDECK_CLAUDE_EXE', () => []],
  codex: ['TERMDECK_CODEX_EXE', () => [path.join(CODEX_HOME, 'packages', 'standalone', 'current', 'bin')],
    // The copy Codex's own app-server daemon keeps, when no launcher is found.
    () => [path.join(CODEX_HOME, 'packages', 'app-server-daemon', 'current', 'bin')]],
  // Candidate order: env override, ~/.local/bin, ~/.grok/bin, PATH.
  grok: ['TERMDECK_GROK_EXE', () => [path.join(GROK_DIR, 'bin')]],
  // Google's installer puts `agy` in ~/.local/bin (already the first folder tried),
  // and in %LOCALAPPDATA%\agy\bin on Windows.
  antigravity: ['TERMDECK_ANTIGRAVITY_EXE', () => (process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin')] : [])],
};
const engineMemo = {};
function isExeFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
function engineExe(kind) {
  const [envVar, extra, last] = ENGINE_CANDIDATES[kind];
  if (process.env[envVar]) return process.env[envVar];
  const prev = engineMemo[kind];
  // A remembered grok that is the community CLI is not kept: an xAI install
  // added since, or a folder the finder has just put on PATH, has to win the
  // next read. A file already asked costs a stat, not a spawn (versionMemo).
  if (prev && isExeFile(prev) && !(kind === 'grok' && grokOther(prev))) return prev;
  return (engineMemo[kind] = resolveEngine(kind, envVar, extra(), last ? last() : []));
}
// The one installer (agent/engine-install.js) for this process; see sharedInstaller.
let installerSingleton = null;
const installerHooks = { onInstalled: () => {}, beforeUpdate: () => {} };
function sharedInstaller() {
  if (installerSingleton || !engineInstallLib || !engineInstallLib.createInstaller) return installerSingleton;
  installerSingleton = engineInstallLib.createInstaller({
    shim: cmdShimSpawn,
    onInstalled: (engine, action) => { try { installerHooks.onInstalled(engine, action); } catch {} },
    beforeUpdate: (engine) => installerHooks.beforeUpdate(engine),
    // Does the CLI start after an update? Asked of the path resolved afresh.
    // Really started, never the remembered version line: a launcher can be intact
    // while the program behind it is gone.
    verify: (engine) => {
      delete engineMemo[engine];
      const exe = ENGINES[engine];
      versionMemo.delete(exe);
      return isExeFile(exe) ? engineInstallLib.probeVersion(exe) : null;
    },
    log: (line) => { try { require('./log').info(line); } catch {} },
  });
  // An update the last run of this agent never finished is put right first.
  if (installerSingleton.recover) installerSingleton.recover().catch(() => {});
  return installerSingleton;
}
const ENGINES = {};
for (const kind of Object.keys(ENGINE_CANDIDATES)) {
  Object.defineProperty(ENGINES, kind, { enumerable: true, get: () => engineExe(kind) });
}
// The search past the fixed folders (agent/engine-install.js createFinder): the
// user's shell PATH and running engines, only while an engine is missing. agent.js
// runs it at start and on a slow timer, Recheck runs it on demand.
// Only the version line already read for this file: never a spawn per getter.
function grokOther(exe) {
  const hit = versionMemo.get(exe);
  return !!(hit && hit.key === statKey(exe) && !OFFICIAL_GROK_VERSION.test(hit.version));
}
const findEngines = engineInstallLib && engineInstallLib.createFinder
  ? engineInstallLib.createFinder({
    // A grok already known to be the community CLI (its version line, read by
    // cliStatus) counts as missing, so the search through the shell's PATH runs
    // and can find xAI's copy where the agent's own PATH does not reach. Known,
    // never asked here: this runs for engines that are switched off too, and an
    // off engine is never spawned (scripts/engines-off-check.js).
    missing: () => Object.keys(ENGINE_CANDIDATES).filter((k) => {
      const exe = ENGINES[k];
      if (!isExeFile(exe)) return true;
      return k === 'grok' && !process.env.TERMDECK_GROK_EXE && grokOther(exe);
    }),
    // A running engine is recognised by its file's name, and Antigravity's is `agy`.
    running: (kinds, o) => engineInstallLib.runningDirs(kinds.map((k) => ENGINE_BINARY[k] || k), o),
  })
  : async () => {};
// limits.js spawns a short-lived `codex app-server` to read live usage; hand it
// the resolver used here so there is one answer to "which codex" on this box.
// A function, not a path, so a CLI installed later reaches these modules too.
try { require('./limits').setCodexExe(() => ENGINES.codex); } catch {}
try { const l = require('./limits'); l.setAgyExe(() => ENGINES.antigravity); if (l.setAgyDir) l.setAgyDir(() => AGY_DIR); } catch {}
try { require('./codex-accounts').setCodexExe(() => ENGINES.codex); } catch {}
if (agyLoginLib) { agyLoginLib.setAgyExe(() => ENGINES.antigravity); agyLoginLib.setAgyDir(AGY_DIR); }
// On the native harness (agent/codex-harness.js) the machine has ONE long-lived
// codex app-server, the one the turns run on, and the limits and accounts modules
// ask it instead of spawning their own: the process asking is the one holding the
// login, so there is no second token refresher and no guessing whose reading it is.
// An account switch recycles that server (reloadCodex), awaited, so the next read
// is the fresh process's. With the legacy harness none of this is wired and both
// modules behave exactly as they did.
//
// Native needs a codex at least MIN_CODEX_VERSION (lib/codex-rpc.js). Asked once,
// here, before anything reads DEFAULT_RUNS.codexNative, so the hello's cap, the
// runs and these injections all agree for the life of the process. A codex too old,
// or one whose `--version` fails, keeps the machine on the legacy harness. No codex
// at all leaves native on: the one an install brings is current.
if (DEFAULT_RUNS && DEFAULT_RUNS.codexHarness && typeof DEFAULT_RUNS.gateCodexNative === 'function') {
  DEFAULT_RUNS.gateCodexNative(codexMeetsFloor(ENGINES.codex));
}
function codexMeetsFloor(exe) {
  try { if (!exe || !fs.statSync(exe).isFile()) return null; } catch { return null; }
  let rpc;
  try { rpc = require('./codex-rpc'); } catch { return false; }
  try {
    const win = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    const out = require('child_process').execFileSync(win ? `"${exe}"` : exe, ['--version'], {
      timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, ...(win ? { shell: true } : {}),
    });
    return rpc.meetsFloor(rpc.versionFromCli(out)) === true;
  } catch {
    return false;
  }
}
const NATIVE_CODEX = DEFAULT_RUNS && DEFAULT_RUNS.codexNative && DEFAULT_RUNS.codexHarness ? DEFAULT_RUNS.codexHarness : null;
if (NATIVE_CODEX) {
  NATIVE_CODEX.useSpec(() => ({ engine: 'codex', exe: ENGINES.codex, env: process.env }));
  const codexRpc = (method, params, { timeoutMs } = {}) => NATIVE_CODEX.request(method, params, { timeoutMs });
  const onCodexNotification = (fn) => NATIVE_CODEX.onNotification(fn);
  const dropLimits = () => { try { require('./limits').invalidateCodexCache(); } catch {} };
  try { require('./limits').setCodexNative({ codexRpc, onCodexNotification }); } catch {}
  if (codexAccountsLib && typeof codexAccountsLib.setCodexNative === 'function') {
    codexAccountsLib.setCodexNative({ codexRpc, onCodexNotification });
    codexAccountsLib.setInvalidateHooks({
      reloadCodex: async () => { dropLimits(); await NATIVE_CODEX.recycle(); },
      accountChanged: () => dropLimits(),
    });
  }
}
// Same for claude, and for the same reason — with the same cost when it lapses.
// accounts.js resolves independently (which.js, PATHEXT order) and on a box with
// BOTH an npm global and a WinGet install those two orders pick DIFFERENT
// binaries: turns ran on one, `auth login` was driven on the other, and the
// sign-in hung with every payload internally consistent. The binary that runs
// the turns is the one whose login matters, so it wins.
try { require('./accounts').setClaudeExe(() => ENGINES.claude); } catch {}

const MODEL_CACHE_MS = 6 * 60 * 60 * 1000;
// The Models API is the authority on effort names. Keep a presentation order
// for the levels known today, then retain any future level after them instead
// of filtering it out. A fixed allow-list here used to make a newly released
// Claude effort visible in the API response and invisible everywhere in
// Termdeck.
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
function claudeEffortLevels(capabilities) {
  if (!capabilities) return null; // an older response did not report capabilities
  const effort = capabilities.effort;
  if (!effort || effort.supported === false) return []; // positive: no effort dial
  const order = new Map(EFFORT_ORDER.map((level, index) => [level, index]));
  return Object.entries(effort)
    .filter(([level, value]) => level !== 'supported' && value && value.supported === true)
    .map(([level]) => level)
    .sort((a, b) => {
      const ai = order.has(a) ? order.get(a) : EFFORT_ORDER.length;
      const bi = order.has(b) ? order.get(b) : EFFORT_ORDER.length;
      return ai - bi || a.localeCompare(b);
    });
}
// No hardcoded catalog here, mirroring lib/models.js. An agent that cannot fetch
// reports the failure and the master 502s; it never invents a list. A stale
// static list on a long-lived agent is precisely what hid Opus 5 in the cloud
// picker while every other layer was already correct.
let claudeModelCache = null; // { models, at }

// An agent installed as a service does NOT inherit the shell where someone
// exported ANTHROPIC_API_KEY — but Claude Code reads its own `env` block out of
// settings.json, so a box configured that way (an API key, a gateway/proxy base
// URL) looked credential-less to us while the CLI on the same disk was perfectly
// signed in. Read the same file the CLI does. Process env still wins.
function claudeSettingsEnv() {
  const out = {};
  for (const name of ['settings.json', 'settings.local.json']) {
    try {
      const env = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, name), 'utf8')).env;
      if (env && typeof env === 'object') {
        for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && v) out[k] = v;
      }
    } catch {}
  }
  return out;
}

function claudeEnv(name) {
  return process.env[name] || claudeSettingsEnv()[name] || null;
}

function readOauth() {
  try {
    return JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf8')).claudeAiOauth || null;
  } catch {
    return null;
  }
}

// A subscription access token lasts hours, and .credentials.json is only
// refreshed when the CLI itself runs. A machine that hasn't started a chat since
// the token lapsed therefore looked "not signed in" — the picker said "Failed to
// fetch models" on a box whose login was fine, and stayed that way until someone
// opened a terminal. Nudging the CLI is the safe way back: `claude auth status`
// reads its own credentials, and the CLI owns the refresh. We never POST the
// refresh token ourselves — a rotated refresh token replayed by two writers is
// how a login gets revoked outright (the lesson lib/codex-accounts.js is built
// around). Best-effort, single-flight, and at most once a minute.
let refreshNudge = { at: 0, promise: null };
function nudgeClaudeRefresh() {
  if (refreshNudge.promise) return refreshNudge.promise;
  if (Date.now() - refreshNudge.at < 60_000) return Promise.resolve();
  refreshNudge.at = Date.now();
  refreshNudge.promise = new Promise((resolve) => {
    const exe = ENGINES.claude;
    const win = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    // Kept short on purpose: the model fetch this sits inside answers a request
    // with its own deadline upstream, and a nudge that outlives it turns a slow
    // refresh into the same blank picker it was meant to fix.
    execFile(win ? `"${exe}"` : exe, ['auth', 'status', '--json'], { timeout: 8000, ...(win ? { shell: true } : {}) }, () => resolve());
  }).finally(() => { refreshNudge.promise = null; });
  return refreshNudge.promise;
}

async function claudeModelCred() {
  const apiKey = claudeEnv('ANTHROPIC_API_KEY');
  if (apiKey) return { header: 'x-api-key', value: apiKey, oauth: false, how: 'ANTHROPIC_API_KEY' };
  const authToken = claudeEnv('ANTHROPIC_AUTH_TOKEN');
  if (authToken) return { header: 'authorization', value: `Bearer ${authToken}`, oauth: true, how: 'ANTHROPIC_AUTH_TOKEN' };
  let o = readOauth();
  if (o && o.accessToken && o.expiresAt && o.expiresAt <= Date.now()) {
    await nudgeClaudeRefresh();
    o = readOauth() || o;
  }
  if (o && o.accessToken) {
    const stale = !!(o.expiresAt && o.expiresAt <= Date.now());
    return { header: 'authorization', value: `Bearer ${o.accessToken}`, oauth: true, how: 'claude.ai login', stale };
  }
  return null;
}

// A gateway/proxy install points the CLI at its own endpoint; asking
// api.anthropic.com with that box's key is a 401 nobody can explain.
function anthropicBase() {
  const raw = claudeEnv('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com';
  return String(raw).replace(/\/+$/, '');
}

// A stale cache is real catalog data this box fetched earlier, so it is served
// on a failed refresh. With nothing cached, throw — the 'models' capability turns
// that into ok:false and the master reports the failure.
//
// `auth` says the catalog failed BECAUSE of the login, and only the two callers
// that actually know that pass it: no usable credential at all, and a 401/403
// from a box that has one. A timeout, a 503, an empty catalog and a network
// throw are all left unmarked, because "the model list did not arrive" and "your
// login is bad" are different claims and cli-status must not flatten one into
// the other (the same line `loggedIn: null` exists to hold). The settings card
// reads this to stop painting Ready over a login the API has rejected.
function claudeModelsOrThrow(reason, auth = false) {
  if (claudeModelCache) return claudeModelCache.models;
  const err = new Error('Failed to fetch models');
  err.code = 'MODELS_UNAVAILABLE';
  err.reason = reason;
  err.auth = auth;
  throw err;
}

async function getClaudeModels() {
  if (claudeModelCache && Date.now() - claudeModelCache.at < MODEL_CACHE_MS) return claudeModelCache.models;
  const cred = await claudeModelCred();
  if (!cred || typeof fetch !== 'function') {
    return cred
      ? claudeModelsOrThrow('no fetch available')
      : claudeModelsOrThrow('this machine has no Claude login. Run `claude` on it and sign in', true);
  }
  const headers = { 'anthropic-version': '2023-06-01', [cred.header]: cred.value };
  if (cred.oauth) headers['anthropic-beta'] = 'oauth-2025-04-20';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    // The endpoint allows 1,000 rows. Ask for its full page so "available on
    // this account" and "listed in Termdeck" stay the same set even after the
    // catalog grows; 100 was an arbitrary client-side ceiling.
    const r = await fetch(`${anthropicBase()}/v1/models?limit=1000`, { headers, signal: ctrl.signal });
    if (!r.ok) {
      // 401/403 on a box that HAS a credential is a login problem, not a network
      // one, and saying so is the difference between a fix and a support ticket.
      const why =
        r.status === 401 || r.status === 403
          ? cred.stale
            ? 'the Claude login on this machine has gone stale. Run `claude` on it once to refresh it, and sign in again if it asks'
            : `the Claude login on this machine was rejected (${r.status} from ${cred.how})`
          : `the model list request failed (${r.status})`;
      return claudeModelsOrThrow(why, r.status === 401 || r.status === 403);
    }
    const body = await r.json();
    const fetched = (body.data || []).map((m) => {
      const caps = m.capabilities || null;
      return {
        id: m.id,
        label: (m.display_name || m.id).replace(/^Claude /, ''),
        thinking: caps ? !!(caps.thinking && caps.thinking.supported) : null,
        effortLevels: claudeEffortLevels(caps),
        contextWindow: m.max_input_tokens ?? null,
      };
    });
    if (fetched.length) {
      claudeModelCache = { models: fetched, at: Date.now() };
      return fetched;
    }
  } catch (err) {
    if (err.code === 'MODELS_UNAVAILABLE') throw err; // already the honest failure
    // Fetch and JSON errors can quote request headers or response content.
    return claudeModelsOrThrow('the model list request failed');
  } finally {
    clearTimeout(timer);
  }
  return claudeModelsOrThrow('/v1/models returned an empty catalog');
}

/* ---------- CLI status (is each engine installed, and is its login working?) ---------- */

// Everything Termdeck does on a machine runs through one of three CLIs, and when
// one of them is signed out the symptom lands somewhere else entirely: an empty
// model picker, a turn that dies on the first frame, a limits widget that never
// fills in. Nothing in the product ever ASKED the box the direct question. This
// does, per engine, and it is deliberately cheap and read-only: a version probe
// and whatever the engine already wrote to disk about its own login. No turn is
// started, no token is refreshed, nothing is switched.
// Memoised on the BINARY's identity (path + mtime + size), not on a clock.
//
// `--version` on any of these three is a Node process start: measured at
// 0.4-1.6s for claude on a warm laptop, and cliStatus runs three of them. That
// cost landed on the reader every time, because nothing here cached and the
// browser's own memo (public/js/readiness.js) is per-document and is cleared on
// every host-status frame. The new-chat page asks on open, so it was paying for
// three process starts before it could name the machine — most of the 3-5s that
// sent us looking.
//
// A version string cannot change while the file on disk stays byte-identical, so
// there is no TTL to pick and nothing to invalidate: a reinstall or an
// `npm -g update` rewrites the file, the stat changes, and the next ask probes
// again. A stat is microseconds. An in-place edit that preserved both mtime and
// size would read stale, which is a thing no installer does.
// versionMemo is declared with the engine resolver above, which reads it first.

function statKey(exe) {
  try {
    const s = fs.statSync(exe);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
}

function runVersion(exe) {
  return new Promise((resolve) => {
    if (!exe) return resolve(null);
    const key = statKey(exe);
    const hit = key && versionMemo.get(exe);
    if (hit && hit.key === key) return resolve(hit.version);
    const win = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    execFile(win ? `"${exe}"` : exe, ['--version'], { timeout: 8000, ...(win ? { shell: true } : {}) }, (err, stdout) => {
      if (err) return resolve(null);
      const line = String(stdout || '').trim().split('\n')[0] || '';
      const version = line.slice(0, 80) || null;
      // Only a real answer is remembered. A spawn that failed or timed out is not
      // a fact about the binary, and caching it would outlive whatever was wrong.
      if (key && version) versionMemo.set(exe, { key, version });
      resolve(version);
    });
  });
}

const installed = (exe) => { try { return !!exe && fs.statSync(exe).isFile(); } catch { return false; } };

// grok has no accounts module of its own: its OIDC login is a map of
// "<issuer>::<client_id>" -> { email, expires_at, refresh_token } written by the
// CLI. Presence of a key is the login; expires_at is the access token only, and
// grok refreshes it itself, so an expired one is NOT signed out.
function grokLogin() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(GROK_DIR, 'auth.json'), 'utf8'));
    for (const entry of Object.values(raw || {})) {
      if (entry && (entry.key || entry.refresh_token)) {
        return { loggedIn: true, email: entry.email || null, authMethod: entry.auth_mode || null };
      }
    }
  } catch {}
  return { loggedIn: false };
}

// Antigravity's sign-in is not a file this box can read: `agy` keeps its Google
// login in the OS keyring, or in a token file whose place depends on how the
// machine was reached. So the answer is `null` (could not tell, never "signed
// out") with two exceptions that ARE on disk:
//   - settings.json says modelProvider "gemini": the CLI runs on GEMINI_API_KEY and
//     never signs in, so the login is that key being in this agent's environment.
//   - <agyDir>/login.json, which the run registry may write after a real answer
//     from `agy acp` ({ loggedIn, authMethod }): a session call that worked, or one
//     refused with "Authentication required".
function antigravityLogin({ home = os.homedir(), agyDir = AGY_DIR, env = process.env } = {}) {
  if (agyLoginLib) return agyLoginLib.loginState({ home, dir: agyDir, env });
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    if (settings && settings.modelProvider === 'gemini') return { loggedIn: !!env.GEMINI_API_KEY, authMethod: 'Gemini API key' };
  } catch {}
  if (agyDir) {
    try {
      const seen = JSON.parse(fs.readFileSync(path.join(agyDir, 'login.json'), 'utf8'));
      if (seen && typeof seen.loggedIn === 'boolean') return { loggedIn: seen.loggedIn, authMethod: typeof seen.authMethod === 'string' ? seen.authMethod : null };
    } catch {}
  }
  return { loggedIn: null };
}

// The other full CLI start on this path, and the one runVersion's memo does not
// cover: listAccounts' first act is `claude auth status --json` (lib/accounts.js
// authStatus), a second Node process per cli-status call on top of the three
// `--version` probes.
//
// Memoised the same way and for the same reason, but keyed on what that command
// READS rather than on the binary: `.credentials.json` holds the OAuth token and
// `.claude.json` the rest of the CLI's state, so a sign-in, a sign-out, an
// account switch or a token refresh rewrites one of them and the next ask spawns
// again. Two stats where there was a process start.
//
// Deliberately here and not in lib/accounts.js: authStatus has another caller,
// the account-switch path (switchTookEffect), and that one is asking precisely
// whether the thing it just did took effect. It must keep seeing live truth.
const claudeLoginMemo = { key: null, row: null };

function loginKey() {
  const parts = [];
  for (const f of [path.join(CLAUDE_DIR, '.credentials.json'), claudeConfigJsonPath()]) {
    parts.push(statKey(f) || '-');
  }
  return parts.join('|');
}

// Mirrors lib/accounts.js configJsonPath(): under CLAUDE_CONFIG_DIR when a file
// is actually there, else the one beside the home directory.
function claudeConfigJsonPath() {
  const base = process.env.CLAUDE_CONFIG_DIR;
  if (base) {
    const inDir = path.join(base, '.claude.json');
    try { if (fs.existsSync(inDir)) return inDir; } catch { /* fall through */ }
  }
  return path.join(os.homedir(), '.claude.json');
}

async function claudeLogin() {
  const key = loginKey();
  if (claudeLoginMemo.key === key && claudeLoginMemo.row) return claudeLoginMemo.row;
  const row = await claudeLoginUncached();
  // Only a definite answer is remembered. `loggedIn: null` is "couldn't tell",
  // and this module's header forbids ever hardening that into a verdict.
  if (row && row.loggedIn !== null) { claudeLoginMemo.key = key; claudeLoginMemo.row = row; }
  return row;
}

async function claudeLoginUncached() {
  if (accountsLib) {
    try {
      const { active } = await accountsLib.listAccounts();
      if (active) {
        return {
          loggedIn: active.loggedIn !== false,
          email: active.email || null,
          orgName: active.orgName || null,
          subscriptionType: active.subscriptionType || null,
          apiProvider: active.apiProvider || null,
          authMethod: active.authMethod || null,
        };
      }
      return { loggedIn: false };
    } catch (e) {
      return { loggedIn: null, error: e.message };
    }
  }
  // No accounts module (a very old agent, or a stripped install): fall back to
  // what is on disk. `loggedIn: null` means "couldn't tell", never "signed out".
  const o = readOauth();
  if (o && o.accessToken) return { loggedIn: true, authMethod: 'claude.ai' };
  return claudeEnv('ANTHROPIC_API_KEY') || claudeEnv('ANTHROPIC_AUTH_TOKEN') ? { loggedIn: true, authMethod: 'api key' } : { loggedIn: false };
}

async function codexLogin() {
  if (!codexAccountsLib) return { loggedIn: null };
  try {
    const { active } = await codexAccountsLib.listAccounts();
    if (!active) return { loggedIn: false };
    return {
      loggedIn: active.loggedIn !== false,
      email: active.email || null,
      orgName: active.orgName || null,
      subscriptionType: active.subscriptionType || active.planType || null,
      authMethod: active.authMethod || null,
    };
  } catch (e) {
    return { loggedIn: null, error: e.message };
  }
}

async function cliStatus({ off = [] } = {}) {
  await findEngines(true);
  const engines = await Promise.all(
    ['claude', 'codex', 'grok', 'antigravity'].map(async (engine) => {
      // Switched off on this machine (features/01 phase 5): nothing is run for it.
      if (off.includes(engine)) return { engine, disabled: true };
      const exe = ENGINES[engine];
      const present = installed(exe);
      // All three in ONE Promise.all, catalog included. The catalog used to be
      // awaited after this pair rather than beside it, so a claude row cost
      // max(version, auth) PLUS a 5s-timeout HTTP call to the models endpoint
      // instead of the max of all three. Nothing downstream reads one of the
      // three to decide another, so the sequence bought nothing.
      const [version, auth, catalog] = await Promise.all([
        present ? runVersion(exe) : Promise.resolve(null),
        engine === 'claude' ? claudeLogin() : engine === 'codex' ? codexLogin() : Promise.resolve(engine === 'antigravity' ? antigravityLogin() : grokLogin()),
        // Claude's catalog is the one the browser fetches through this agent, so the
        // status page answers "why is my model picker empty?" without a second trip.
        engine === 'claude' && present
          ? getClaudeModels().then(
            (models) => ({ ok: true, count: models.length }),
            // `auth` only when this box actually established that the login is the
            // problem (claudeModelsOrThrow's own comment). Absent from an older
            // agent, which every reader treats exactly as it did before: a failure
            // with a reason and no verdict about the login.
            (e) => ({ ok: false, reason: e.reason || e.message, auth: e.auth === true }),
          )
          : Promise.resolve(null),
      ]);
      const row = { engine, installed: present, path: present ? exe : null, version, ...auth };
      // xAI's CLI answers `grok 1.0.50 (c58f321264ba)`; the community
      // @vibe-kit/grok-cli that an earlier Termdeck installed answers a bare
      // `1.0.1` and has no `agent stdio`, so no Grok chat can start on it. It
      // reads as not installed, with the reason, so the fix offered is the
      // install that replaces it.
      if (engine === 'grok' && present && version && !OFFICIAL_GROK_VERSION.test(version)) {
        row.installed = false;
        row.otherCli = '@vibe-kit/grok-cli';
      }
      // Can this machine be signed in FROM the dashboard, or only at its own
      // keyboard? Only this box can answer — it owns the CLI and the shape it
      // was installed in (lib/accounts.js signInSupport). Sent even when already
      // signed in, because the answer governs whether ADDING another account is
      // offered. Absent from an older agent, which the browser reads as "yes"
      // and behaves exactly as it did before.
      if (engine === 'claude' && present && accountsLib && accountsLib.signInSupport) {
        try { row.signIn = accountsLib.signInSupport(); } catch { /* never fail the whole status over it */ }
      }
      if (engine === 'codex' && present && codexAccountsLib && codexAccountsLib.signInSupport) {
        try { row.signIn = codexAccountsLib.signInSupport(); } catch { /* same */ }
      }
      // Its presence is also what tells the dashboard this agent can run the sign-in
      // at all: an older agent sends none and keeps the "run agy" line.
      if (engine === 'antigravity' && present && agyLoginLib) {
        try { row.signIn = agyLoginLib.signInSupport(); } catch { /* same */ }
      }
      if (catalog) row.models = catalog;
      // How this copy is updated (agent/engine-install.js updatePlan): 'npm' or
      // 'self' the agent can run, 'manual' with the command for the machine. The
      // master offers Update only for the first two.
      if (row.installed && engineInstallLib && engineInstallLib.updatePlan && engineInstallLib.PACKAGES[engine]) {
        try {
          const plan = engineInstallLib.updatePlan(engine, exe);
          row.updateVia = plan.kind;
          if (plan.kind === 'manual' && plan.command) row.updateCommand = plan.command;
        } catch { /* never fail the whole status over it */ }
      }
      return row;
    })
  );
  return { engines, checkedAt: Date.now() };
}

// Feature 73: how long the watch coalescer holds fs events before ONE frame
// carries the window's [path, size] pairs. A CLI writing a transcript fires
// several events per second, and each used to cost a blocking statSync and its
// own frame; the master then debounced most of them away on arrival. Anything
// this window hides, the master's own 500ms delta flush hides anyway.
const WATCH_BATCH_MS = 100;
// A registry record older than this is a crashed CLI's leftover, and its pid may
// belong to something else by now (mirrors LIVE_STALE_MS in lib/claude-data.js).
const LIVE_REGISTRY_STALE_MS = 48 * 3600 * 1000;
// The widest frame one flush may send - a mass change (a checkout restored
// whole) becomes several frames rather than one oversized one.
const WATCH_BATCH_MAX = 500;

// ---- readTail's whole-file facts, kept up to date by appends ----------------
// cumulativeUsage, prLink, cwd and the usage seed are facts about the WHOLE
// transcript, which a tail cannot see and the cost chip needs. They used to be
// one whole-file pass per (path, size, mtimeMs), so every append to a chat was
// a full re-read of it, and the memo lived inside one connection. Now the memo
// is the process's, and it keeps what makes an append cheap (features/04 phase
// 9): Claude's parse cursor, fed only the bytes past what it has seen, and for
// Codex the byte after the last complete line with the running answer there.
// A file that shrank, or whose bytes before the old end moved (the probe:
// identity plus the last bytes of what was read), is read whole again.
const TOTALS_MEMO_MAX = 200;
const TOTALS_PROBE_BYTES = 64;
const totalsMemo = new Map(); // path -> { size, mtimeMs, probe, totals, cursor | codex }

async function readRange(filePath, from, to) {
  const len = Math.max(0, to - from);
  const fd = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = len ? await fd.read(buf, 0, len, from) : { bytesRead: 0 };
    return buf.subarray(0, bytesRead);
  } finally { await fd.close(); }
}

async function fileProbe(filePath, offset) {
  const fd = await fsp.open(filePath, 'r');
  try {
    const st = await fd.stat();
    const len = Math.min(TOTALS_PROBE_BYTES, offset);
    const buf = Buffer.alloc(Math.max(0, len));
    const { bytesRead } = len > 0 ? await fd.read(buf, 0, len, offset - len) : { bytesRead: 0 };
    return `${st.dev}:${st.ino}:${buf.subarray(0, bytesRead).toString('base64')}`;
  } finally { await fd.close(); }
}

// Two running usage totals, field by field (machine-host's addCumulative).
function addUsage(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k];
    const y = b[k];
    out[k] = typeof x === 'number' || typeof y === 'number' ? (x || 0) + (y || 0) : null;
  }
  return out;
}

// Whole-file facts for (path, size, mtimeMs). Claude goes through its cursor
// rather than the one-shot because the usage seed (the last message.id whose
// usage was summed) lives only in the cursor's state, and a running total
// handed out without its seed is a total the next delta can double-count.
// Grok keeps none of these on its transcript (its cwd is in summary.json, its
// usage is per turn), so it costs no pass at all. Antigravity's journal has the
// same shape, but its chat's cost is the sum of its turns' usage, so it is
// parsed whole once per (size, mtime): a journal is one file per chat, and
// small next to a Claude transcript.
async function totalsFor(engine, filePath, size, mtimeMs) {
  const none = { cumulativeUsage: null, prLink: null, cwd: null, usageId: null };
  if (!transcriptLib || engine === 'grok') return none;
  if (engine === 'antigravity' && !transcriptLib.parseAntigravityUpdatesText) return none;
  const hit = totalsMemo.get(filePath);
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) {
    totalsMemo.delete(filePath); totalsMemo.set(filePath, hit); // LRU touch
    return hit.totals;
  }
  const remember = (entry) => {
    totalsMemo.delete(filePath);
    totalsMemo.set(filePath, entry);
    while (totalsMemo.size > TOTALS_MEMO_MAX) totalsMemo.delete(totalsMemo.keys().next().value);
    return entry.totals;
  };
  if (engine === 'antigravity') {
    const parsed = transcriptLib.parseAntigravityUpdatesText((await readRange(filePath, 0, size)).toString('utf8'), 0, null);
    return remember({ size, mtimeMs, probe: null, totals: { ...none, cumulativeUsage: parsed.cumulativeUsage || null } });
  }
  let grew = false;
  if (hit && size > hit.size) {
    try { grew = (await fileProbe(filePath, hit.size)) === hit.probe; } catch { grew = false; }
  }
  if (engine === 'claude') {
    if (grew && hit.cursor) {
      const out = hit.cursor.feed(await readRange(filePath, hit.cursor.bytesSeen(), size));
      if (!out.needsRescan) {
        const st = hit.cursor.state();
        const totals = {
          cumulativeUsage: addUsage(hit.totals.cumulativeUsage, out.usageDelta || null),
          prLink: out.prLink || hit.totals.prLink,
          cwd: hit.totals.cwd || out.cwd || null, // first-wins, like the scanner
          usageId: st.turnState && st.turnState.usageId ? st.turnState.usageId : null,
        };
        return remember({ size, mtimeMs, probe: await fileProbe(filePath, size), totals, cursor: hit.cursor });
      }
    }
    const cursor = transcriptLib.createParseCursor('claude', { ringBytes: 0 });
    const out = cursor.feed(await readRange(filePath, 0, size));
    const st = cursor.state();
    const totals = { cumulativeUsage: out.cumulativeUsage || null, prLink: out.prLink || null, cwd: out.cwd || null, usageId: st.turnState && st.turnState.usageId ? st.turnState.usageId : null };
    return remember({ size, mtimeMs, probe: await fileProbe(filePath, size), totals, cursor: out.needsRescan ? null : cursor });
  }
  // Codex: its cumulativeUsage is the LAST token_count's total, not a sum, and
  // its cwd is the head's, so an append only has to be scanned for a newer
  // total. `committed` is the answer up to the last complete line (`offset`);
  // an unterminated last record is read for the answer but not committed.
  const from = grew && hit.codex ? hit.codex.offset : 0;
  const buf = await readRange(filePath, from, size);
  const nl = buf.lastIndexOf(0x0a);
  const complete = nl === -1 ? '' : buf.subarray(0, nl + 1).toString('utf8');
  const tail = buf.subarray(nl + 1).toString('utf8');
  const parsed = complete ? transcriptLib.parseRolloutText(complete, 0, null) : { cumulativeUsage: null, cwd: null };
  const base = from > 0 ? hit.codex : { usage: null, cwd: null };
  const committed = { offset: from + nl + 1, usage: parsed.cumulativeUsage || base.usage, cwd: base.cwd || parsed.cwd || null };
  const tailParsed = tail.trim() ? transcriptLib.parseRolloutText(tail, 0, null) : null;
  const totals = {
    cumulativeUsage: (tailParsed && tailParsed.cumulativeUsage) || committed.usage || null,
    prLink: null,
    cwd: committed.cwd || (tailParsed && tailParsed.cwd) || null,
    usageId: null,
  };
  return remember({ size, mtimeMs, probe: await fileProbe(filePath, size), totals, codex: committed });
}

// What a Claude chat's subagents spent, per model: every agent-*.jsonl under
// <session>/subagents/, each kept as a tally fed only the lines appended since
// the last ask. A file that shrank or was replaced (same probe rule as the
// totals above) is tallied whole again. Null when the chat has no subagents.
const SUBAGENT_TALLY_MAX = 2000;
const subagentTallies = new Map(); // path -> { offset, probe, tally }
async function subagentUsageFor(sessionPath) {
  if (!transcriptLib || !transcriptLib.createSubagentUsageTally) return null;
  const dir = path.join(sessionPath.replace(/\.jsonl$/, ''), 'subagents');
  let names;
  try { names = await fsp.readdir(dir); } catch { return null; }
  let sum = null;
  for (const name of names) {
    if (!/^agent-.+\.jsonl$/.test(name)) continue;
    const fp = path.join(dir, name);
    let size;
    try { size = (await fsp.stat(fp)).size; } catch { continue; }
    let hit = subagentTallies.get(fp);
    try {
      if (hit && (size < hit.offset || (await fileProbe(fp, hit.offset)) !== hit.probe)) hit = null;
      if (!hit) hit = { offset: 0, probe: null, tally: transcriptLib.createSubagentUsageTally() };
      if (size > hit.offset) {
        const buf = await readRange(fp, hit.offset, size);
        const nl = buf.lastIndexOf(0x0a);
        if (nl >= 0) {
          hit.tally.feed(buf.subarray(0, nl + 1));
          hit.offset += nl + 1;
          hit.probe = await fileProbe(fp, hit.offset);
        }
      }
    } catch { continue; }
    subagentTallies.delete(fp);
    subagentTallies.set(fp, hit);
    while (subagentTallies.size > SUBAGENT_TALLY_MAX) subagentTallies.delete(subagentTallies.keys().next().value);
    sum = transcriptLib.addSubagentUsage(sum, hit.tally.totals());
  }
  return sum;
}

// The background shells a transcript recorded, kept per file and fed only the
// lines appended since the last ask (features/04 phase 9). Same probe rule as
// the totals above: a file that did not simply grow is scanned whole.
const SHELL_MEMO_MAX = 64;
const shellMemo = new Map(); // path -> { size, probe, offset, scanner }
async function shellsFor(filePath) {
  const st = await fsp.stat(filePath);
  const hit = shellMemo.get(filePath);
  let base = null;
  if (hit && st.size >= hit.size) {
    try { if ((await fileProbe(filePath, hit.offset)) === hit.probe) base = hit; } catch {}
  }
  const from = base ? base.offset : 0;
  const scanner = base ? base.scanner : transcriptLib.createShellScanner();
  const buf = await readRange(filePath, from, st.size);
  const nl = buf.lastIndexOf(0x0a);
  if (nl !== -1) scanner.feed(buf.subarray(0, nl + 1).toString('utf8'));
  const offset = from + nl + 1;
  shellMemo.delete(filePath);
  shellMemo.set(filePath, { size: st.size, offset, probe: await fileProbe(filePath, offset), scanner });
  while (shellMemo.size > SHELL_MEMO_MAX) shellMemo.delete(shellMemo.keys().next().value);
  // An unterminated last record is part of this answer, never of the memo.
  const tail = buf.subarray(nl + 1).toString('utf8');
  let read = scanner;
  if (tail.trim()) {
    read = scanner.clone();
    read.feed(tail);
  }
  // `runs` is how each backgrounded Agent run ended, by tool_use_id (a scanner
  // from an older transcript.js has no runEndings, and a master that predates
  // the field ignores it).
  // `teammates` is which Agent calls started a teammate, by tool_use_id.
  return { shells: read.result(), runs: read.runEndings ? read.runEndings() : null, teammates: read.teammates ? read.teammates() : null };
}

// ONE session index per process, like the engine-run registry: it outlives the
// connection (makeCapabilities runs once per dial), which is the whole point of
// it. Read TERMDECK_HOME at first use, not at load, for the reason uploadsRoot
// gives. Null on an install missing either module.
let defaultIndex;
function agentVersion() {
  try { return require('./package.json').version || null; } catch { return null; }
}
// `codexThreads`: Codex's own records of its threads, off the native harness's
// shared app-server (agent/codex-harness.js listThreads), which the index builds a
// codex head from instead of parsing the rollout. Null on the legacy harness, and
// any failure (no codex, too old for thread/list, the server would not start) is
// the index's cue to parse the bytes as it always has.
function makeSessionIndex(confinedFn, file, codexThreads = null) {
  if (!sessionIndexLib || !indexHeadLib) return null;
  return sessionIndexLib.createSessionIndex({
    file,
    version: agentVersion(),
    candidate: indexCandidate,
    readHead: (ask) => indexHeadLib.readIndexHead(ask, headIo()),
    confined: confinedFn,
    ...(codexThreads && typeof indexHeadLib.codexThreadHead === 'function' ? {
      codexThreads,
      threadHead: (thread, ask) => indexHeadLib.codexThreadHead(thread, ask, headIo()),
    } : {}),
  });
}
// Asks only a server that is already up, never spawns one: the index is synced on
// every dial, and a machine whose owner has not touched Codex through Termdeck
// since the agent started should not grow an app-server to name its sidebar rows.
// Until the first Codex turn or `codex` op starts it, the bytes answer, as before.
function codexThreadsOf(runs, exeFn, env) {
  return async () => {
    const h = runs && runs.codexHarness;
    const exe = exeFn();
    if (!h || !exe || !h.servers()) return null;
    return h.listThreads({}, { engine: 'codex', exe, env: env() });
  };
}
function defaultSessionIndex() {
  if (defaultIndex === undefined) {
    const home = process.env.TERMDECK_HOME || path.join(os.homedir(), '.termdeck');
    defaultIndex = makeSessionIndex(confined, path.join(home, 'session-index.json'), codexThreadsOf(DEFAULT_RUNS, () => ENGINES.codex, () => process.env));
  }
  return defaultIndex;
}

function makeCapabilities(send, opts = {}) {
  // The roots this instance guards against. Defaults are the environment's, so the
  // agent behaves exactly as it did; a test passes { roots: { claudeDir, codexHome,
  // grokDir } } and gets a capability set that answers about a fixture. Shadowing
  // the module-level bindings on purpose: every guard in this file already names
  // `confined`, `REAL_ROOTS`, `rootOf` and `CLAUDE_DIR`, so injecting is one
  // declaration here rather than an argument threaded through forty case bodies.
  const { REAL_ROOTS, rootOf, confined, dirs, ROOTS, inSessionTree } = opts.roots ? makeConfinement(opts.roots) : DEFAULT_CONFINEMENT;
  const CLAUDE_DIR = dirs.claudeDir;
  const GROK_DIR = dirs.grokDir;
  const AGY_DIR = dirs.agyDir; // null for a fixture that named no Antigravity root
  // The journal root is Termdeck's own folder, so it exists from the start. The
  // master's watch on a path that is not there yet is refused and only retried on
  // a backoff of minutes, which left a first chat's sidebar row untitled and stale.
  if (AGY_DIR) { try { fs.mkdirSync(path.join(AGY_DIR, 'sessions'), { recursive: true }); } catch {} }

  // The three libraries this instance drives, injected on the same terms as
  // `roots` above: the default is the module's own binding, so the agent behaves
  // exactly as it did, and a test hands in a double. Same one-declaration trick:
  // every site below already names `chokidarLib` and `procTree`.
  //
  // `!== undefined` rather than `||` for two of them, because passing `null` is a
  // MEANINGFUL argument: it is the box where chokidar would not load or where
  // proc-tree is missing from the install, and those two branches are the ones
  // that answer a person "this machine cannot watch" and "update the agent"
  // instead of doing the work. Until now neither was reachable from a test at
  // all, so the only way to see either sentence was to break an install.
  const chokidarLib = opts.chokidar !== undefined ? opts.chokidar : chokidar;
  const procTree = opts.procTree !== undefined ? opts.procTree : procTreeLib;

  // The providers, on the same terms again. These are the frames that shell out or
  // talk to a network service, and until they were injectable not one of them could
  // be asked a question without a real Claude login, a real ChatGPT login, a real
  // git checkout and a real ~/.claude to walk. That is why all seven had no test.
  //
  // Two shapes, and the difference is whether `null` means anything on a real box:
  //
  //   `||`, for the modules a box always has. limits/usage/diff are plain requires,
  //   not guarded ones, and no case has ever had a missing-module branch for them,
  //   so `null` would only produce a capability set that throws a TypeError where
  //   the shipped one throws MODULE_NOT_FOUND. Kept as a thunk rather than a value
  //   because that is the call shape the cases had: `require('./usage')` inside the
  //   handler means a box that never opens #/usage never loads it, and hoisting it
  //   to a module binding here would quietly change that. (`./limits` is already
  //   loaded at module scope by setCodexExe, so its thunk only preserves the shape.)
  //
  //   `!== undefined`, for the guarded ones. A `null` here is a real machine
  //   mid-rollout whose install is missing that file, and its refusal sentence is
  //   what a person reads. Same reasoning that made { chokidar, procTree } worth
  //   injecting rather than defaulting.
  const limitsMod = opts.limits ? () => opts.limits : () => require('./limits');
  const usageMod = opts.usage ? () => opts.usage : () => require('./usage');
  const diff = opts.diff || diffLib;
  const accounts = opts.accounts !== undefined ? opts.accounts : accountsLib;
  const codexAccounts = opts.codexAccounts !== undefined ? opts.codexAccounts : codexAccountsLib;
  const codexAttachment = opts.codexAttachment !== undefined ? opts.codexAttachment : codexAttachmentLib;
  // The two that are a FUNCTION rather than a module, because that is the seam
  // that exists: both are module-level in this file, both close over the process's
  // own ENGINES and credential paths, and both reach the network. Injecting the
  // call rather than carving out two new agent files keeps AGENT_FILES where it is
  // and still makes every branch of the two cases reachable, which is all the
  // conversion needs: what is in the CASE is an engine allowlist and a failure
  // shape, and the failure shape is the part that has silently differed before.
  const claudeModels = opts.claudeModels || getClaudeModels;
  const cliStatusFn = opts.cliStatus || cliStatus;

  // The engine allowlist this instance will start, injected last and on `||` terms:
  // `ENGINES` is resolved off three env vars and the disk, so a
  // process had exactly one answer to "which claude" and a test could not spawn
  // anything it was willing to be responsible for. This is the whole of what makes
  // an engine run narrow, and until it was injectable the only way to exercise it
  // was to run a real coding CLI, which the suite rules forbid outside the live tier.
  const engineExes = opts.engines || ENGINES;

  // The session index: the process's own for the real roots, a memory-only one
  // per instance for a test's fixture roots (their confinement is not the
  // process's), or whatever the test hands in.
  const runs = opts.runs || DEFAULT_RUNS; // engine runs; module-level, they outlive this connection
  // The native harness's shared-server call for the Extensions page, the MCP list
  // and the command catalog, which then ask the server the turns run on instead of
  // reading config files or spawning a second app-server. Null on the legacy
  // harness, and every caller keeps its old path for null.
  const codexNativeRpc = runs && runs.codexNative && runs.codexHarness
    ? (method, params, { timeoutMs } = {}) => runs.codexHarness.request(method, params, { timeoutMs },
      engineExes.codex ? { engine: 'codex', exe: engineExes.codex, env: process.env } : null)
    : null;
  // A test that hands in the legacy rpc (extensionsCodexRpc) has chosen the legacy
  // Extensions path; one that wants the native one hands in extensionsCodexNativeRpc.
  const extensionsNativeRpc = opts.extensionsCodexNativeRpc !== undefined ? opts.extensionsCodexNativeRpc
    : opts.extensionsCodexRpc ? null : codexNativeRpc;
  const sessionIndex = opts.sessionIndex !== undefined ? opts.sessionIndex
    : opts.roots ? makeSessionIndex(confined, null, codexThreadsOf(runs, () => engineExes.codex, () => process.env)) : defaultSessionIndex();

  const watchers = new Map(); // watchId -> chokidar watcher
  const watchPaths = new Map(); // watchId -> the path it watches, so an engine switched off can drop its own
  const watchBatches = new Map(); // watchId -> { paths: Set, timer } - the fs-event coalescer (feature 73)
  const engineSubs = new Map(); // engineEvents id -> unsubscribe, for this connection only
  const codexWatches = new Map(); // codexWatch id -> unsubscribe, for this connection only

  // ---------------------------------------------------------------------------
  // Engines switched off on this machine (features/01 phase 5)
  // ---------------------------------------------------------------------------
  // The master names them on its welcome and again on an `engines` frame when the
  // owner flips one (relay.js). For an engine that is off this agent watches
  // nothing under its root, starts no process for it (the shared `codex
  // app-server` and `grok agent stdio`, an `agy acp`) and asks it no status or
  // limit question. The master already leaves the engine out of its index and
  // its lists, which is what holds for an agent older than this; the refusals
  // here are what make "off costs nothing" true on the machine itself.
  const offEngines = new Set();
  const ROOT_ENGINES = ['claude', 'codex', 'grok', 'antigravity']; // ROOTS by position
  const engineOfPath = (p) => {
    if (typeof p !== 'string' || !p) return null;
    const rp = path.resolve(p);
    for (let i = 0; i < ROOTS.length; i++) {
      for (const r of [REAL_ROOTS[i], ROOTS[i] && path.resolve(ROOTS[i])]) {
        if (r && (rp === r || rp.startsWith(r + path.sep))) return ROOT_ENGINES[i];
      }
    }
    return null;
  };
  const switchedOff = (engine) => fail(`${engine} is switched off on this machine. Turn it on in Termdeck, Settings, Machines & accounts`, 'ENGINE_OFF');
  // Thrown before a handler runs, so the refusal rides the op's own reply.
  // A CLI whose files npm is replacing is not started: a turn, an rpc, or (for
  // Codex) a read that would spawn its app-server. The update takes a minute.
  function updateGate(m) {
    const inst = opts.engineInstaller || (engineInstallLib && installerSingleton);
    const busy = inst && typeof inst.busyWith === 'function' ? inst.busyWith() : null;
    if (!busy) return;
    const hit = (m.t === 'engineRun' && (m.op === 'start' || m.op === 'rpc') && m.engine === busy)
      || (busy === 'codex' && (m.t === 'codex' || m.t === 'codexAccounts'));
    if (hit) throw fail(`${engineInstallLib.nameOf ? engineInstallLib.nameOf(busy) : busy} is being updated on this machine. Try again in a minute.`, 'ENGINE_UPDATING');
  }
  function engineGate(m) {
    if (!offEngines.size) return;
    const off = (e) => { if (offEngines.has(e)) throw switchedOff(e); };
    if (m.t === 'watch' || m.t === 'indexScan') { const e = engineOfPath(m.path); if (e) off(e); return; }
    if (m.t === 'engineRun' && (m.op === 'start' || m.op === 'rpc')) return off(m.engine);
    // A turn of a switched-off engine takes no answer, steer or follow-up: an
    // Allow that raced the switch must not run its tool. Stop and interrupt
    // still pass, they are how it ends.
    if (m.t === 'engineRun' && (m.op === 'answer' || m.op === 'steer' || m.op === 'submit') && runs && typeof runs.list === 'function') {
      const run = runs.list().find((r) => r.runId === String(m.runId));
      if (run) return off(run.engine);
    }
    if (m.t === 'codex' || m.t === 'codexWatch' || m.t === 'codexAccounts') return off('codex');
    if (m.t === 'accounts' || m.t === 'contextUsage') return off('claude');
    if (m.t === 'models') return off(m.engine || 'claude');
  }
  function setDisabledEngines(list) {
    const next = new Set((Array.isArray(list) ? list : []).filter((e) => ROOT_ENGINES.includes(e)));
    if (next.size >= ROOT_ENGINES.length) return [...offEngines]; // never all four: ignore a list that says so
    const added = [...next].filter((e) => !offEngines.has(e));
    offEngines.clear();
    for (const e of next) offEngines.add(e);
    for (const engine of added) {
      for (const [id, p] of watchPaths) {
        if (engineOfPath(p) !== engine) continue;
        const w = watchers.get(id);
        if (w) { try { w.close(); } catch {} watchers.delete(id); }
        const b = watchBatches.get(id);
        if (b) { if (b.timer) clearTimeout(b.timer); watchBatches.delete(id); }
        watchPaths.delete(id);
      }
      if (engine === 'codex') {
        for (const unsub of codexWatches.values()) { try { unsub(); } catch {} }
        codexWatches.clear();
      }
      // The shared child goes now (a running turn on it ends with it); nothing
      // starts another while the engine stays off.
      if (engine !== 'claude' && runs && typeof runs.recycle === 'function') {
        try { Promise.resolve(runs.recycle(engine)).catch(() => {}); } catch {}
      }
      // Claude has no shared child: each chat is its own CLI. Every one of them
      // stops (the turn, its pending approvals and the CLI), as a Stop would.
      if (engine === 'claude' && runs && typeof runs.list === 'function' && typeof runs.stop === 'function') {
        for (const r of runs.list()) {
          if (r.engine === 'claude' && !r.exited) { try { runs.stop(r.runId); } catch {} }
        }
      }
    }
    if (added.length) try { require('./log').info(`Termdeck switched off ${added.join(', ')} on this machine: nothing is started or watched for ${added.length > 1 ? 'them' : 'it'}.`); } catch { /* the log is a nicety */ }
    return [...offEngines];
  }

  // ---------------------------------------------------------------------------
  // Converted ops
  // ---------------------------------------------------------------------------
  // A handler returns the FIELDS of its reply and the registry stamps the rest:
  // `t` off the row in agent-protocol.js, `id` off the request, `ok` off whether it
  // threw. That is the whole prize of this conversion. This file carried 163
  // hand-written send({ t: ... }) sites, and every one of them was a chance to
  // stamp a type the master does not dispatch on; a mis-stamped type is a frame the
  // master bins while its caller waits out the full timeout.
  //
  // The plan wrote defineOp({ name, reply, timeoutMs, handler }). `reply` and
  // `timeoutMs` are not arguments here: the row already holds both, and a second
  // copy in this file is exactly the drift the table was written to end.
  //
  // `onError` is for the ops whose UNEXPECTED failures do not all read the same
  // way. Most report the errno; a few translate EACCES into a sentence and carry
  // their own code so the browser can tell "you cannot read this" from "this went
  // wrong". It returns the failure BODY and the registry stamps the envelope, so
  // there is still exactly one place a reply type can be written.
  const ops = new Map();
  const defineOp = (name, handler, { onError = null } = {}) => {
    const row = protocol.frame(name);
    // Thrown at CONSTRUCTION, not on the frame: an op defined under a name the
    // table does not carry fails the first test that builds a capability set,
    // rather than the first customer who asks for it.
    if (!row) throw new Error(`defineOp('${name}'): agent-protocol.js has no row for it`);
    ops.set(name, { family: row.family, reply: row.reply, handler, onError });
  };

  // The two failure translations the ops below share. EACCES/EPERM is the one
  // errno a person can act on ("this is not yours to read"), so it becomes a
  // sentence; everything else stays a code the log can be grepped for.
  const denied = (e) => !!e && (e.code === 'EACCES' || e.code === 'EPERM');

  // The registry's default failure body is `e.code || e.message`, which is right
  // for a disk read: ENOENT says everything a caller needs. It is wrong for
  // anything that shells out or calls a provider, where the code is the transport's
  // ("ENOENT" for a missing binary, "ERR_BAD_REQUEST" for an HTTP client) and the
  // MESSAGE is the only part that names what went wrong. Every one of those cases
  // reported `e.message` by hand; this is that, once.
  const justMessage = { onError: (e) => ({ error: e && e.message }) };

  // ---- family 1: the confined reads ------------------------------------------
  // Converted first because all five are the same shape exactly: a confinement
  // guard, one read, and an errno on the way out. tests/agent-capability-reads.mjs
  // covers them, and covers them against a fixture rather than the developer's own
  // ~/.claude, which is what the roots injection above bought.

  defineOp('stat', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    const s = await fsp.stat(m.path);
    return { size: s.size, mtimeMs: s.mtimeMs };
  });

  defineOp('list', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    const ents = await fsp.readdir(m.path, { withFileTypes: true });
    const entries = [];
    for (const e of ents) {
      let size = 0, mtimeMs = 0;
      if (e.isFile()) { try { const s = await fsp.stat(path.join(m.path, e.name)); size = s.size; mtimeMs = s.mtimeMs; } catch {} }
      entries.push({ name: e.name, dir: e.isDirectory(), size, mtimeMs });
    }
    return { entries };
  });

  // Recursive file walk (one round trip vs one-per-dir). Files only, capped. Confined.
  defineOp('listTree', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    const ents = await fsp.readdir(m.path, { recursive: true, withFileTypes: true });
    const files = [];
    for (const e of ents) {
      if (!e.isFile()) continue;
      const full = path.join(e.parentPath || m.path, e.name);
      let st; try { st = await fsp.stat(full); } catch { continue; }
      files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
      if (files.length >= 4000) break; // ponytail: cap the payload; enrich w/ agent-side index if a fleet outgrows it
    }
    return { files };
  });

  // Answers `fileChunk`, not `readFile`. One of the three frames whose reply is not
  // named after its request, which is precisely the pairing nobody could hold in
  // their head before the table wrote it down.
  defineOp('readFile', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    const fd = await fsp.open(m.path, 'r');
    try {
      const st = await fd.stat();
      const offset = m.offset || 0;
      const len = m.len == null ? Math.max(0, st.size - offset) : m.len;
      const buf = Buffer.alloc(Math.max(0, len));
      const { bytesRead } = len > 0 ? await fd.read(buf, 0, len, offset) : { bytesRead: 0 };
      // A Buffer, not base64. sendReply decides how it crosses the wire; this
      // handler has no opinion and no longer pays a +33% encode either way.
      return { data: buf.subarray(0, bytesRead), size: st.size, eof: offset + bytesRead >= st.size };
    } finally { await fd.close(); }
  });

  // Answers `tailChunk`. The last bytes of a transcript, from a line boundary, plus
  // how many lines precede them. Same confinement as readFile because it IS a
  // readFile, with the offset chosen HERE because only this side can see the file
  // cheaply. It is what stops a 51 MB chat from crossing the tunnel to show fifteen
  // messages; the counting pass is local disk I/O.
  //
  // features/04 phase 4 grew the request and the reply, all optional, all
  // shape-gated on the master's side so an older agent's answer still works:
  //   fillTo { preview, cap, engine }  widen the window HERE, from 64 KiB up to
  //                                    `cap`, until `preview` messages parse
  //                                    from it. The master used to escalate
  //                                    itself, one tunnel round trip per rung.
  //                                    With `anchor` (a message count), also
  //                                    until the window starts where a turn
  //                                    does (transcript.js tailAnchored), and
  //                                    the reply says which in `anchored`.
  //   totals                           one whole-file META pass, memoised by
  //                                    (path, size, mtimeMs): cumulativeUsage,
  //                                    prLink, cwd and the usage seed, which a
  //                                    tail cannot see and the cost chip needs.
  //   turnHint                         the codex/grok turn in effect at the cut,
  //                                    so a tail-born cursor carries a real turn
  //                                    id and is resumable.
  // and answers `cutOffset` (the byte `data` starts at), `totals`, `lastTurnId`.
  const tailEngineOf = (m) => {
    const e = (m.fillTo && m.fillTo.engine) || m.engine;
    return e === 'codex' || e === 'grok' || e === 'antigravity' ? e : 'claude';
  };
  const parseTailText = (engine, text) => {
    if (engine === 'codex') return transcriptLib.parseRolloutText(text, 0, null);
    if (engine === 'grok') return transcriptLib.parseGrokUpdatesText(text, 0, null);
    // Antigravity's journal has Grok's envelope. Its own reader when the parser has
    // one (it names tools differently), Grok's on an install that predates it.
    if (engine === 'antigravity') return (transcriptLib.parseAntigravityUpdatesText || transcriptLib.parseGrokUpdatesText)(text, 0, null);
    return transcriptLib.parseTranscriptText(text, 0);
  };
  // The turn in effect at `cutOffset`: the last task_started (codex) or the
  // last promptId (grok) before it, scanned backwards in bounded chunks. A
  // task_started that names no turn_id ends the scan with null rather than
  // reaching past it to an OLDER turn, which would be the wrong answer.
  const lastTurnIdBefore = async (engine, filePath, cutOffset) => {
    if (engine === 'codex') {
      const hit = await tailReadLib.scanBackLines(filePath, cutOffset, (line) => {
        if (line.indexOf('task_started') < 0) return null;
        let rec; try { rec = JSON.parse(line); } catch { return null; }
        if (!rec || rec.type !== 'event_msg' || !rec.payload || rec.payload.type !== 'task_started') return null;
        return { id: typeof rec.payload.turn_id === 'string' && rec.payload.turn_id ? rec.payload.turn_id : null };
      });
      return hit ? hit.id : null;
    }
    if (engine === 'grok' || engine === 'antigravity') {
      const hit = await tailReadLib.scanBackLines(filePath, cutOffset, (line) => {
        if (line.indexOf('promptId') < 0 && line.indexOf('prompt_id') < 0) return null;
        let rec; try { rec = JSON.parse(line); } catch { return null; }
        const id = transcriptLib.grokPromptId(rec);
        return id ? { id } : null;
      });
      return hit ? hit.id : null;
    }
    return null;
  };
  // The rungs past the cap a stripped tail may climb on disk: a chat of
  // pictures needs megabytes of file for fifteen messages, and none of those
  // megabytes cross the tunnel.
  const STRIP_WINDOWS = [16 * 1024 * 1024, 32 * 1024 * 1024];
  // stripImages: the master takes pictures by URL (lib/cloud/transcript-images.js),
  // so their base64 stays here and only a stub and its place cross the tunnel
  // (tail-read.js stripImagePayloads). The window then widens on disk past the
  // cap until the bytes that will be SENT reach it.
  const stripperFor = (m) => {
    const min = m.stripImages && tailReadLib && tailReadLib.stripImagePayloads ? Math.max(4096, Math.floor(Number(m.stripImages)) || 0) : 0;
    return min ? (t) => {
      const s = tailReadLib.stripImagePayloads(t.buf, min);
      return s.strips.length ? { ...t, buf: s.buf, strips: s.strips } : t;
    } : null;
  };
  // Offsets in the FILE, so the master can fetch a picture with a plain readFile.
  const stripsOut = (t) => (t.strips ? t.strips.map((x) => ({ ...x, offset: (t.cutOffset || 0) + x.offset })) : null);
  defineOp('readTail', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    if (!tailReadLib) throw fail('agent outdated: tail-read.js missing', 'AGENT_OUTDATED');
    const maxBytes = Math.max(4096, Math.min(8 * 1024 * 1024, m.maxBytes || tailReadLib.TAIL_BYTES));
    // headBytes: some engines write model/effort/permission mode ONCE at the top of
    // the rollout, so the master asks for the opening records too. Bounded here as
    // well: this is a capability, not a file server.
    const headBytes = Math.max(0, Math.min(256 * 1024, m.headBytes || 0));
    const engine = tailEngineOf(m);
    const fill = m.fillTo && typeof m.fillTo === 'object' && transcriptLib ? m.fillTo : null;
    const strip = stripperFor(m);
    let tail;
    let anchor = 0;
    let anchored = null; // what the last rung judged; null when nobody asked
    if (fill) {
      const preview = Math.max(0, Math.min(100, Math.floor(fill.preview) || 0));
      const cap = Math.max(maxBytes, Math.min(8 * 1024 * 1024, fill.cap || tailReadLib.TAIL_BYTES_MAX));
      anchor = transcriptLib.tailAnchored ? Math.max(0, Math.min(100, Math.floor(fill.anchor) || 0)) : 0;
      // The ladder starts under the master's budget on purpose: 64 KiB fills
      // most chats, and the budget it named is the rung an older agent would
      // have read in one go.
      const windows = [Math.min(tailReadLib.FILL_WINDOWS[0], maxBytes), maxBytes, ...tailReadLib.FILL_WINDOWS, ...(strip ? STRIP_WINDOWS : [])];
      // What each rung read, before the pictures came out of it, and the file
      // byte the first rung that held `preview` messages started at: the tail
      // this would have answered with had nobody asked for an anchor.
      let raw = null;
      let countedAt = null;
      tail = await tailReadLib.readTailFilled(m.path, {
        windows,
        cap,
        headBytes,
        transform: (t) => { raw = t; return strip ? strip(t) : t; },
        rawCap: strip ? STRIP_WINDOWS[STRIP_WINDOWS.length - 1] : cap,
        filled: (t) => {
          anchored = null;
          if (!(preview > 0)) return true;
          let msgs;
          try { msgs = parseTailText(engine, t.buf.toString('utf8')).messages; } catch { return true; }
          if (tailReadLib.tailUnderfilled({ messageCount: msgs.length, preview, whole: t.whole })) return false;
          if (!anchor) return true;
          if (countedAt == null) countedAt = t.cutOffset || 0;
          anchored = t.whole || transcriptLib.tailAnchored(msgs, preview, anchor);
          return anchored;
        },
      });
      // A whole file never reaches `filled`, and is anchored by being whole.
      if (anchor && tail.whole) anchored = true;
      // The widening was a read of this disk; the reply crosses the tunnel. So
      // an anchored tail goes back cut to what the anchor needed: the window
      // previewWindow will take from it (its prompt and the checkpoint above
      // it), and never less than the tail that filled by count. Measured on
      // the chat this was found on: 59 KB by count, the whole 305 KB file
      // widened, and the window is four messages above the first.
      if (anchor && anchored && countedAt != null && tailReadLib.trimTail && raw && countedAt > (raw.cutOffset || 0)) {
        let want = 0;
        try { want = transcriptLib.previewWindow(parseTailText(engine, tail.buf.toString('utf8')).messages, preview, anchor).messages.length; } catch { want = 0; }
        const cut = want > 0 ? tailReadLib.trimTail(raw, {
          floorOffset: countedAt,
          headBytes,
          transform: strip,
          enough: (b) => parseTailText(engine, b.toString('utf8')).messages.length >= want,
        }) : null;
        if (cut) tail = cut;
      }
    } else {
      tail = await tailReadLib.readTail(m.path, maxBytes, { headBytes });
      if (strip) tail = strip(tail);
    }
    const out = {
      data: tail.buf,
      head: tail.head || null,
      startLine: tail.startLine,
      cutOffset: tail.cutOffset || 0,
      whole: tail.whole,
      size: tail.size,
      mtimeMs: tail.mtimeMs,
    };
    if (tail.strips) out.strips = stripsOut(tail);
    if (anchor) out.anchored = anchored === true;
    if (m.totals && transcriptLib) out.totals = await totalsFor(engine, m.path, tail.size, tail.mtimeMs);
    if (m.turnHint && transcriptLib && engine !== 'claude') {
      out.lastTurnId = tail.whole ? null : await lastTurnIdBefore(engine, m.path, out.cutOffset);
    }
    return out;
  });

  // One page of scroll-back (features/04 phase 5): the whole lines ending at
  // `endOffset`, from a line boundary, widened here over the ladder readTail
  // climbs until `fillTo.preview` messages parse from the page. The master
  // used to answer a page off a whole-file parse it had to pull across the
  // tunnel first; this crosses the page's own bytes and nothing else.
  defineOp('readBefore', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    if (!tailReadLib || !tailReadLib.readBeforeFilled) throw fail('agent outdated: tail-read.js missing', 'AGENT_OUTDATED');
    const endOffset = Math.max(0, Math.floor(Number(m.endOffset)) || 0);
    // The same 8 MiB this side clamps every window ask to is the most one
    // RECORD may cost a page: a longer line is skipped (an empty page, the
    // cut at its start, `skippedBytes` saying so), never shipped whole.
    const lineMax = 8 * 1024 * 1024;
    const maxBytes = Math.max(4096, Math.min(lineMax, m.maxBytes || tailReadLib.TAIL_BYTES));
    const engine = tailEngineOf(m);
    const fill = m.fillTo && typeof m.fillTo === 'object' && transcriptLib ? m.fillTo : null;
    const strip = stripperFor(m);
    let page;
    if (fill) {
      const preview = Math.max(0, Math.min(200, Math.floor(fill.preview) || 0));
      const cap = Math.max(maxBytes, Math.min(lineMax, fill.cap || tailReadLib.TAIL_BYTES_MAX));
      const windows = [Math.min(tailReadLib.FILL_WINDOWS[0], maxBytes), maxBytes, ...tailReadLib.FILL_WINDOWS, ...(strip ? STRIP_WINDOWS : [])];
      page = await tailReadLib.readBeforeFilled(m.path, endOffset, {
        windows,
        cap,
        lineMax,
        transform: strip,
        rawCap: STRIP_WINDOWS[STRIP_WINDOWS.length - 1],
        filled: (p) => {
          if (!(preview > 0)) return true;
          let msgs;
          try { msgs = parseTailText(engine, p.buf.toString('utf8')).messages; } catch { return true; }
          // A stripped page counts what it will SHOW: a Codex turn is one
          // message of many tool calls, and a page cut inside one would never
          // reach `preview` messages and climb to the cap every time.
          const count = strip ? msgs.reduce((n, x) => n + Math.max(1, (x.blocks || []).length), 0) : msgs.length;
          return count >= preview;
        },
      });
    } else {
      page = await tailReadLib.readBefore(m.path, endOffset, maxBytes, { lineMax });
      if (strip) page = strip(page);
    }
    const out = {
      data: page.buf,
      startLine: page.startLine,
      cutOffset: page.cutOffset || 0,
      whole: page.whole,
      size: page.size,
      mtimeMs: page.mtimeMs,
      skippedBytes: page.skippedBytes || 0,
    };
    if (page.strips) out.strips = stripsOut(page);
    if (m.turnHint && transcriptLib && engine !== 'claude') {
      out.lastTurnId = page.whole ? null : await lastTurnIdBefore(engine, m.path, out.cutOffset);
    }
    return out;
  });

  // Where jsonl line `line` starts, counted on this disk (features/04 phase 4).
  // The one question a browser that lost its cursor token still has an answer
  // to is its LINE count, and this turns that back into a byte the master can
  // resume from with one offset read instead of the whole file.
  defineOp('lineOffset', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    if (!tailReadLib || !tailReadLib.lineOffset) throw fail('agent outdated: tail-read.js missing', 'AGENT_OUTDATED');
    return tailReadLib.lineOffset(m.path, Number(m.line) || 0);
  });

  // The background shells one transcript records, scanned where the file is.
  // Same scanner the master used to run over the whole file after pulling it
  // across the tunnel; a few hundred bytes of records come back instead.
  defineOp('bgShellScan', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    if (!transcriptLib || !transcriptLib.scanBackgroundShells) throw fail('agent outdated: transcript.js missing', 'AGENT_OUTDATED');
    if (!transcriptLib.createShellScanner) return { shells: transcriptLib.scanBackgroundShells(await fsp.readFile(m.path, 'utf8')) };
    return shellsFor(m.path);
  });

  // What one Claude chat's subagents spent, per model, tallied where their
  // transcripts live. The chat's own cumulativeUsage cannot see them.
  defineOp('subagentUsage', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    if (!transcriptLib || !transcriptLib.createSubagentUsageTally) throw fail('agent outdated: transcript.js missing', 'AGENT_OUTDATED');
    return { usage: await subagentUsageFor(m.path) };
  });

  // ---- family 2: the folder picker -------------------------------------------
  // The three frames that deliberately reach OUTSIDE the transcript roots, because
  // the thing they exist for is choosing a project folder, and a project folder is
  // by definition not under .claude/.codex. They stay narrow on every other axis
  // instead, and each of those narrowings is a test in
  // tests/agent-capability-fs.mjs rather than a comment nobody can check.

  // Boolean-only validation for a user-supplied project folder. This does not list
  // or read the directory; it mirrors the spawn-time cwd stat.
  defineOp('cwdCheck', async (m) => {
    const cwd = typeof m.path === 'string' ? m.path : '';
    if (!cwd) throw fail('Folder is required', 'BAD_CWD');
    let st;
    try { st = await fsp.stat(cwd); } catch { throw fail(`Folder does not exist: ${cwd}`, 'BAD_CWD'); }
    if (!st.isDirectory()) throw fail(`Not a folder: ${cwd}`, 'BAD_CWD');
    return { cwd };
  });

  // Folder picker (Settings, Projects, "Add folder"). DELIBERATELY OUTSIDE the
  // ROOTS confinement, and narrow in the other two axes instead: DIRECTORY NAMES
  // ONLY (no file names, no contents, no sizes; readFile is still root-confined and
  // always will be), and read-only. 'spawn' already takes an arbitrary cwd and
  // 'cwdCheck' already stats an arbitrary path, so the master could already probe a
  // path it guessed; this lets it enumerate rather than guess. That IS a real
  // widening, a master compromise can now map the customer's directory tree,
  // accepted knowingly so the cloud picker matches the hub's. It still cannot read
  // a single byte of any file it finds.
  defineOp('fsList', async (m) => {
    const dir = typeof m.path === 'string' && m.path.trim() ? path.resolve(m.path.trim()) : os.homedir();
    let st;
    try { st = await fsp.stat(dir); } catch { throw fail(`Folder does not exist: ${dir}`, 'BAD_CWD'); }
    if (!st.isDirectory()) throw fail(`Not a folder: ${dir}`, 'BAD_CWD');
    try {
      const ents = await fsp.readdir(dir, { withFileTypes: true });
      const entries = [];
      let truncated = false;
      for (const e of ents) {
        let isDir = e.isDirectory();
        if (!isDir && e.isSymbolicLink()) {
          try { isDir = (await fsp.stat(path.join(dir, e.name))).isDirectory(); } catch { isDir = false; }
        }
        if (!isDir || e.name.startsWith('.')) continue;
        if (entries.length >= 500) { truncated = true; break; }
        entries.push({ name: e.name, path: path.join(dir, e.name) });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const parent = path.dirname(dir);
      return { path: dir, parent: parent === dir ? null : parent, home: os.homedir(), sep: path.sep, entries, truncated };
    } catch (e) {
      const denied = e.code === 'EACCES' || e.code === 'EPERM';
      throw fail(denied ? `Permission denied: ${dir}` : (e.code || e.message), 'FS_LIST_FAILED');
    }
  });

  // The agent's only write outside a transcript root, and it is one mkdir of one
  // NAMED CHILD under an existing parent: a separator in the name is rejected, so
  // there is no path to traverse with, and mkdir is non-recursive so a wrong parent
  // errors instead of being conjured up. It creates an EMPTY directory and nothing
  // else: no file ever gets written through this, and nothing existing can be
  // touched (EEXIST).
  defineOp('fsMkdir', async (m) => {
    const parent = typeof m.parent === 'string' ? m.parent.trim() : '';
    const name = typeof m.name === 'string' ? m.name.trim() : '';
    if (!parent) throw fail('Parent folder is required', 'BAD_CWD');
    if (!name || name === '.' || name === '..' || name.length > 100 || /[\\/:*?"<>|\x00-\x1f]/.test(name)) {
      throw fail('That name has characters a folder can’t contain.', 'BAD_NAME');
    }
    const dir = path.join(parent, name);
    // Belt and braces on the separator check above: whatever the name was, the
    // thing being created must be a DIRECT child of the parent that was named.
    if (path.dirname(path.resolve(dir)) !== path.resolve(parent)) {
      throw fail('That name has characters a folder can’t contain.', 'BAD_NAME');
    }
    try {
      await fsp.mkdir(dir);
    } catch (e) {
      if (e.code === 'EEXIST') throw fail(`“${name}” already exists here.`, 'EEXIST');
      const denied = e.code === 'EACCES' || e.code === 'EPERM';
      throw fail(e.code === 'ENOENT' ? `Folder does not exist: ${parent}` : denied ? `Permission denied: ${parent}` : (e.code || e.message), 'MKDIR_FAILED');
    }
    return { path: dir };
  });

  // An attachment, staged where a CLI can read it. The second write outside a
  // transcript root, and the first that carries BYTES THE MASTER CHOSE, so it is
  // the narrowest thing in this file:
  //
  //   * the directory is computed HERE, never taken from the request. The master
  //     names a bucket and a file name; it cannot name a path. ~/.termdeck is
  //     the agent's own home and uploads/ is one directory inside it.
  //   * the bucket must match BUCKET_RE (no separators, no '..'), and the file
  //     name goes through safeUploadName, which throws away everything that
  //     could make it point elsewhere. Both checks ran on the master already;
  //     this is the run that matters, because it is the one on the user's box.
  //   * the extension must be on lib/upload-types.js's list. A .sh or a .dll is
  //     refused here and not merely left out of the picker, so a master that
  //     asked for one gets a named refusal in the agent's log.
  //   * 'wx' and mode 0600: the write fails if anything already exists at that
  //     name, symlink included, so nothing here can be aimed at a file that
  //     matters by planting a link first, and nothing lands executable.
  //
  // Uploads are turn INPUTS, not storage: every write first sweeps buckets
  // nothing has touched for UPLOAD_TTL_MS, which is the only thing that ever
  // deletes them.
  defineOp('upload', async (m) => {
    if (!uploadTypesLib) throw fail('agent is out of date (upload-types module missing). Update the agent', 'AGENT_OUTDATED');
    const bucket = typeof m.bucket === 'string' ? m.bucket.trim() : '';
    if (!uploadTypesLib.validBucket(bucket)) throw fail('bad bucket', 'BAD_BUCKET');
    const name = uploadTypesLib.safeUploadName(m.name);
    if (!name) throw fail('That file name has nothing usable left in it.', 'BAD_NAME');
    if (!uploadTypesLib.kindFor(name)) throw fail(`Termdeck does not upload ${uploadTypesLib.extOf(name) || 'files with no extension'}`, 'UNSUPPORTED_TYPE');
    const data = typeof m.data === 'string' ? m.data : '';
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) throw fail('That file arrived empty.', 'WRITE_FAILED');
    if (buf.length > uploadTypesLib.UPLOAD_MAX_BYTES) throw fail('That file is over the upload limit.', 'TOO_BIG');

    const root = uploadsRoot();
    const dir = path.join(root, bucket);
    // Same belt-and-braces as fsMkdir: whatever the strings were, the directory
    // being written into must be a DIRECT child of the uploads root.
    if (path.dirname(path.resolve(dir)) !== path.resolve(root)) throw fail('bad bucket', 'BAD_BUCKET');
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch (e) {
      throw fail(e.code || e.message, 'WRITE_FAILED');
    }
    await sweepUploads(root);

    // Two sends of the same file name are two files, not an overwrite: the first
    // one may already be named in a prompt that is still running.
    const ext = uploadTypesLib.extOf(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    let dst = path.join(dir, name);
    for (let n = 2; n <= 50; n += 1) {
      try {
        await fsp.writeFile(dst, buf, { mode: 0o600, flag: 'wx' });
        // `dir` is the bucket, sent back because the master cannot compute it:
        // this path was built with THIS box's separator, and a Windows agent
        // answering a POSIX master makes path.dirname the wrong tool. Claude's
        // turn adds it with --add-dir (lib/attachments.js uploadDirs).
        return { path: dst, dir, name: path.basename(dst), bytes: buf.length, kind: uploadTypesLib.kindFor(name) };
      } catch (e) {
        if (e.code !== 'EEXIST') throw fail(e.code || e.message, 'WRITE_FAILED');
        dst = path.join(dir, `${stem}-${n}${ext}`);
      }
    }
    throw fail('Too many files by that name are already staged.', 'WRITE_FAILED');
  });

  // ---- family 3: the write path ----------------------------------------------
  // The agent's ONLY write inside a transcript root, and the reason it stays inside
  // one: every target is confined(), and 'trash' moves into a hidden dir INSIDE that
  // same root (never ~/.termdeck, never anywhere else), so a master compromise still
  // cannot write outside .claude/.codex. tests/agent-capability-mutate.mjs is the
  // first thing that has ever checked that, rather than reading it.
  // A folder that can be a project root: not a filesystem root and not home's
  // parent or above. Home itself stays allowed (people do run a CLI in ~), and the
  // file browser refuses credential stores under it (lib/project-files.js).
  const cwdIsProjectShaped = (dir) => {
    let real;
    try { real = fs.realpathSync(dir); } catch { return false; }
    if (path.parse(real).root === real) return false;
    let home;
    try { home = fs.realpathSync(os.homedir()); } catch { home = path.resolve(os.homedir()); }
    const ci = process.platform === 'win32';
    const a = ci ? real.toLowerCase() : real;
    const h = ci ? home.toLowerCase() : home;
    return !(h !== a && h.startsWith(a.endsWith(path.sep) ? a : a + path.sep));
  };

  defineOp('mutate', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    // Only a session's own files may be written, whatever the op. See inSessionTree.
    {
      // A missing file stays an ENOENT: deleteProject skips those, and confinement
      // above already settled that the path is inside a root.
      const real = await fsp.realpath(m.path);
      if (!inSessionTree(real)) throw fail('path not permitted');
      if (m.op !== 'trash' && !/\.jsonl$/i.test(real)) throw fail('path not permitted');
    }

    if (m.op === 'trash') {
      const rp = await fsp.realpath(m.path);
      const root = rootOf(rp);
      if (!root) throw fail('path not permitted');
      const trashDir = path.join(root, '.termdeck-trash');
      await fsp.mkdir(trashDir, { recursive: true });
      await moveFile(rp, path.join(trashDir, `${Date.now()}-${path.basename(rp)}`));
      return {};
    }

    if (m.op === 'title' || m.op === 'tag' || m.op === 'ai-title') {
      // A title/tag the TERMINAL also sees (SDK-SIGNALS §E). Narrow and typed on
      // purpose, exactly like `limits` and `models`: the master names the session
      // and the string, never the record, so this cannot be used to append
      // arbitrary JSON into a transcript. The record is built HERE by the same
      // module the hub uses, so the two paths cannot write different bytes.
      const rp = await fsp.realpath(m.path);
      // Re-checked on the RESOLVED path. The guard at the top ran on the request
      // string; between the two, only this one is about the file being written.
      if (!(await confined(rp))) throw fail('path not permitted');
      const sessionTitle = require('./session-title');
      // `ai-title` is the DERIVED title Termdeck writes for a chat the CLI never
      // titled (see lib/session-title.js). Guarded on its own: an agent that pulled
      // this capabilities.js before session-title.js must say so rather than throw,
      // exactly like the module guards up top.
      if (m.op === 'ai-title' && typeof sessionTitle.aiTitleRecord !== 'function') {
        throw fail('agent is out of date (ai-title unsupported). Update the agent', 'AGENT_OUTDATED');
      }
      const record = m.op === 'title'
        ? sessionTitle.titleRecord(m.sessionId, m.title)
        : m.op === 'ai-title'
        ? sessionTitle.aiTitleRecord(m.sessionId, m.title)
        : sessionTitle.tagRecord(m.sessionId, m.tag ?? null);
      await sessionTitle.appendRecord(rp, record);
      return {};
    }

    // Unreachable: handle() refuses any op the row does not declare, and
    // tests/agent-protocol.mjs asserts every declared op has a branch above.
    // Spelled out anyway, because the alternative in a returns-a-value handler is
    // an `ok: true` with no fields, which reads to the master as a write that
    // happened.
    throw fail(`mutate has no branch for '${m.op}'`);
  });

  // ---- family 4: a chat's own project folder ---------------------------------
  // Three frames drawn on ONE design, which is why they convert together and share
  // a fixture: the master names a CONFINED TRANSCRIPT and an engine, never a path,
  // never a filename and never a cwd. Where the project root IS gets read HERE, out
  // of that transcript's own head, by the same lib/index-head.js parse the session
  // index uses.
  //
  // That is what lets them reach outside the transcript roots at all. A compromised
  // master cannot aim them at a folder of its choosing; the worst it can do is read
  // a real project belonging to a real session on this box, which is the feature.
  //
  // Nothing may throw out of these: an uncaught rejection takes the agent down and
  // view-only-locks every live chat on the machine. That is what the try/catch used
  // to be for, and it is now the registry's job plus the onError below.

  // Where a chat's project folder is, read out of the transcript's own head. Shared
  // by all three, because three copies of "resolve the root" would be three answers
  // to the question that decides what may be read.
  const rootFromTranscript = async (m, engine) => {
    const rp = await fsp.realpath(m.path);
    let sizeBytes = 0;
    try { sizeBytes = (await fsp.stat(rp)).size; } catch {}
    const head = await indexHeadLib.readIndexHead({ path: rp, engine, zst: rp.endsWith('.zst'), sizeBytes }, headIo());
    return head && head.cwd ? head.cwd : null;
  };
  const engineOf = (m) => (m.engine === 'codex' || m.engine === 'grok' || m.engine === 'antigravity' ? m.engine : 'claude');

  // What this chat can type after a slash, and what each one does. Drawn on
  // the same terms with one difference: a chat with NO cwd is not an error. The
  // user's own commands are still a real answer, and a palette that refuses to open
  // because a folder was renamed is worse than one missing a few rows.
  //
  // The grok tier reads ~/.grok/{commands,skills}, which are outside this agent's
  // roots on purpose (see the note in lib/command-catalog.js).
  defineOp('commandCatalog', async (m) => {
    if (!commandCatalogLib || !indexHeadLib) throw fail('agent is out of date (command-catalog module missing). Update the agent', 'AGENT_OUTDATED');
    const engine = engineOf(m);
    let cwd = null;
    if (typeof m.path === 'string' && m.path) {
      if (!(await confined(m.path))) throw fail('path not permitted');
      try {
        const found = await rootFromTranscript(m, engine);
        if (found) cwd = await fsp.realpath(found);
      } catch { cwd = null; }
    } else if (typeof m.cwd === 'string' && m.cwd) {
      // The new-chat page: no transcript exists yet to resolve a project root from.
      // Like the 'git' capability's cwd ops, this is NOT confined to the transcript
      // roots. Projects live wherever the user codes, and the master only ever sends
      // back a path this SAME browser session chose through the folder picker.
      try { cwd = await fsp.realpath(m.cwd); } catch { cwd = null; }
      if (cwd && !cwdIsProjectShaped(cwd)) cwd = null;
    }
    return {
      data: await commandCatalogLib.readCatalog({
        engine,
        cwd,
        claudeDir: REAL_ROOTS[0],
        codexHome: REAL_ROOTS[1],
        grokDir: GROK_DIR,
        home: os.homedir(),
        ...(codexNativeRpc ? { codexRpc: codexNativeRpc } : {}),
        ...(engine === 'antigravity' ? { agyCommands: agyAnnouncedCommands() } : {}),
      }),
    };
  }, { onError: (e) => ({ error: denied(e) ? 'Permission denied' : (e.message || e.code), code: denied(e) ? 'DENIED' : (e.code || 'CATALOG_FAILED') }) });

  // The commands agy last announced, kept by engine-runs.js in models.json beside
  // the chats. Null before any Antigravity chat has opened on this machine.
  function agyAnnouncedCommands() {
    if (!AGY_DIR) return null;
    try {
      const cat = JSON.parse(fs.readFileSync(path.join(AGY_DIR, 'models.json'), 'utf8'));
      return cat && Array.isArray(cat.commands) ? cat.commands : null;
    } catch {
      return null;
    }
  }

  // Read-only browsing of a chat's PROJECT folder. The master names a TRANSCRIPT and
  // a RELATIVE path, and nothing else.
  //
  // `includeHidden` IS a master-named flag, and that is an accepted widening
  // documented like fsList's: it comes from a per-project toggle the OWNER set in
  // Settings, the master is the only side that holds that preference, and it can
  // only ever widen within a root already resolved from the customer's own
  // transcript. It cannot name a different root.
  //
  // The root both projectFiles and projectFind work under, resolved off the
  // transcript the master named. One copy, because this decides what may be read.
  const projectRootOf = async (m) => {
    if (!(await confined(m.path))) {
      // The first chat in a new folder: the engine has not made the transcript's
      // folder yet, so confined() cannot resolve its parent. Inside a root and
      // simply absent is "not written yet", which the master answers with a 404
      // the dock retries, not a refusal it turns into a 502 (bugs.md N7).
      const lexical = path.resolve(m.path);
      if (rootOf(lexical) && !(await fsp.lstat(lexical).catch(() => null))) {
        throw fail('This chat has not written its transcript yet', 'ENOENT');
      }
      throw fail('path not permitted');
    }
    const engine = engineOf(m);
    const cwd = await rootFromTranscript(m, engine);
    if (!cwd) throw fail('This chat has no project folder on disk yet', 'NO_CWD');
    let root;
    try { root = await fsp.realpath(cwd); } catch { throw fail(`Project folder is missing: ${cwd}`, 'NO_CWD'); }
    // A transcript can name any cwd (a forged or rewritten one included), so the root
    // it names must still look like a project, never `/` or a parent of home.
    if (!cwdIsProjectShaped(root)) throw fail('path not permitted', 'OUT_OF_ROOT');
    return root;
  };
  // Match the files the login and settings code actually reads, even when the
  // engine home itself is a project. Grok's entire store is already protected
  // at its default location, so apply that rule to its configured home as well.
  const projectCredentialPaths = [
    ...['.credentials.json', '.claude.json', 'settings.json', 'settings.local.json'].map((name) => path.join(CLAUDE_DIR, name)),
    ...['auth.json', 'config.toml'].map((name) => path.join(dirs.codexHome, name)),
    GROK_DIR, path.join(GROK_DIR, 'auth.json'),
    ...(AGY_DIR ? ['accounts', 'usage-homes'].map((name) => path.join(AGY_DIR, name)) : []),
    // agent.js can load its env next to the install even without TERMDECK_HOME.
    path.join(__dirname, '..', 'agent.env'),
    path.join(__dirname, '..', 'agent.env.cmd'),
  ];
  const projectFilesError = { onError: (e) => ({ error: denied(e) ? 'Permission denied' : (e.code || e.message), code: denied(e) ? 'DENIED' : 'FILES_FAILED' }) };

  // The one file or folder a request means, or a refusal. Every gate there is, in one
  // copy, because a listing, a read and a download must never disagree about it.
  // `readsFile` is whether the caller wants a file's bytes (the image exemption).
  const projectTargetOf = async (m, readsFile) => {
    // The string test first, before a single fs call. See validateRelPath.
    const v = projectFilesLib.validateRelPath(m.relPath);
    if (v.error) throw fail(v.error, v.code);
    const root = await projectRootOf(m);

    // Policy runs on every segment, so `.git/config` is refused by its first rather
    // than by a rule about its last. Skipped entirely when the owner has opted in,
    // and skipped for a read that NAMES AN IMAGE.
    //
    // That last exemption is narrow and it is policy, not confinement: resolveTarget
    // below is the confinement and it runs either way. The policy exists so a file
    // tree opened on a phone cannot casually surface a private key; a picture is not
    // one, and it cannot be made into one, because readFileCapped decides the media
    // type from a CLOSED extension list that shares no member with the secret-shaped
    // names, so an exempted read can only ever come back as an <img>. Without it
    // every screenshot an agent takes into a dot-directory is a file the person who
    // asked for it is refused, and the message that links it renders broken.
    //
    // The name is only half of it: a symlink called `shot.png` is whatever it points
    // at. So an exempted path is re-checked against the RESOLVED file below, and a
    // hidden path that names no image is still refused before anything touches disk.
    const refuseHidden = (seg) => fail(`Hidden and sensitive files are turned off for this project (${seg})`, 'HIDDEN_BLOCKED');
    const asked = m.includeHidden ? null : projectFilesLib.hiddenSegment(v.segments);
    if (asked && !(readsFile && projectFilesLib.imageTypeFor(m.relPath))) throw refuseHidden(asked);

    const r = await projectFilesLib.resolveTarget(root, v.segments, {
      credentials: { paths: projectCredentialPaths, agentHome: path.dirname(uploadsRoot()) },
    });
    if (r.error) throw fail(r.error, r.code);

    // ...and again on the file the path RESOLVED to, which is the half that holds. A
    // name is not evidence: `shot.png` may be a symlink to `.env`, and `notes.md`
    // may be one to `.aws/credentials`; neither has a hidden segment to refuse, so a
    // policy that only ever reads the REQUEST is one any project can walk straight
    // past. Containment is already settled above (resolveTarget realpaths and
    // re-compares); this is the policy catching up to it, on the same terms
    // readFileCapped uses to decide what the file IS.
    if (!m.includeHidden) {
      const real = path.relative(root, r.target).split(path.sep).filter(Boolean);
      const hidden = projectFilesLib.hiddenSegment(real);
      if (hidden && !(readsFile && projectFilesLib.imageTypeFor(r.target))) throw refuseHidden(hidden);
    }
    return { root, target: r.target };
  };

  defineOp('projectFiles', async (m) => {
    if (!projectFilesLib || !indexHeadLib) throw fail('agent is out of date (project-files module missing). Update the agent', 'AGENT_OUTDATED');
    const { root, target } = await projectTargetOf(m, m.op === 'read');
    // Verify the opened file against this resolved target before reading preview bytes.
    if (m.op === 'read') {
      const data = await projectFilesLib.readFileCapped(target);
      if (data.error) throw fail(data.error, data.code);
      return { name: path.basename(target), ...data };
    }
    // `list`, the row's defaultOp.
    return { root, sep: path.sep, ...(await projectFilesLib.listDir(root, target, { includeHidden: !!m.includeHidden })) };
  }, projectFilesError);

  // A whole file of any type, for a download. `open` runs the same gates as a read and
  // keeps the handle; `read` names that handle and an offset, never a path; `close` is
  // the person cancelling, or the end. The master asks for one piece at a time, so
  // nothing is queued here and a cancelled download simply stops being asked for.
  // The handles are this connection's: park() closes them.
  defineOp('projectDownload', async (m) => {
    if (!projectFilesLib || !projectFilesLib.openForSend || !indexHeadLib) throw fail('agent is out of date (project-files module missing). Update the agent', 'AGENT_OUTDATED');
    if (m.op === 'open') {
      if (downloads.size + downloadsOpening >= MAX_DOWNLOADS) throw fail('Too many downloads from this machine at once', 'BUSY');
      const epoch = downloadEpoch;
      downloadsOpening += 1;
      try {
        const { target } = await projectTargetOf(m, true);
        const opened = await projectFilesLib.openForSend(target);
        if (opened.error) throw fail(opened.error, opened.code);
        if (epoch !== downloadEpoch) {
          await opened.fh.close().catch(() => {});
          throw fail('The connection closed', 'NO_DOWNLOAD');
        }
        const handle = `d${++downloadSeq}`;
        const d = { ...opened, timer: null };
        downloads.set(handle, d);
        touchDownload(handle, d);
        return { handle, size: opened.size };
      } finally {
        downloadsOpening -= 1;
      }
    }
    const d = typeof m.handle === 'string' ? downloads.get(m.handle) : null;
    if (m.op === 'close') { if (d) endDownload(m.handle); return {}; }
    if (m.op === 'read') {
      if (!d) throw fail('This download has ended', 'NO_DOWNLOAD');
      if (!Number.isSafeInteger(m.offset) || m.offset < 0 || m.offset > d.size) throw fail('bad offset', 'BAD_OFFSET');
      touchDownload(m.handle, d);
      try {
        return { data: await projectFilesLib.readPiece(d, m.offset) };
      } catch (e) {
        endDownload(m.handle);
        throw e;
      }
    }
    throw noBranch('projectDownload', m.op);
  }, { onError: (e) => (e && e.code === 'FILE_CHANGED' ? { error: e.message, code: e.code } : projectFilesError.onError(e)) });

  // Enough for a few chips clicked in a row. Each is one open file and one buffer.
  const MAX_DOWNLOADS = 4;
  // A master that went away without saying close. A browser that is merely slow keeps
  // asking; one paused for longer than this has to start again.
  const DOWNLOAD_IDLE_MS = opts.downloadIdleMs || 120_000;
  const downloads = new Map(); // handle -> { fh, size, stamp, timer }
  let downloadSeq = 0;
  let downloadsOpening = 0;
  let downloadEpoch = 0; // moves when the connection ends, so an open in flight is not kept
  const endDownload = (handle) => {
    const d = downloads.get(handle);
    if (!d) return;
    downloads.delete(handle);
    clearTimeout(d.timer);
    d.fh.close().catch(() => {}); // waits for a read in flight by itself
  };
  const touchDownload = (handle, d) => {
    clearTimeout(d.timer);
    d.timer = setTimeout(() => endDownload(handle), DOWNLOAD_IDLE_MS);
    if (d.timer.unref) d.timer.unref();
  };
  const endDownloads = () => {
    downloadEpoch += 1;
    for (const handle of [...downloads.keys()]) endDownload(handle);
  };

  // `@` search over the same root, on the same hidden-files terms as a listing.
  // The query only filters names the walk already holds; it never reaches a path.
  const findFiles = projectFilesLib && projectFilesLib.createFinder ? projectFilesLib.createFinder() : null;
  defineOp('projectFind', async (m) => {
    if (!findFiles || !indexHeadLib) throw fail('agent is out of date (project-files module missing). Update the agent', 'AGENT_OUTDATED');
    const v = projectFilesLib.validateFindQuery(m.query);
    if (v.error) throw fail(v.error, v.code);
    return findFiles(await projectRootOf(m), v.query, { includeHidden: !!m.includeHidden });
  }, projectFilesError);

  // A project's prompts, for Ctrl+R. Unlike the two above this never leaves the
  // transcript roots: every source is re-confined here and must be a session file,
  // so the master naming the chats widens nothing it could not already read. The
  // CLI's history.jsonl is global, so its rows are filtered to the folder the newest
  // chat's own head names, on this side.
  const readPrompts = promptHistoryLib && transcriptLib ? promptHistoryLib.createPromptReader(transcriptLib) : null;
  const foldPath = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  defineOp('promptHistory', async (m) => {
    if (!readPrompts || !indexHeadLib) throw fail('agent is out of date (prompt-history module missing). Update the agent', 'AGENT_OUTDATED');
    const sources = [];
    for (const s of Array.isArray(m.sources) ? m.sources.slice(0, promptHistoryLib.MAX_SOURCES) : []) {
      if (!s || typeof s.path !== 'string' || s.path.endsWith('.zst') || !(await confined(s.path))) continue;
      const real = await fsp.realpath(s.path).catch(() => null);
      if (real && inSessionTree(real)) sources.push({ path: real, engine: engineOf(s) });
    }
    const folders = new Set();
    for (const s of sources) {
      const cwd = await rootFromTranscript(s, s.engine).catch(() => null);
      if (!cwd) continue;
      folders.add(foldPath(cwd));
      const real = await fsp.realpath(cwd).catch(() => null);
      if (real) folders.add(foldPath(real));
      break;
    }
    const history = path.join(REAL_ROOTS[0], 'history.jsonl');
    return readPrompts({
      sources,
      historyFile: folders.size && (await confined(history)) ? history : null,
      isProject: (p) => typeof p === 'string' && !!p && folders.has(foldPath(p)),
    });
  }, { onError: (e) => ({ error: denied(e) ? 'Permission denied' : (e.code || e.message), code: denied(e) ? 'DENIED' : (e.code || 'HISTORY_FAILED') }) });

  // ---- family 5: the small ones a fixture can already reach -------------------
  // Five frames that needed nothing injected beyond what families 1-3 already
  // bought. Two are pure (pidAliveMany, killPid ask the OS about a pid and nothing
  // else), one writes inside a root the confinement already parameterises
  // (sessionSettings), and two read a module-level env root of their own that a
  // test can set before requiring this file (restore's ~/.claude/file-history via
  // lib/checkpoints.js, agentLog's ~/.termdeck/agent.log via agent/log.js).
  // tests/agent-capability-small.mjs covers all five.

  defineOp('sessionSettings', async (m) => {
    if (!sessionSettingsLib) throw fail('agent is out of date (session-settings module missing). Update the agent', 'AGENT_OUTDATED');
    const root = REAL_ROOTS[0]; // CLAUDE_DIR — the thinking dial is a Claude setting
    if (m.op === 'set') {
      return { thinking: await sessionSettingsLib.writeThinking(root, m.sessionId, m.thinking ?? null) };
    }
    if (m.op === 'setRunOptions') {
      // Validation is the shared module's, run HERE as well as on the master:
      // these values become argv for a process on this box, and a master is not
      // the thing that gets to decide that.
      if (!sessionSettingsLib.writeRunOptions) throw fail('agent is out of date (run options unsupported). Update the agent', 'AGENT_OUTDATED');
      return { runOptions: await sessionSettingsLib.writeRunOptions(root, m.sessionId, m.runOptions ?? null) };
    }
    if (m.op === 'setPlanMode') {
      // The mode a plan was approved into (features/02 3.6b): a tool_use id and
      // one of four mode names, both checked by the shared module. A malformed
      // pair is refused rather than stored.
      if (!sessionSettingsLib.writePlanMode) throw fail('agent is out of date (plan modes unsupported). Update the agent', 'AGENT_OUTDATED');
      return { planMode: await sessionSettingsLib.writePlanMode(root, m.sessionId, m.toolUseId, m.mode) };
    }
    // `get`, the row's defaultOp, so this is also what an op-less frame means.
    return { settings: await sessionSettingsLib.readSettings(root) };
  });

  // /rewind on the cloud path. This is the one capability that writes OUTSIDE the
  // transcript roots — it has to, the files it rolls back are the customer's own
  // checkout — so the trust boundary is drawn differently and has to hold on its
  // own terms: the master names a TRANSCRIPT (confined, like every other path it
  // may name) and a list of checkpoint ids, and nothing else. Which files exist,
  // where they live and what bytes go into them are all read HERE, from this box's
  // own transcript records and its own ~/.claude/file-history blobs. There is no
  // path and no content in the request, so a compromised master cannot use this to
  // write a file of its choosing anywhere — the worst it can do is roll a real
  // checkpoint of a real session back, which is the feature.
  defineOp('restore', async (m) => {
    if (!checkpointsLib) throw fail('agent is out of date (checkpoints module missing). Update the agent', 'AGENT_OUTDATED');
    if (!(await confined(m.path))) throw fail('path not permitted');
    const rp = await fsp.realpath(m.path);
    if (typeof m.sessionId !== 'string' || !RECORD_UUID_RE.test(m.sessionId)) throw fail('bad sessionId');
    // An Antigravity journal: its restore points are git trees the agent took
    // before each turn (lib/agy-checkpoints.js), named by the journal itself. The
    // repo and the tree come out of the journal, never the request.
    if (AGY_DIR && rp.startsWith(path.join(AGY_DIR, 'sessions') + path.sep) && path.basename(rp) === 'updates.jsonl') {
      if (!agyCheckpointsLib) throw fail('agent is out of date (agy-checkpoints module missing). Update the agent', 'AGENT_OUTDATED');
      const id = (Array.isArray(m.messageIds) ? m.messageIds : []).find((x) => typeof x === 'string' && RECORD_UUID_RE.test(x));
      if (!id) throw fail('messageIds required');
      const data = await agyCheckpointsLib.restore(await fsp.readFile(rp, 'utf8'), id, { dryRun: !!m.dryRun });
      if (data && data.error) throw fail(data.error, null, { status: 404 });
      return { data };
    }
    // The ids index the backup blobs under file-history/<sessionId>/, so a junk one
    // can only fail to resolve, but they are validated anyway, on both sides.
    const ids = (Array.isArray(m.messageIds) ? m.messageIds : []).filter((x) => typeof x === 'string' && RECORD_UUID_RE.test(x));
    if (!ids.length) throw fail('messageIds required');
    if (ids.length > 500) throw fail('too many checkpoints');
    // cwd is deliberately NOT taken from the request: resolveCheckpoint reads it
    // out of the transcript itself, and a delta's realParentDir wins over even
    // that. The master never gets to say where a file lands.
    const data = checkpointsLib.restoreCheckpoint(rp, m.sessionId, null, ids, { dryRun: !!m.dryRun });
    // A checkpoint the transcript does not describe is a 404 rather than a
    // failure, and the status rides as an extra field the way it always has.
    if (data && data.error) throw fail(data.error, null, { status: 404 });
    return { data };
  });

  // Claude's recap for a chat left alone in the browser (lib/recap-due.js says
  // why and when). The master names a CONFINED transcript and its session, never
  // a cwd, a model or an argv: the cwd and model are read out of the transcript,
  // and the argv is fixed here. The CLI's own `/recap` runs on a fork of the
  // session that writes nothing (--fork-session --no-session-persistence), and
  // its answer is appended as the `away_summary` record the terminal itself
  // writes. Every rule is checked again here, on the file as it is now, because
  // the master's view can be seconds old and only the box knows if a turn began.
  // Skips are answers ({ skipped: reason }), not failures: nothing went wrong.
  const RECAP_TAIL_BYTES = 4 * 1024 * 1024;
  const RECAP_TIMEOUT_MS = 90_000;
  const readRecapTail = async (rp) => {
    const fh = await fsp.open(rp, 'r');
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, RECAP_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      let text = buf.toString('utf8');
      if (len < size) text = text.slice(text.indexOf('\n') + 1);
      const records = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { records.push(JSON.parse(line)); } catch {}
      }
      return { size, records, partial: len < size };
    } finally { await fh.close(); }
  };
  const runRecapCli = (spawnOpts) => new Promise((resolve) => {
    const { spawn } = require('child_process');
    const exe = engineExes.claude;
    const args = ['-p', '/recap', '--resume', spawnOpts.sessionId, '--fork-session', '--no-session-persistence', '--output-format', 'json'];
    if (spawnOpts.model) args.push('--model', spawnOpts.model);
    let child;
    try {
      const viaCmd = /\.(cmd|bat)$/i.test(exe) ? cmdShimSpawn(exe, args) : null;
      child = viaCmd
        ? spawn(viaCmd.file, viaCmd.args, { cwd: spawnOpts.cwd, env: spawnOpts.env, windowsVerbatimArguments: viaCmd.verbatim, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn(exe, args, { cwd: spawnOpts.cwd, env: spawnOpts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { resolve({ error: e.message }); return; }
    let out = '';
    child.stdout.on('data', (d) => { if (out.length < 1024 * 1024) out += d; });
    child.stderr.on('data', () => {});
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, RECAP_TIMEOUT_MS);
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: e.message }); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out.trim().split('\n').pop());
        resolve(r && !r.is_error && typeof r.result === 'string' ? { text: r.result } : { error: 'no recap in the answer' });
      } catch { resolve({ error: 'unreadable answer' }); }
    });
  });
  defineOp('recap', async (m) => {
    let recapLib; try { recapLib = require('./recap-due'); } catch { recapLib = null; }
    if (!recapLib) throw fail('agent is out of date (recap module missing). Update the agent', 'AGENT_OUTDATED');
    if (!engineExes.claude) throw fail('engine not permitted: claude', 'BAD_ENGINE');
    if (typeof m.sessionId !== 'string' || !RECORD_UUID_RE.test(m.sessionId)) throw fail('bad sessionId');
    if (!(await confined(m.path))) throw fail('path not permitted');
    const rp = await fsp.realpath(m.path);
    if (!inSessionTree(rp) || !/\.jsonl$/i.test(rp) || path.basename(rp, '.jsonl') !== m.sessionId) throw fail('path not permitted');

    const env = engineEnv('claude');
    let settings = null;
    try { settings = JSON.parse(await fsp.readFile(path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json'), 'utf8')); } catch {}
    if (!recapLib.recapsEnabled(settings, env)) return { skipped: 'off' };
    const busy = () => runs.list().some((r) => r.sessionId === m.sessionId && !r.exited && (r.current || r.held));
    if (busy()) return { skipped: 'busy' };

    const before = await readRecapTail(rp);
    const due = recapLib.recapDue(before.records, { partial: before.partial });
    if (!due.due) return { skipped: due.reason };
    const last = recapLib.lastMessage(before.records);
    if (!last || !last.cwd) return { skipped: 'no-cwd' };
    let cwdOk = false;
    try { cwdOk = (await fsp.stat(last.cwd)).isDirectory(); } catch {}
    if (!cwdOk) return { skipped: 'cwd-gone' };

    const got = await (opts.runRecap || runRecapCli)({ sessionId: m.sessionId, cwd: last.cwd, env, model: recapLib.lastModel(before.records) });
    if (got.error) throw fail(`recap failed: ${got.error}`, 'RECAP_FAILED');
    const text = recapLib.cleanRecap(got.text);
    if (!text) return { skipped: 'no-recap' };

    // The CLI drops a recap that lands after a new turn began; so does this.
    if (busy()) return { skipped: 'busy' };
    let size = -1;
    try { size = (await fsp.stat(rp)).size; } catch {}
    if (size !== before.size) return { skipped: 'changed' };
    const record = recapLib.awaySummaryRecord({ text, last, sessionId: m.sessionId, uuid: require('crypto').randomUUID() });
    // A file whose last line has no newline yet would swallow ours into it.
    let lead = '';
    if (size > 0) {
      const fh = await fsp.open(rp, 'r');
      try {
        const b = Buffer.alloc(1);
        await fh.read(b, 0, 1, size - 1);
        if (b[0] !== 0x0a) lead = '\n';
      } finally { await fh.close(); }
    }
    await fsp.appendFile(rp, `${lead}${JSON.stringify(record)}\n`, 'utf8');
    return { written: true, text, uuid: record.uuid };
  });

  // What fills an idle chat's context window. The CLI answers get_context_usage
  // from the transcript without a model call, so a CLI is started on a fork that
  // writes nothing, asked, and stopped. No message is ever sent to it. As with
  // `recap`, the master names a confined transcript and its session; cwd, model
  // and argv are read or fixed here. Hooks are off: opening a panel is not a
  // session start. MCP servers are given a moment to connect, because what they
  // cost is half of what the panel is for.
  const CONTEXT_TIMEOUT_MS = 18_000;
  const CONTEXT_MCP_WAIT_MS = 6_000;
  const CONTEXT_MAX = 2; // CLIs at once, on the customer's box
  let contextRunning = 0;
  const runContextCli = ({ sessionId, cwd, env, model, autoCompact }) => new Promise((resolve) => {
    const { spawn } = require('child_process');
    const exe = engineExes.claude;
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--resume', sessionId, '--fork-session', '--no-session-persistence',
      '--settings', JSON.stringify({ disableAllHooks: true }),
    ];
    if (model) args.push('--model', model);
    if (autoCompact != null) args.push('--autocompact', String(autoCompact));
    let child;
    try {
      const viaCmd = /\.(cmd|bat)$/i.test(exe) ? cmdShimSpawn(exe, args) : null;
      child = viaCmd
        ? spawn(viaCmd.file, viaCmd.args, { cwd, env, windowsVerbatimArguments: viaCmd.verbatim })
        : spawn(exe, args, { cwd, env, detached: process.platform !== 'win32' });
    } catch (e) { resolve({ error: e.message }); return; }
    let settled = false;
    let buf = '';
    let seq = 0;
    const waiting = new Map(); // request id -> (response | null)
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      for (const cb of waiting.values()) cb(null);
      resolve(out);
      // Its stdin closing is how the CLI ends by itself, MCP servers included.
      try { child.stdin.end(); } catch {}
      const t = setTimeout(() => { if (child.exitCode == null && child.signalCode == null) killTree(child, 'SIGKILL'); }, 3000);
      if (t.unref) t.unref();
      child.once('exit', () => clearTimeout(t));
    };
    const deadline = setTimeout(() => finish({ error: 'the CLI did not answer in time' }), CONTEXT_TIMEOUT_MS);
    const ask = (request) => new Promise((done) => {
      if (settled) { done(null); return; }
      const id = `ctx${seq += 1}`;
      waiting.set(id, done);
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`);
    });
    child.stdin.on('error', () => {});
    child.stderr.on('data', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        const r = m && m.type === 'control_response' && m.response;
        const cb = r && waiting.get(r.request_id);
        if (!cb) continue;
        waiting.delete(r.request_id);
        cb(r.subtype === 'success' ? r.response || {} : null);
      }
    });
    child.on('error', (e) => finish({ error: e.message }));
    child.on('exit', (code) => finish({ error: `claude exited with code ${code}` }));
    void (async () => {
      await ask({ subtype: 'initialize' });
      const until = Date.now() + CONTEXT_MCP_WAIT_MS;
      while (!settled && Date.now() < until) {
        const s = await ask({ subtype: 'mcp_status' });
        if (!s || !Array.isArray(s.mcpServers) || !s.mcpServers.some((x) => x && x.status === 'pending')) break;
        await new Promise((r) => { setTimeout(r, 300); });
      }
      const data = await ask({ subtype: 'get_context_usage' });
      finish(data && data.totalTokens != null ? { data } : { error: 'this Claude Code does not report its context' });
    })();
  });
  // The model's full spelling: an assistant record drops the `[1m]` that decides the
  // window, the CLI's own `model` attachment keeps it.
  const contextModel = (records, last) => {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const a = records[i] && records[i].type === 'attachment' && !records[i].isSidechain && records[i].attachment;
      const id = a && a.type === 'model' && a.identity && a.identity.modelId;
      if (typeof id === 'string' && id) return !last || id.replace(/\[1m\]$/i, '') === last ? id : last;
    }
    return last;
  };
  defineOp('contextUsage', async (m) => {
    const recapLib = require('./recap-due');
    if (!engineExes.claude) throw fail('engine not permitted: claude', 'BAD_ENGINE');
    if (typeof m.sessionId !== 'string' || !RECORD_UUID_RE.test(m.sessionId)) throw fail('bad sessionId');
    if (!(await confined(m.path))) throw fail('path not permitted');
    const rp = await fsp.realpath(m.path);
    if (!inSessionTree(rp) || !/\.jsonl$/i.test(rp) || path.basename(rp, '.jsonl') !== m.sessionId) throw fail('path not permitted');
    if (contextRunning >= CONTEXT_MAX) throw fail('already reading other chats', 'CONTEXT_FAILED');
    contextRunning += 1;
    try {
      const { records } = await readRecapTail(rp);
      const last = recapLib.lastMessage(records);
      let cwdOk = false;
      try { cwdOk = !!last && (await fsp.stat(last.cwd)).isDirectory(); } catch {}
      if (!cwdOk) throw fail('the chat\'s folder is gone', 'CONTEXT_FAILED');
      let model = contextModel(records, recapLib.lastModel(records));
      if (model && (model.startsWith('-') || !/^[\w.:\[\]/@-]{1,120}$/.test(model))) model = null;
      let autoCompact = null;
      try {
        const entry = (await sessionSettingsLib.readSettings(REAL_ROOTS[0]))[m.sessionId];
        const flags = sessionSettingsLib.runOptionFlags(entry && entry.runOptions);
        const at = flags.indexOf('--autocompact');
        if (at >= 0) autoCompact = flags[at + 1];
      } catch {}
      const got = await (opts.runContext || runContextCli)({ sessionId: m.sessionId, cwd: last.cwd, env: engineEnv('claude'), model, autoCompact });
      if (got.error) throw fail(`context read failed: ${got.error}`, 'CONTEXT_FAILED');
      const { gridRows, ...data } = got.data; // the CLI's own drawing of it, and the biggest field
      return { data };
    } finally { contextRunning -= 1; }
  });

  // The agent's own log, tailed back to its owner's dashboard. Deliberately NOT
  // part of the readFile capability: that one is confined to the transcript roots
  // and must stay that way — this is one fixed file, no path parameter, and
  // nothing the agent serves is written into it (agent/log.js).
  defineOp('agentLog', async (m) => {
    // The catch is here rather than left to the registry because this one reported
    // `e.message` where the registry reports `e.code || e.message`. The only
    // reachable throw is the require failing, and "Cannot find module './log'"
    // tells its reader more than "MODULE_NOT_FOUND" does. tail() itself cannot
    // throw: agent/log.js's readTail swallows to ''.
    try {
      const logLib = require('./log');
      return { text: logLib.tail(Number(m.bytes) || 64 * 1024), file: logLib.LOG_FILE };
    } catch (e) { throw fail(e.message); }
  });

  // Liveness only (signal 0, never delivered) — feeds the master's view-only
  // computation for the Claude live registry. EPERM = alive but not ours.
  // A zombie answers signal 0 as alive, though it has exited and holds nothing;
  // on Linux its /proc state says so (B43). Elsewhere there is no cheap read and
  // the master's registry check covers it.
  const zombie = (pid) => {
    if (process.platform !== 'linux') return false;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
    } catch { return false; }
  };
  defineOp('pidAliveMany', async (m) => {
    const alive = (Array.isArray(m.pids) ? m.pids : []).filter((pid) => {
      if (typeof pid !== 'number') return false;
      try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
      return !zombie(pid);
    });
    // Which of them are CLIs this agent spawned and still holds. The master can only
    // remember pids it was told about, and a restart, a re-attach gap or a turn too
    // short for any poll leaves it holding nothing, so our own idle CLI read as
    // "another program is writing" with no way back. The agent never forgets its
    // own children while they live, so it vouches for them on every poll.
    const mine = new Set(runs.list().filter((r) => !r.exited && Number.isFinite(r.pid)).map((r) => r.pid));
    return { alive, ours: alive.filter((pid) => mine.has(pid)) };
  });

  // A rollout lifecycle says whether a turn is generating. This answers the
  // separate ownership question: which threads a live local Codex client still
  // controls after its turn goes idle. The helper reads process-held handles
  // locally and returns ids plus pids only; no transcript bytes or arbitrary
  // process details leave the machine.
  defineOp('codexAttached', async () => {
    if (!codexAttachment) throw fail('agent is out of date (codex-attachment module missing). Update the agent', 'AGENT_OUTDATED');
    // Stamp before scanning. A task_started written after this point must beat
    // a negative snapshot even if the scan reply reaches the master later.
    const at = Date.now();
    const snapshot = await codexAttachment.scanCodexAttachments({ codexHome: dirs.codexHome });
    return { ...snapshot, at };
  });

  // Signal a pid. Used by "take over" to end an idle terminal `claude` holding the
  // same session, by background-shell stop, and by the leaked-runner reaper. The
  // master checks the pid first, but the agent does not take its word for it.
  // A pid the master may have signalled is one this agent can vouch for itself:
  // a process under its own tree (a CLI it spawned, that CLI's shells), or a
  // Claude CLI that registered itself in <claudeDir>/sessions/<pid>.json (the
  // terminal client "take over" ends) and anything under that one. A master
  // naming any other pid on the box is refused, so a compromised master cannot
  // turn this into "signal whatever runs as this user".
  const registeredClaudePids = async () => {
    const out = new Set();
    const dir = path.join(CLAUDE_DIR, 'sessions');
    let names = [];
    try { names = await fsp.readdir(dir); } catch { return out; }
    await Promise.all(names.filter((n) => /^\d+\.json$/.test(n)).map(async (n) => {
      try {
        const rec = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8'));
        const fresh = Date.now() - (rec.updatedAt || rec.startedAt || 0) <= LIVE_REGISTRY_STALE_MS;
        if (rec && rec.pid === Number(n.slice(0, -5)) && rec.sessionId && fresh) out.add(rec.pid);
      } catch {}
    }));
    return out;
  };
  const mayKill = async (pid, rows) => {
    if (pid <= 1 || pid === process.pid) return false;
    const registered = await registeredClaudePids();
    if (registered.has(pid)) return true;
    if (!rows) return false; // no process table: only the registry can vouch
    for (const owner of [process.pid, ...registered]) {
      if (procTree.descendants(rows, owner).some((r) => r.pid === pid)) return true;
    }
    return false;
  };

  defineOp('killPid', async (m) => {
    if (typeof m.pid !== 'number' || !Number.isInteger(m.pid)) throw fail('bad pid');
    const signal = m.signal || 'SIGTERM';
    let rows = null;
    if (procTree && typeof procTree.snapshot === 'function') {
      try { rows = await procTree.snapshot(); } catch { rows = null; }
    }
    // An already-gone pid needs no vouching: there is nothing left to signal.
    try { process.kill(m.pid, 0); } catch (e) { if (e.code === 'ESRCH') return {}; }
    if (!(await mayKill(m.pid, rows))) throw fail('not a process this agent started or a registered engine session', 'PID_NOT_OURS');
    // `tree`: everything under the pid as well. A background shell's loop runs its
    // commands as children, and a shell stopped alone leaves the one it was
    // running behind (bugs.md B14). Listed BEFORE the kill, while they are still
    // its descendants rather than orphans reparented to init.
    let kids = [];
    if (m.tree && rows) {
      try { kids = procTree.descendants(rows, m.pid); } catch { kids = []; }
    }
    // ESRCH is success: the pid we were asked to end is already gone, which is the
    // state the caller wanted. Anything else is a real failure and says so.
    try { process.kill(m.pid, signal); }
    catch (e) { if (e.code !== 'ESRCH') throw fail(e.message); }
    for (const k of kids) { try { process.kill(k.pid, signal); } catch {} }
    return {};
  });

  // ---- family 6: what the master asks ABOUT this machine ----------------------
  // Four frames that answer questions about the box rather than about a file the
  // master named, and they convert together because that is the shape they share:
  // two take no argument at all (the root is this agent's own, and there is
  // nothing here for a master to name), and two take paths that are confined the
  // same way `readFile` is. All four were reachable the moment `{ roots }` was
  // injectable; none needed the env that family 5 had to set.
  // tests/agent-capability-machine.mjs covers them.

  // The session index's own walk. Same tree `listTree` returns, minus the files
  // the master was always going to throw away, and in a compact shape.
  //
  // WHY: the master rebuilds its index whenever a transcript changes (which, on a
  // box you are actually working on, is constantly) and each rebuild re-fetched
  // the WHOLE tree. Measured on a real box: 2,675 entries / 790 KB per rebuild, of
  // which ~755 were sessions and the rest were subagent transcripts and sidecars
  // the master discards on arrival. That 790 KB is an uplink round trip on a home
  // connection, and it showed up as a flat ~2.3s added to /api/sessions every time
  // the index was dirty.
  //
  // The filter is deliberately COARSE and structural. The master still owns the
  // exact shape rules (UUID_JSONL / ROLLOUT_RE / the grok id regex) and re-checks
  // every row this returns; all this does is refuse to put a file on the wire that
  // could not possibly be a session. Keeping it structural rather than a second
  // copy of those regexes is what stops the two from drifting.
  defineOp('indexScan', async (m) => {
    if (!(await confined(m.path))) throw fail('path not permitted');
    const kind = m.kind === 'codex' || m.kind === 'grok' || m.kind === 'antigravity' ? m.kind : 'claude';
    const root = path.resolve(m.path);
    const ents = await fsp.readdir(m.path, { recursive: true, withFileTypes: true });
    const files = [];
    let truncated = false;
    for (const e of ents) {
      if (!e.isFile()) continue;
      const dir = e.parentPath || m.path;
      if (!indexCandidate(kind, root, dir, e.name)) continue;
      const full = path.join(dir, e.name);
      let st; try { st = await fsp.stat(full); } catch { continue; }
      // Relative paths: every entry shares the root prefix, and on a deep
      // transcript root that prefix is most of the string.
      files.push([path.relative(root, full), st.size, st.mtimeMs]);
      if (files.length >= 4000) { truncated = true; break; }
    }
    return { root, sep: path.sep, files, truncated };
  });

  // The whole session index in one round trip (features/04 phase 8): the walk,
  // the heads the master will show, and Codex's rename index, answered from the
  // copy this agent keeps, as a delta against the generation the master holds
  // (`since`, `epoch`) or `unchanged` when it holds the current one. Every root
  // is confined inside the module, per root, exactly like indexScan.
  defineOp('indexSync', async (m) => {
    if (!sessionIndex) throw fail('agent is out of date (session-index module missing). Update the agent', 'AGENT_OUTDATED');
    // A switched-off engine's root is never walked, whoever names it.
    const roots = Array.isArray(m.roots) && offEngines.size ? m.roots.filter((r) => !(r && offEngines.has(r.kind))) : m.roots;
    return sessionIndex.sync({ roots, since: m.since, epoch: m.epoch, max: m.max, codexIndex: offEngines.has('codex') ? null : m.codexIndex });
  });

  // Parse the index's head/tail metadata HERE, where the disk is, and send back
  // the answer instead of the bytes. The master used to stream 124 MB across 581
  // reads to index 200 sessions; this is the same parse (one shared module,
  // lib/index-head.js — never a second copy) returning a few hundred bytes per
  // file. Every path is confined exactly like readFile.
  defineOp('indexHeads', async (m) => {
    if (!indexHeadLib) throw fail('agent is out of date (index-head module missing). Update the agent', 'AGENT_OUTDATED');
    const rows = Array.isArray(m.rows) ? m.rows.slice(0, 1000) : [];
    const io = headIo();
    // One row at a time was costing the whole cold index. Measured on this
    // machine's own ~/.claude (154 Claude transcripts, 341 MB, plus 104 Codex
    // rollouts): the serial loop took 7.1 s for a 200-row batch, which is the
    // bulk of a 7.8 s first build, against the master's page-load budget for
    // one machine of 2.5 s (master.js HOST_DEADLINE_MS). Every request landing
    // in that window answered INDEXING with no rows at all. It is not a rare
    // window either: session-heads.js keys the disk cache on the agent's
    // VERSION, so each self-update throws the whole cache away and the next
    // dashboard load pays this again.
    //
    // mapLimit is the same helper, at the same default width, that the scan
    // layers already use for exactly this fan-out (lib/pool.js), including its
    // reason for having a cap at all, which is that a bare Promise.all over a
    // thousand transcripts is how a big machine hits EMFILE. Results come back
    // in input order, so the answer stays index-aligned with the batch the
    // master sent, which is the one property this op cannot lose.
    const heads = await mapLimit(rows, async (row) => {
      // Confinement is per ROW, not per batch: one bad path must not decide
      // anything about the others, and must never be read. A refused or
      // unreadable row is a null in place.
      if (!row || typeof row.path !== 'string' || !(await confined(row.path))) return null;
      if (offEngines.size && offEngines.has(engineOfPath(row.path))) return null;
      // A rewound Codex thread names its earlier rollouts, and each is a path
      // this op will read: confined one by one like the row, a refused one dropped.
      if (row.bases !== undefined) {
        const bases = [];
        for (const p of Array.isArray(row.bases) ? row.bases.slice(0, 32) : []) {
          if (typeof p === 'string' && await confined(p)) bases.push(p);
        }
        row = { ...row, bases };
      }
      try { return await indexHeadLib.readIndexHead(row, io); } catch { return null; }
    });
    return { heads };
  });

  // WHY the account's limit is being spent (the `/usage` breakdown), read off this
  // machine's own transcripts. Like `machineConfig` it takes NO argument at all:
  // the root is this agent's own, and there is nothing here for a master to name.
  // It reads a lot of disk and returns a few hundred bytes, which is the whole
  // reason it runs here.
  defineOp('usageBehaviour', async () => {
    if (!usageBehaviourLib) throw fail('agent is out of date (usage-behaviour module missing). Update the agent', 'AGENT_OUTDATED');
    return { data: await usageBehaviourLib.readUsageBehaviour(REAL_ROOTS[0]) };
  }, { onError: (e) => ({ error: e && (e.code || e.message), code: 'USAGE_FAILED' }) });

  // What the engine is CONFIGURED with (V3 §G + U2's viewer + U9's chain).
  // Everything it reads is inside a transcript ROOT, so this widens nothing — it
  // exists because a browser fetching each of these files over the tunnel would
  // cost dozens of round trips to draw one panel. The master names no path; the
  // root is this agent's own.
  defineOp('machineConfig', async () => {
    if (!machineConfigLib) throw fail('agent is out of date (machine-config module missing). Update the agent', 'AGENT_OUTDATED');
    return { claude: await machineConfigLib.readClaudeConfig(REAL_ROOTS[0]) };
  }, { onError: (e) => ({ error: e && (e.code || e.message), code: 'CONFIG_FAILED' }) });

  // Every MCP server, plugin and skill an engine is configured with on this box,
  // their health, and one switch per item (features/01-extensions). The reads and
  // writes are lib/extensions*.js; what is HERE is the boundary:
  //   * the projects come from the master, and each one must be a real folder that
  //     is project-shaped, outside the engine homes and not a credential store, or
  //     it is dropped before the module sees it
  //   * the engine CLIs run from the allowlist this instance was built with, with
  //     a timeout, never through a shell except the Windows .cmd shim
  //   * TERMDECK_CONFIG_READONLY (the owner's switch, read at construction)
  //     refuses every write
  // The two config files the denylist keeps from a raw readFile are read here and
  // only a redacted view leaves, the same posture as machineConfig.
  const extensionsReadonly = opts.configReadonly != null ? !!opts.configReadonly : (extensionsLib ? extensionsLib.readonlyFrom() : false);
  const extensionsRun = opts.extensionsRun || ((exe, args, o = {}) => new Promise((resolve) => {
    const win = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    execFile(win ? `"${exe}"` : exe, args, {
      timeout: o.timeout || 20_000, cwd: o.cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      env: engineEnv(String(o.engine || 'claude')), ...(win ? { shell: true } : {}),
    }, (err, stdout, stderr) => {
      const timedOut = !!(err && (err.killed || err.signal === 'SIGTERM'));
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '').slice(-4000), timedOut, error: err && typeof err.code === 'string' ? err.code : null });
    });
  }));
  // Not the home folder itself (its .claude is the user's, not a project's), and
  // nothing inside an engine home: the whole of ~/.claude, ~/.codex and ~/.grok,
  // not only the transcript roots inside them. Windows paths compare without case.
  const extensionsProjectOk = (p) => {
    let real;
    try { real = fs.realpathSync(p); } catch { return false; }
    try { if (!fs.statSync(real).isDirectory()) return false; } catch { return false; }
    if (!path.isAbsolute(p) || !cwdIsProjectShaped(real) || rootOf(real)) return false;
    if (projectFilesLib && projectFilesLib.isCredentialStore && projectFilesLib.isCredentialStore(real)) return false;
    const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
    const resolved = (x) => { try { return fs.realpathSync(x); } catch { return path.resolve(x); } };
    const r = norm(real);
    const home = opts.home || os.homedir();
    for (const h of new Set([home, os.homedir()].map(resolved))) if (r === norm(h)) return false;
    const engineHomes = [
      opts.roots && opts.roots.claudeDir ? opts.roots.claudeDir : CLAUDE_DIR,
      opts.roots && opts.roots.codexHome ? opts.roots.codexHome : CODEX_HOME,
      opts.roots && opts.roots.grokDir ? opts.roots.grokDir : GROK_DIR,
      ...(AGY_DIR ? [AGY_DIR] : []),
      ...[home, os.homedir()].flatMap((h) => ['.claude', '.codex', '.grok', '.gemini'].map((d) => path.join(h, d))),
    ];
    for (const e of engineHomes) {
      const n = norm(resolved(e));
      if (r === n || r.startsWith(n.endsWith(path.sep) ? n : n + path.sep)) return false;
    }
    return true;
  };
  defineOp('extensions', async (m) => {
    if (!extensionsLib) throw fail('agent is out of date (extensions module missing). Update the agent', 'AGENT_OUTDATED');
    const payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
    // Said plainly, not answered with Claude's: the old whitelist below turns any
    // engine it does not know into 'claude', which would show an Antigravity chat
    // Claude's servers and let a switch there edit Claude's files.
    if (payload.engine === 'antigravity') throw fail('antigravity extensions are not supported yet', 'NOT_SUPPORTED');
    const engine = payload.engine === 'codex' || payload.engine === 'grok' ? payload.engine : 'claude';
    const ctx = {
      claudeDir: opts.roots && opts.roots.claudeDir ? opts.roots.claudeDir : CLAUDE_DIR,
      claudeJson: opts.claudeJson || claudeConfigJsonPath(),
      codexHome: opts.roots && opts.roots.codexHome ? opts.roots.codexHome : CODEX_HOME,
      grokDir: opts.roots && opts.roots.grokDir ? opts.roots.grokDir : GROK_DIR,
      home: opts.home || os.homedir(),
      managedMcpPath: opts.managedMcpPath,
      exes: { claude: engineExes.claude || null, codex: engineExes.codex || null, grok: engineExes.grok || null },
      run: (exe, args, o = {}) => extensionsRun(exe, args, { ...o, engine }),
      codexRpc: opts.extensionsCodexRpc || (engineExes.codex && runs && runs.rpc
        ? async (method, params, timeoutMs) => (await runs.rpc({ engine: 'codex', exe: engineExes.codex, env: engineEnv('codex'), home: os.homedir(), method, params, timeoutMs })).result
        : null),
      ...(extensionsNativeRpc ? { codexNativeRpc: extensionsNativeRpc } : {}),
      readonly: extensionsReadonly,
      projectOk: opts.extensionsProjectOk || extensionsProjectOk,
    };
    if (m.op === 'health') return { data: await extensionsLib.handle('health', payload, ctx) };
    if (m.op === 'toggle') return { data: await extensionsLib.handle('toggle', payload, ctx) };
    if (m.op === 'list' || !m.op) return { data: await extensionsLib.handle('list', payload, ctx) };
    throw noBranch('extensions', m.op);
  }, { onError: (e) => ({ error: e && e.message, code: (e && e.code && typeof e.code === 'string') ? e.code : 'CLI_FAILED' }) });

  // ---- family 7: the watch, and the background shells ------------------------
  // The first two frames in this conversion that are not one-ask-one-answer, which
  // is the whole reason they were left this long. `watch` is family 'stream' and
  // `unwatch` is family 'none', and until the registry read `family` off the row it
  // could only have stamped both of them wrong: a terminal `ok` on a channel whose
  // reader is a per-event callback, and a reply to a frame the master never made a
  // pending entry for. Both would have arrived, been matched against nothing, and
  // been binned in silence, which is the exact failure this whole feature exists to
  // end. tests/agent-capability-watch.mjs and tests/agent-capability-shells.mjs.

  // Chokidar on a confined path, coalesced. The refusals go out on `fsEvent`, the
  // row's own reply type, and carry NO `ok`, because the master routes this type by
  // watch id to a callback rather than through `pending` (lib/cloud/transport.js
  // onFrame). A watch that cannot start says so on the same channel the events
  // would have used, which is the only channel its caller is listening to.
  // Both refusals carry `path` as well as `error`. The reader is a per-watch
  // callback that was handed a path when the watch was asked for, and telling it
  // only that "a path" was refused makes it guess which.
  defineOp('watch', async (m) => {
    if (!(await confined(m.path))) {
      // Inside a root whose folder is not there yet (no Codex or Grok installed) is not a
      // refusal of the path. Same answer, no watch; only the reason differs. Every symlink
      // case still resolves through `confined` above, and nothing here grants a read.
      const missing = typeof m.path === 'string' && rootOf(path.resolve(m.path))
        && await fsp.realpath(path.dirname(path.resolve(m.path))).then(() => false, (e) => e.code === 'ENOENT');
      if (missing) throw fail('folder not present', 'ENOENT', { path: m.path });
      throw fail('path not permitted', null, { path: m.path });
    }
    if (!chokidarLib) throw fail('watch unavailable', null, { path: m.path });
    const w = chokidarLib.watch(m.path, { ignoreInitial: true, followSymlinks: false });
    // Report WHICH file changed (chokidar's per-file path) - a directory watch is
    // useless to the master's per-session cursors otherwise. Falls back to the
    // watched root for older chokidar event shapes.
    //
    // Coalesced (feature 73): adds and changes are held WATCH_BATCH_MS and go
    // out as ONE frame carrying [path, size, mtimeMs] triples, stat'd
    // asynchronously at flush - replacing one blocking-statSync frame per CLI
    // write. Unlinks stay immediate: they carry no size worth batching, and
    // deleting a path also supersedes any change of it still waiting in the
    // window (the unlink is the later truth; a recreate lands in the NEXT
    // window, order preserved). The master accepts pairs, triples and the
    // single-event shape (lib/cloud/transport.js fans a batch out per entry),
    // so agents older than either change keep working through the fleet's
    // rollout window. The mtime is what stops a session row's stamp from
    // flipping to Date.now() on every write and again on every rebuild
    // (features/04 phase 4); a stat that fails sends the pair, size 0, which
    // the master reads exactly as it did before.
    const batch = { paths: new Set(), timer: null };
    watchBatches.set(m.id, batch);
    const flush = async () => {
      batch.timer = null;
      const paths = [...batch.paths];
      batch.paths.clear();
      if (!paths.length) return;
      const pairs = await Promise.all(paths.map(async (p) => {
        try { const st = await fsp.stat(p); return [p, st.size, st.mtimeMs]; } catch { return [p, 0]; }
      }));
      for (let at = 0; at < pairs.length; at += WATCH_BATCH_MAX) {
        send({ t: 'fsEvent', id: m.id, batch: pairs.slice(at, at + WATCH_BATCH_MAX) });
      }
    };
    const emit = (p) => {
      batch.paths.add(p || m.path);
      if (!batch.timer) {
        batch.timer = setTimeout(() => { flush().catch(() => {}); }, WATCH_BATCH_MS);
        if (batch.timer.unref) batch.timer.unref();
      }
    };
    w.on('add', emit).on('change', emit).on('unlink', (p) => {
      const fp = p || m.path;
      batch.paths.delete(fp);
      send({ t: 'fsEvent', id: m.id, path: fp, size: 0, unlink: true });
    });
    // Armed, said out loud: silence used to mean that, and so did a busy machine.
    w.on('ready', () => { if (watchers.get(m.id) === w) send({ t: 'fsEvent', id: m.id, path: m.path, size: 0, ready: true }); });
    watchers.set(m.id, w);
    watchPaths.set(m.id, m.path);
  });

  // Cancels a watch by the id `watch` minted. Answers nothing at all: the master
  // stops routing that id the moment it sends this, so there is no reader left.
  // Dropping the batch timer matters as much as closing the watcher, because a
  // flush already scheduled would otherwise send one more frame for a watch the
  // master has stopped listening to.
  defineOp('unwatch', async (m) => {
    const w = watchers.get(m.id);
    if (w) { w.close(); watchers.delete(m.id); }
    watchPaths.delete(m.id);
    const b = watchBatches.get(m.id);
    if (b) { if (b.timer) clearTimeout(b.timer); watchBatches.delete(m.id); }
  });

  // Which processes a shell host still owns, and what each writes to. The
  // master matches logPath against the output file the CLI named in its
  // tool_result, an exact key where the command string is a guess.
  defineOp('bgShells', async (m) => {
    if (!procTree) throw fail('agent needs updating', 'AGENT_OUTDATED');
    // `runId` names a CLI run on this box (agent/engine-runs.js), held as a shell
    // host. The registry answers only for a process it started, so the master can
    // never walk one this agent did not spawn.
    const pid = m.runId ? runs.livePid(String(m.runId)) : null;
    // Gone (exited on its own, or reaped): an empty list, not an error. The
    // master's reconcile treats it as "every shell here is finished".
    if (pid == null) return { pid: null, procs: [] };
    return { pid, procs: await procTree.list(pid) };
    // `e.message` and not the registry default's `e.code || e.message`, which is
    // what the hand-written catch here reported. Kept deliberately rather than
    // tidied into the default: proc-tree shells out to ps/wmic, so its failures
    // arrive as a spawn errno whose CODE ("ENOENT") says nothing a reader can act
    // on, where its MESSAGE names the command that was not there.
  }, { onError: (e) => ({ error: e && e.message }) });

  // Tail one background shell's output file. NOT part of readFile: that one
  // is confined to the transcript roots and must stay that way. This is its
  // own confinement (bgLogPathOk) over a different tree, and it is a read of
  // a file the CLI itself created for exactly this purpose.
  defineOp('bgShellLog', async (m) => {
    if (!bgLogPathOk(m.path)) throw fail('not a background shell log', 'DENIED');
    const st = await fsp.stat(m.path);
    // A rotated/recreated file is shorter than the cursor we hold. Restart
    // from 0 and SAY so, rather than silently serving a torn suffix.
    const want = Math.max(0, Math.min(Number(m.bytes) || 64 * 1024, 1024 * 1024));
    const truncated = Number(m.offset) > st.size;
    const from = truncated ? Math.max(0, st.size - want) : Math.max(0, Number(m.offset) || 0);
    const fh = await fsp.open(m.path, 'r');
    try {
      const len = Math.min(want, Math.max(0, st.size - from));
      const buf = Buffer.alloc(len);
      if (len) await fh.read(buf, 0, len, from);
      return { data: buf, offset: from, next: from + len, size: st.size, truncated, mtimeMs: st.mtimeMs };
    } finally { await fh.close(); }
  });

  // ---- family 8: what a provider says -----------------------------------------
  // The four frames that answer with something computed off a credential or a walk
  // of the whole machine rather than off a file the master named. They convert
  // together because their bodies are the same three lines every time (call the
  // lib, wrap the answer, report the message) and because injecting the four libs
  // is what makes any of them askable in a test at all.
  //
  // All four report `e.message`, never `e.code || e.message`. That is not an
  // oversight in the originals and it is not tidiable: a provider failure arrives
  // as an HTTP status or a spawn errno whose code names the transport, and the
  // sentence is the only part that names the problem. tests/agent-capability-providers.mjs.

  // Account usage limits, computed on THIS box (the subscription token stays local
  // only percentages go up to the master). Narrow and typed: declared `async ()`
  // rather than `async (m)` for the same reason usageBehaviour and machineConfig
  // are, which is that "the master cannot parameterise this" should be a fact about
  // the signature instead of a rule someone has to keep.
  // A switched-off engine is not asked (its answer is null).
  defineOp('limits', async () => ({ data: await limitsMod().getLimits({ off: [...offEngines] }) }), justMessage);

  // Claude model catalog, computed on THIS box for the same reason as limits:
  // subscription credentials stay local to the agent machine.
  defineOp('models', async (m) => {
    if (m.engine && m.engine !== 'claude') throw fail(`engine not permitted: ${m.engine}`);
    return { models: await claudeModels() };
  }, {
    // `reason` is the whole point of the failure: "Failed to fetch models" on its
    // own sends the person to us, "this machine has no Claude login" sends them to
    // the fix. It rides to the browser through /api/models, and transport.js's
    // settle() carries it verbatim. `code` and `reason` are spelled null rather
    // than omitted because that is what the hand-written reply sent, and a key that
    // appears on one machine and not another is how a reader learns to guess.
    onError: (e) => ({ error: e && e.message, code: (e && e.code) || null, reason: (e && e.reason) || null }),
  });

  // Read-only health of the three CLIs on this box. No args: there is nothing to
  // parameterise and nothing to get wrong.
  // A switched-off engine's row is { engine, disabled: true }: no version, no
  // sign-in check, no catalog call.
  defineOp('cliStatus', async () => ({ data: await cliStatusFn({ off: [...offEngines] }) }), justMessage);

  // Install a missing engine's CLI (agent/engine-install.js). The master names
  // the engine; the package is the agent's own table, never the caller's.
  // One installer per agent PROCESS, not per link: an update outlives a reconnect,
  // and a second link must see it in progress (BUSY, the chat gate below) rather
  // than start another npm into the same folder. Its hooks follow the newest link.
  installerHooks.onInstalled = (engine, action) => {
    claudeModelCache = null;
    try { require('./limits').invalidateClaudeCache(); } catch {}
    // An update may have put the new copy somewhere else (~/.local after a
    // prefix it could not write), so the remembered path is asked again. A
    // shared child (Codex, Grok) still runs the old version: it is dropped
    // while no turn is on it, and the next turn starts the new one.
    if (action === 'update') {
      delete engineMemo[engine];
      if (engine !== 'claude' && runs && typeof runs.recycle === 'function' && !engineTurnRunning(engine)) {
        try { Promise.resolve(runs.recycle(engine)).catch(() => {}); } catch {}
      }
    }
  };
  // Before an update touches the files: the agent's own idle copy of the CLI
  // (the shared Codex app-server, Grok's stdio child) is stopped. Windows will
  // not replace a program that is running, and that child lives as long as the
  // agent, so without this a Codex update there could never finish. Nothing
  // starts another while the update runs (updateGate).
  installerHooks.beforeUpdate = async (engine) => {
    if (engine === 'claude' || !runs || typeof runs.recycle !== 'function' || engineTurnRunning(engine)) return;
    const had = await Promise.resolve(runs.recycle(engine)).catch(() => false);
    // The legacy children are killed half a second after the call returns.
    if (had) await new Promise((res) => { const t = setTimeout(res, process.platform === 'win32' ? 2500 : 800); if (t.unref) t.unref(); });
  };
  const installer = opts.engineInstaller || sharedInstaller();
  const engineTurnRunning = (engine) => !!(runs && typeof runs.list === 'function'
    && runs.list().some((r) => r.engine === engine && !r.exited && !r.finished && (r.current || r.held)));
  defineOp('engineInstall', async (m) => {
    if (!installer) throw fail('agent is out of date (engine-install module missing). Update the agent', 'AGENT_OUTDATED');
    const payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
    if (m.op === 'start') {
      try { return { data: installer.start(String(payload.engine || '')) }; }
      catch (e) { throw fail(e.message, e.code || null); }
    }
    // Update the CLI the agent runs to its newest release. While a turn of that
    // engine is running it waits (a CLI replaced under a turn can end it) and
    // starts by itself when the turn ends.
    if (m.op === 'update') {
      const engine = String(payload.engine || '');
      if (!installer.update) throw fail('agent is out of date. Update the agent', 'AGENT_OUTDATED');
      if (!engineInstallLib.PACKAGES[engine]) throw fail(`Unknown engine: ${engine}`, 'BAD_ENGINE');
      const exe = ENGINES[engine];
      if (!isExeFile(exe)) throw fail(`${engine} is not installed on this machine`, 'NOT_INSTALLED');
      // The version now is what goes back if the new release will not start.
      const before = await runVersion(exe).catch(() => null);
      try { return { data: installer.update(engine, exe, { before, holdWhile: () => engineTurnRunning(engine) }) }; }
      catch (e) { throw fail(e.message, e.code || null); }
    }
    if (m.op === 'status') return { data: installer.status() };
    throw noBranch('engineInstall', m.op);
  }, { onError: (e) => ({ error: e && e.message, code: (e && e.code) || null }) });

  // Token spend for #/usage, computed on THIS box (the transcripts never leave it,
  // only the aggregated tokens go up to the master). Args are MASTER-FORWARDED and
  // validated HERE, not trusted: this is the one capability whose args come from
  // something other than a fixed enum ('models' above rejects a bad engine, and
  // 'cwdCheck' requires a path, the same way).
  //
  // Verified: an unvalidated NaN tzOffset reaching lib/usage.js's `new Date()`
  // throws `RangeError: Invalid time value`, and agent.js's uncaughtException
  // handler calls process.exit(1), so ONE malformed query string would otherwise
  // kill every live Claude/Codex session on this box. The registry catches now, so
  // that particular path is closed twice over, but the validation is still what
  // turns a crash into a sentence.
  //
  // Duplicated (not required) from lib/usage-query.js: the agent ships as flat
  // files off AGENT_FILES' manifest, and this check is six lines, not worth a new
  // manifest entry for. lib/usage.js ALSO validates internally
  // (assertValidDayString/assertValidTzOffset). That is intentional defense in
  // depth, not a substitute for this.
  defineOp('usage', async (m) => {
    const args = m.args && typeof m.args === 'object' ? m.args : {};
    const from = typeof args.from === 'string' ? args.from : '';
    const to = typeof args.to === 'string' ? args.to : '';
    const tzOffset = Number(args.tzOffset ?? 0);
    const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
    if (!DAY_RE.test(from) || !Number.isFinite(Date.parse(`${from}T00:00:00Z`))) throw new Error(`bad from: ${JSON.stringify(args.from)}`);
    if (!DAY_RE.test(to) || !Number.isFinite(Date.parse(`${to}T00:00:00Z`))) throw new Error(`bad to: ${JSON.stringify(args.to)}`);
    if (from > to) throw new Error('from must not be after to');
    const spanDays = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
    if (spanDays > 366) throw new Error(`range too large: ${spanDays} days`);
    if (!Number.isFinite(tzOffset) || Math.abs(tzOffset) > 840) throw new Error(`bad tzOffset: ${JSON.stringify(args.tzOffset)}`);
    // projects: the sidebar-parity allowlist. master.js always sends an array (even
    // [] for "zero added projects"), never trusted as-is: same duplicated-not-
    // required reasoning as from/to/tzOffset above. undefined => no filter,
    // unchanged from before this arg existed.
    let projects;
    if (args.projects !== undefined) {
      // The raw string length must be checked BEFORE .split(','): splitting first
      // lets a huge comma-heavy frame allocate an enormous array up front, and an
      // OOM from that allocation is NOT catchable (V8 raises it as a fatal error),
      // taking down agent.js's whole process and killing every live chat on this
      // box. Same 20000-char cap lib/usage-query.js's parseProjects uses.
      const MAX_PROJECTS_STR_LEN = 20000;
      let list;
      if (Array.isArray(args.projects)) {
        list = args.projects;
      } else {
        const str = String(args.projects);
        if (str.length > MAX_PROJECTS_STR_LEN) throw new Error(`projects value too long: ${str.length} chars (max ${MAX_PROJECTS_STR_LEN})`);
        list = str.split(',').filter(Boolean);
      }
      if (list.length > 500) throw new Error(`too many projects: ${list.length}`);
      const SLUG_RE = /^[a-z0-9-]+$/;
      for (const p of list) {
        if (typeof p !== 'string' || !SLUG_RE.test(p)) throw new Error(`bad project slug: ${JSON.stringify(p)}`);
      }
      projects = list;
    }
    // Hour resolution: the same rules lib/usage-query.js's parseUsageQuery applies
    // on the master, duplicated here for the reason from/to/tzOffset are. Absent or
    // 'day' passes NOTHING more to the lib, so a day scan is called exactly as it
    // was. An instant needs its zone written out: a bare one would be read in THIS
    // machine's zone, not the browser's.
    const resolution = args.resolution === undefined || args.resolution === null ? 'day' : args.resolution;
    if (resolution !== 'day' && resolution !== 'hour') throw new Error(`bad resolution: ${JSON.stringify(args.resolution)}`);
    const hour = {};
    if (resolution === 'hour') {
      const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
      const instant = (v) => (typeof v === 'string' && INSTANT_RE.test(v) ? Date.parse(v) : NaN);
      const sinceMs = instant(args.sinceTime);
      const untilMs = instant(args.untilTime);
      if (!Number.isFinite(sinceMs)) throw new Error(`bad sinceTime: ${JSON.stringify(args.sinceTime)}`);
      if (!Number.isFinite(untilMs)) throw new Error(`bad untilTime: ${JSON.stringify(args.untilTime)}`);
      if (untilMs <= sinceMs) throw new Error('untilTime must be after sinceTime');
      if (untilMs - sinceMs > 48 * 3600000) throw new Error(`hour range too large: ${Math.ceil((untilMs - sinceMs) / 3600000)} hours`);
      hour.resolution = 'hour';
      hour.sinceTime = new Date(sinceMs).toISOString();
      hour.untilTime = new Date(untilMs).toISOString();
    }
    return { data: await usageMod().getUsage({ from, to, tzOffset, projects, ...hour, ...(AGY_DIR ? { agyRoot: path.join(AGY_DIR, 'sessions') } : {}) }) };
  }, justMessage);

  // ---- family 9: the three op ladders ----------------------------------------
  // One frame type, several ops, one lib behind each. They convert together
  // because they share a shape no other family has, and because that shape hid a
  // landmine: all three cases ended their ladder with NO return, so `git` fell
  // through into `accounts`, `accounts` into `codexAccounts`, and `codexAccounts`
  // into `spawn`. Unreachable today (handle() refuses an op no row declares, and a
  // frame naming no op at all is refused too, since none of these three has a
  // defaultOp) but it was one added op away from a chat's account panel starting an
  // engine. A handler cannot fall through into the next one, which is most of why
  // this family was worth converting rather than leaving alone.
  // tests/agent-capability-logins.mjs.

  // The end of a ladder, as a refusal rather than a fall-through. Reachable only if
  // someone adds an op to a row and forgets its branch, which is the case
  // tests/agent-protocol.mjs already fails the suite on; this is what that mistake
  // costs at runtime in the window before anyone runs the tests.
  const noBranch = (t, op) => fail(`agent is out of date (${t} here has no '${op}'). Update the agent`, 'AGENT_OUTDATED');

  // Feature 04 (cloud path): the git diff for a session, run where the
  // checkout actually lives. cwd is the session's PROJECT dir (like spawn's cwd) so
  // it is NOT confined to the transcript roots, because projects live wherever the
  // user codes and the master resolves cwd from the session's own head. Still
  // narrow: the ops are read-only reads.
  defineOp('git', async (m) => {
    const payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
    const cwd = String(payload.cwd || '');
    // Not confined to the roots (projects live anywhere), but never a filesystem root or
    // a parent of home, and never a credential store: a diff ships untracked files'
    // contents, so a cwd is a read of everything git can see under it.
    // A cwd that does not resolve is left to git to refuse, as before.
    let realCwd = null;
    try { realCwd = cwd ? fs.realpathSync(cwd) : null; } catch { realCwd = null; }
    if (realCwd && (!cwdIsProjectShaped(realCwd) || (projectFilesLib && projectFilesLib.isCredentialStore && projectFilesLib.isCredentialStore(realCwd)))) {
      throw fail('path not permitted', 'OUT_OF_ROOT');
    }
    if (m.op === 'diff') {
      // light: summary only, no patches. file/from: one file's patch. An agent
      // older than this reads neither and answers the whole diff, which the
      // client accepts as it always did (the payload says `light` when it is).
      return { data: await diff.collectDiff(cwd, { light: payload.light === true, file: payload.file ? String(payload.file) : '', from: payload.from ? String(payload.from) : '' }) };
    }
    // Two git calls, no diff: cheap enough to ask on every chat open, which is the
    // point, because the transcript's own gitBranch is the PARENT checkout's inside
    // a worktree (see readBranch).
    if (m.op === 'branch') return { data: await diff.readBranch(cwd) };
    // Every checkout of this repo, so a new chat can be started in one. Read only,
    // and it names no path the master did not already send.
    if (m.op === 'worktrees') return { data: await diff.listWorktrees(cwd) };
    // A new worktree for an Antigravity chat (machine-host.startNew): the one git
    // WRITE here, and only ever <repo>/.claude/worktrees/<name> on a new branch,
    // the shape Claude Code's --worktree makes. The name is checked again in diff.js.
    if (m.op === 'worktreeAdd') {
      if (!realCwd) throw fail('folder not found', 'BAD_CWD');
      return { data: await diff.addWorktree(realCwd, typeof payload.name === 'string' ? payload.name : null) };
    }
    throw noBranch('git', m.op);
    // `code` spelled null rather than omitted, as the hand-written catch did: git
    // shells out, so some of these failures carry an errno and some do not, and a
    // key that appears on one machine and not another is how a reader learns to
    // guess. The message is what names the problem either way.
  }, { onError: (e) => ({ error: e && e.message, code: (e && e.code) || null }) });

  // Switch which Claude Code account THIS box uses. See lib/accounts.js's header for
  // the full design.
  defineOp('accounts', async (m) => {
    if (!accounts) throw fail('agent is out of date (accounts module missing). Update the agent', 'AGENT_OUTDATED');
    const payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
    if (m.op === 'list') return { data: await accounts.listAccounts() };
    // Usage windows for every account the panel lists on this box, one frame for the
    // whole machine, because the panel opens once and wants every row at once. Lives
    // on this frame rather than 'limits' because 'limits' answers for the ACTIVE login
    // and takes no argument; this one is about the saved set plus the active login,
    // which is exactly what accounts knows and limits.js does not.
    if (m.op === 'usage') return { data: await limitsMod().accountsUsage(accounts) };
    if (m.op === 'save') return { data: await accounts.saveCurrentAccount() };
    if (m.op === 'preflight') return { data: await accounts.preflightSwitch(String(payload.orgId || '')) };
    if (m.op === 'switch') {
      try {
        return { data: await accounts.switchAccount(String(payload.orgId || '')) };
      } catch (e) {
        // Carry the failed check list back so the cloud UI names the step that
        // stopped it. A refusal rather than the default failure body precisely
        // because of that extra field: transport.js's settle() reads `checks` off
        // the frame, and the registry's default would drop it.
        throw fail(e.message, null, { checks: e.checks || null });
      }
    }
    if (m.op === 'remove') return { data: { removed: accounts.removeAccount(String(payload.orgId || '')) } };
    if (m.op === 'login') { accounts.startLogin({ email: payload.email || null }); return { data: { started: true } }; }
    if (m.op === 'loginStatus') return { data: accounts.loginStatus() };
    if (m.op === 'loginCode') { accounts.submitLoginCode(String(payload.code || '')); return { data: { ok: true } }; }
    if (m.op === 'loginCancel') return { data: { cancelled: accounts.cancelLogin() } };
    throw noBranch('accounts', m.op);
  }, justMessage);

  // Switch which ChatGPT account THIS box uses. See lib/codex-accounts.js. Its own
  // frame type rather than an engine flag on 'accounts': a stale agent that predates
  // this feature must answer AGENT_OUTDATED for codex while still serving Claude
  // switching normally, and overloading one case would make it misreport one or the
  // other.
  defineOp('codexAccounts', async (m) => {
    // Spend a ChatGPT rate-limit reset credit. An op on THIS frame rather than a
    // frame of its own: a new reply type an older agent has never heard of goes
    // unanswered and the master waits out the full timeout, whereas an unknown op is
    // refused by name by the shared check in handle() and fails immediately. It
    // rides here because the grant is account-scoped, but it needs limits.js (which
    // owns the app-server spawn), not the codex accounts module, so it is answered
    // BEFORE that module's gate.
    if (m.op === 'resetCredit') {
      const p = m.payload && typeof m.payload === 'object' ? m.payload : {};
      return { data: await limitsMod().consumeResetCredit({ idempotencyKey: p.idempotencyKey, creditId: p.creditId || null }) };
    }
    if (!codexAccounts) throw fail('agent is out of date (codex accounts module missing). Update the agent', 'AGENT_OUTDATED');
    const payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
    // Only the master can count Codex turns on this box (see the hook note at the
    // top of this file).
    const busy = { busy: payload.busy || 0 };
    // A promise on the native harness (account/read on the shared server).
    if (m.op === 'list') return { data: await codexAccounts.listAccounts() };
    // The ChatGPT twin, with the limitation baked into the reply rather than hidden:
    // only the active account can report windows. See codexAccountsUsage.
    if (m.op === 'usage') return { data: await limitsMod().codexAccountsUsage(codexAccounts) };
    if (m.op === 'save') return { data: codexAccounts.saveCurrentAccount() };
    if (m.op === 'preflight') return { data: await codexAccounts.preflightSwitch(String(payload.orgId || ''), busy) };
    if (m.op === 'switch') {
      try {
        return { data: await codexAccounts.switchAccount(String(payload.orgId || ''), busy) };
      } catch (e) {
        throw fail(e.message, null, { checks: e.checks || null });
      }
    }
    if (m.op === 'remove') return { data: { removed: codexAccounts.removeAccount(String(payload.orgId || '')) } };
    if (m.op === 'login') { codexAccounts.startLogin(); return { data: { started: true } }; }
    if (m.op === 'loginStatus') return { data: codexAccounts.loginStatus() };
    if (m.op === 'loginCancel') return { data: { cancelled: codexAccounts.cancelLogin() } };
    throw noBranch('codexAccounts', m.op);
  }, justMessage);

  // Sign in to Antigravity from the dashboard: `agy acp --login` on this box, its
  // link shown in the browser, the pasted code written to its stdin
  // (lib/antigravity-login.js). One login per machine, so no list ops. Its own
  // frame for the same reason as codexAccounts: an agent without it must say so
  // for Antigravity without touching the other engines' sign-in.
  defineOp('antigravityLogin', async (m) => {
    if (!agyLoginLib) throw fail('agent is out of date (antigravity sign-in missing). Update the agent', 'AGENT_OUTDATED');
    const payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
    // A new login is only read by a fresh agy child, and the last chat's verdict
    // ("not signed in") must not outlive it. Same after a switch.
    const fresh = () => {
      try { require('./limits').invalidateAntigravityCache(); } catch {}
      if (runs && typeof runs.recycle === 'function') { try { Promise.resolve(runs.recycle('antigravity')).catch(() => {}); } catch {} }
    };
    agyLoginLib.setHooks({ onSignedIn: fresh, accountChanged: fresh });
    if (m.op === 'login') {
      agyLoginLib.startLogin();
      return { data: { started: true } };
    }
    // Saved accounts. An agent from before them has no listAccounts and says so.
    if (['list', 'usage', 'save', 'preflight', 'switch', 'remove'].includes(m.op) && typeof agyLoginLib.listAccounts !== 'function') {
      throw fail('agent is out of date (Antigravity accounts missing). Update the agent', 'AGENT_OUTDATED');
    }
    if (m.op === 'list') return { data: agyLoginLib.listAccounts() };
    if (m.op === 'usage') return { data: await limitsMod().antigravityAccountsUsage(agyLoginLib) };
    if (m.op === 'save') return { data: agyLoginLib.saveCurrentAccount() };
    if (m.op === 'preflight') return { data: agyLoginLib.preflightSwitch(String(payload.orgId || ''), { busy: payload.busy }) };
    if (m.op === 'switch') {
      try {
        return { data: await agyLoginLib.switchAccount(String(payload.orgId || ''), { busy: payload.busy }) };
      } catch (e) {
        throw fail(e.message, null, { checks: e.checks || null });
      }
    }
    if (m.op === 'remove') return { data: { removed: agyLoginLib.removeAccount(String(payload.orgId || '')) } };
    if (m.op === 'loginStatus') return { data: agyLoginLib.loginStatus() };
    if (m.op === 'loginCode') return { data: agyLoginLib.submitLoginCode(String(payload.code || '')) };
    if (m.op === 'loginCancel') return { data: { cancelled: agyLoginLib.cancelLogin() } };
    throw noBranch('antigravityLogin', m.op);
  }, justMessage);

  // Validate the working folder up front so a bad path fails fast with a clear
  // message, instead of the CLI spawning, failing to chdir, and exiting opaquely.
  // Not a new capability: only the exact cwd we are about to run in is stat'ed. The
  // cwd is the session's project dir, NOT confined to the transcript roots, because
  // projects live anywhere the user codes; the engine is still allowlisted, and
  // permission prompts on the browser gate any tool the turn tries to run.
  function checkCwd(cwd, code = null) {
    let isDir = false;
    try { isDir = fs.statSync(cwd).isDirectory(); } catch {}
    if (!isDir) throw fail(`This folder no longer exists on disk: ${cwd} (it may have been deleted or the worktree removed)`, code);
    return cwd;
  }

  // The environment each engine is started with.
  //
  // HARD CONSTRAINT (non-negotiable): never let a grok child fall back to metered
  // billing. The grok CLI owns OIDC refresh from ~/.grok/auth.json itself, so both
  // metered-auth vars are stripped and a customer's box having either set cannot
  // leak into a cloud grok turn (tests/grok-env-strip.mjs).
  //
  // The claude child holds a permission prompt open and aborts any permission that
  // outlives its stream-close timeout ("Tool permission request failed: AbortError:
  // Stream closed"), so it needs a long one: the default (seconds) kills every
  // interactive tool, because a human takes longer than that to approve.
  //
  // CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING is how file checkpointing reaches the
  // CLI (the SDK sets exactly this env var for `enableFileCheckpointing`; there is
  // no flag), or /rewind stays dead for every cloud chat.
  //
  // CLAUDE_CODE_ENABLE_TODO_TOOLS keeps the task checklist the transcript renders.
  // Since 2.1.268 the CLI offers TodoWrite/TaskCreate only on older models, so a
  // chat on any current model wrote no checklist at all; this env var is the
  // documented opt-in. Only a default: a box that sets it either way keeps its own.
  //
  // CLAUDE_CODE_ENABLE_CFC carries the user's /chrome "Enabled by default" into the
  // chat. The CLI ignores claudeInChromeDefaultEnabled in any non-interactive session
  // (ours is stream-json) and connects Chrome only for --chrome or this env var, so a
  // terminal had the browser tools and the same chat in Termdeck did not. Also only a
  // default: a box that sets it either way keeps its own.
  function chromeEnv() {
    try {
      if (JSON.parse(fs.readFileSync(claudeConfigJsonPath(), 'utf8')).claudeInChromeDefaultEnabled === true) return { CLAUDE_CODE_ENABLE_CFC: '1' };
    } catch {}
    return {};
  }
  function engineEnv(engine) {
    // agent.js deletes the machine token from process.env at boot; this is the backstop
    // for any path that put it back (it must never reach an engine, a tool or an MCP server).
    delete process.env.TERMDECK_AGENT_TOKEN;
    // EMIT_SESSION_STATE_EVENTS: the CLI's own idle is what ends a turn (lib/claude-events.js).
    if (engine === 'claude') return { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', ...chromeEnv(), ...process.env, CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '300000', CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' };
    if (engine === 'grok') {
      const env = { ...process.env };
      delete env.XAI_API_KEY;
      delete env.GROK_DEPLOYMENT_KEY;
      return env;
    }
    // Antigravity: the environment as it is. A Gemini key in it is used only when
    // the owner chose that in agy's own settings (modelProvider), which is their
    // call. The CLI's self-update renames the binary under a running `agy acp` and
    // breaks every session started after it, so it is off for our children; the
    // owner's own `agy` in a terminal still updates.
    // Saved accounts put agy on its token file (lib/antigravity-login.js agyEnv).
    if (engine === 'antigravity') {
      const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      return agyLoginLib && agyLoginLib.agyEnv ? agyLoginLib.agyEnv(env) : env;
    }
    return process.env;
  }

  // ---- engine runs: the CLI's protocol read on this box --------------------------
  // agent/engine-runs.js owns the child, the adapter and the event log; these ops
  // are its door. The master sends the argv and the message content it has always
  // built, and gets engine events back instead of raw stdout. Runs outlive this
  // connection (the registry is module-level), subscriptions do not: park() drops
  // them and the master re-subscribes from the last seq it saw.
  const runFail = (e) => fail(e.message, e.code || 'RUN_FAILED');
  defineOp('engineRun', async (m) => {
    try {
      if (m.op === 'start') {
        if (m.engine !== 'claude' && m.engine !== 'codex' && m.engine !== 'grok' && m.engine !== 'antigravity') throw fail(`engine runs are not available for ${m.engine}`, 'BAD_ENGINE');
        const exe = engineExes[m.engine];
        if (!exe) throw fail(`engine not permitted: ${m.engine}`, 'BAD_ENGINE');
        const cwd = m.cwd && typeof m.cwd === 'string' ? checkCwd(m.cwd, 'BAD_CWD') : null;
        // Codex: a turn on a thread of the machine's one app-server. The master sends
        // the turn's input items and settings; the argv is the agent's own.
        if (m.engine === 'codex') {
          return runs.start({
            runId: typeof m.runId === 'string' ? m.runId : undefined,
            engine: 'codex',
            exe,
            env: engineEnv('codex'),
            cwd,
            content: m.content,
            sessionId: typeof m.sessionId === 'string' ? m.sessionId : null,
            turn: m.turn && typeof m.turn === 'object' ? m.turn : {},
            thread: m.thread && typeof m.thread === 'object' ? m.thread : {},
            collab: m.collab === 'plan' ? 'plan' : null,
            permissionMode: typeof m.permissionMode === 'string' ? m.permissionMode : null,
            model: typeof m.model === 'string' ? m.model : null,
            // The native harness's own (agent/codex-harness.js): the turn's effort,
            // and /compact and /review, which are app-server calls of their own
            // rather than a turn/start. The legacy harness reads none of them.
            effort: typeof m.effort === 'string' ? m.effort : null,
            compact: m.compact === true,
            review: m.review && typeof m.review === 'object' ? m.review : null,
          });
        }
        // Grok: a prompt on a session of the machine's one `grok agent stdio`. The
        // master sends ACP prompt blocks and the model/effort/mode to set first.
        if (m.engine === 'grok') {
          return runs.start({
            runId: typeof m.runId === 'string' ? m.runId : undefined,
            engine: 'grok',
            exe,
            env: engineEnv('grok'),
            home: os.homedir(),
            sessionsRoot: path.join(dirs.grokDir, 'sessions'),
            cwd,
            content: m.content,
            sessionId: typeof m.sessionId === 'string' ? m.sessionId : null,
            model: typeof m.model === 'string' ? m.model : null,
            effort: typeof m.effort === 'string' ? m.effort : null,
            modeId: typeof m.modeId === 'string' ? m.modeId : null,
            permissionMode: typeof m.permissionMode === 'string' ? m.permissionMode : null,
          });
        }
        // Antigravity: a prompt on this chat's own `agy acp`. Same fields as Grok's;
        // sessionsRoot is where the agent writes the chat's journal, which is the
        // history the master renders.
        if (m.engine === 'antigravity') {
          if (!AGY_DIR) throw fail('Antigravity has no session folder on this machine', 'BAD_ENGINE');
          return runs.start({
            runId: typeof m.runId === 'string' ? m.runId : undefined,
            engine: 'antigravity',
            exe,
            env: engineEnv('antigravity'),
            home: os.homedir(),
            sessionsRoot: path.join(AGY_DIR, 'sessions'),
            cwd,
            content: m.content,
            sessionId: typeof m.sessionId === 'string' ? m.sessionId : null,
            model: typeof m.model === 'string' ? m.model : null,
            effort: typeof m.effort === 'string' ? m.effort : null,
            modeId: typeof m.modeId === 'string' ? m.modeId : null,
            permissionMode: typeof m.permissionMode === 'string' ? m.permissionMode : null,
          });
        }
        return runs.start({
          runId: typeof m.runId === 'string' ? m.runId : undefined,
          engine: m.engine,
          exe,
          // The master relays a turn; it does not choose how the CLI runs. See
          // checkClaudeArgs: unknown flags are refused rather than passed through.
          args: (() => {
            const args = Array.isArray(m.args) ? m.args.map(String) : [];
            try { return checkClaudeArgs(args); } catch (e) { throw fail(e.message, e.code || 'BAD_ARGS'); }
          })(),
          cwd,
          env: engineEnv(m.engine),
          content: m.content,
          thinking: m.thinking || null,
          sessionId: typeof m.sessionId === 'string' ? m.sessionId : null,
          resumed: !!m.resumed,
          permissionMode: typeof m.permissionMode === 'string' ? m.permissionMode : null,
          model: typeof m.model === 'string' ? m.model : null,
        });
      }
      if (m.op === 'answer') { runs.answer(String(m.runId), String(m.requestId), m.decision || { behavior: 'deny' }); return { ok: true }; }
      if (m.op === 'steer') { await runs.steer(String(m.runId), m.content); return { ok: true }; }
      if (m.op === 'submit') return runs.submit(String(m.runId), m.content, m.thinking || null);
      if (m.op === 'hold') return { held: runs.hold(String(m.runId)) };
      if (m.op === 'interrupt') { runs.interrupt(String(m.runId)); return { ok: true }; }
      // An Extensions switch reaching a running chat (`mcp_toggle`) is the CLI writing ~/.claude.json, the
      // same write the Extensions page makes, so the owner's read-only switch
      // refuses it here too.
      if (m.op === 'control' && extensionsReadonly && m.request && m.request.subtype === 'mcp_toggle') {
        throw fail('This machine is read-only (TERMDECK_CONFIG_READONLY)', 'CONFIG_READONLY');
      }
      if (m.op === 'control') return await runs.control(String(m.runId), m.request, Number(m.timeoutMs) || undefined);
      if (m.op === 'stop') return { stopped: runs.stop(String(m.runId)) };
      if (m.op === 'list') return { runs: runs.list(), servers: runs.servers() };
      if (m.op === 'recycle') return { recycled: await runs.recycle(String(m.engine || '')) };
      // A call to a shared child outside a turn: Codex's model list and rate limits,
      // Grok's model catalogue (the pseudo-method 'modelState'), Antigravity's
      // catalogue and its import of chats made outside Termdeck ('syncSessions').
      if (m.op === 'rpc') {
        const exe = engineExes[m.engine];
        if (!exe) throw fail(`engine not permitted: ${m.engine}`, 'BAD_ENGINE');
        const spec = { engine: m.engine, exe, env: engineEnv(m.engine), home: os.homedir(), method: String(m.method || ''), params: m.params, timeoutMs: m.timeoutMs };
        if (m.engine === 'antigravity') {
          if (!AGY_DIR) throw fail('Antigravity has no session folder on this machine', 'BAD_ENGINE');
          spec.sessionsRoot = path.join(AGY_DIR, 'sessions');
        }
        return await runs.rpc(spec);
      }
      throw noBranch('engineRun', m.op);
    } catch (e) {
      throw e && e.capRefusal ? e : runFail(e);
    }
  }, justMessage);

  // A run's events from `afterSeq` on: the missed ones at once, then live, token
  // deltas batched. Cancelled by engineUnsubscribe or by the link going away.
  defineOp('engineEvents', async (m) => {
    let off;
    try {
      off = runs.subscribe(String(m.runId), Number(m.afterSeq) || 0, (frame) => send({ t: 'engineEvent', id: m.id, ...frame }));
    } catch (e) {
      throw runFail(e);
    }
    engineSubs.set(m.id, off);
  });
  defineOp('engineUnsubscribe', async (m) => {
    const off = engineSubs.get(m.id);
    engineSubs.delete(m.id);
    if (off) off();
  });

  // ---- the native Codex harness's own door (docs/codex-native.md) ---------------
  // One whitelisted app-server call per op, on the same shared server the turns run
  // on, so a list or a read sees exactly what a turn just wrote. The params cross
  // agent/codex-harness.js's whitelist, never as the master sent them: a master
  // cannot reach thread/start, turn/start or config writes through here. Every op is
  // spelled out below rather than forwarded by name, so a row's op without a branch
  // is a test failure (tests/agent-protocol.mjs) instead of a silent pass-through.
  const codexHarness = () => {
    const h = runs && runs.codexHarness;
    if (!h) throw fail('this agent runs Codex on the legacy harness (TERMDECK_CODEX_HARNESS=legacy)', 'NOT_NATIVE');
    return h;
  };
  const codexSpec = () => {
    if (!engineExes.codex) throw fail('engine not permitted: codex', 'BAD_ENGINE');
    return { engine: 'codex', exe: engineExes.codex, env: engineEnv('codex') };
  };
  defineOp('codex', async (m) => {
    const h = codexHarness();
    const payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
    const timeoutMs = Number(m.timeoutMs) > 0 ? Number(m.timeoutMs) : null;
    const call = async (op) => ({ result: await h.op(op, payload, codexSpec(), { timeoutMs }) });
    try {
      if (m.op === 'threads') return await call('threads');
      if (m.op === 'thread') return await call('thread');
      if (m.op === 'turns') return await call('turns');
      if (m.op === 'items') return await call('items');
      if (m.op === 'rename') return await call('rename');
      if (m.op === 'revert') return await call('revert');
      if (m.op === 'archive') return await call('archive');
      if (m.op === 'unarchive') return await call('unarchive');
      if (m.op === 'models') return await call('models');
      if (m.op === 'mcpStatus') return await call('mcpStatus');
      if (m.op === 'skills') return await call('skills');
      if (m.op === 'rateLimits') return await call('rateLimits');
      if (m.op === 'account') return await call('account');
      if (m.op === 'config') return await call('config');
      if (m.op === 'info') return await call('info');
    } catch (e) {
      throw e && e.capRefusal ? e : fail(e.message, e.code || 'CODEX_RPC');
    }
    throw noBranch('codex', m.op);
  }, justMessage);

  // The shared server's news that no run owns, until codexUnwatch or the link goes.
  // Like engineEvents it is this connection's: park() drops it and the master
  // watches again on the next link.
  defineOp('codexWatch', async (m) => {
    const h = codexHarness();
    const prev = codexWatches.get(m.id);
    if (prev) prev();
    codexWatches.set(m.id, h.watch((method, params) => send({ t: 'codexNotification', id: m.id, method, params })));
  });
  defineOp('codexUnwatch', async (m) => {
    const off = codexWatches.get(m.id);
    codexWatches.delete(m.id);
    if (off) off();
  });

  // A success reply, with its bulk bytes carried whichever way the ASKER asked for
  // (feature 06). Handlers return real Buffers in the fields agent-protocol.js
  // declares; this is the only place that knows those Buffers become either one
  // binary ws frame or base64 inside the JSON envelope.
  //
  // Per request, never a mode. `m.bin` is set only by a master that read this
  // agent's `wire` advertisement out of its hello, so during a fleet rollout
  // neither side can assume something the other has not agreed to. An agent that
  // quarantined a release keeps the base64 path forever and stays correct on it,
  // which is what scripts/relay-readpath-check.js asserts by running both arms
  // over the same file and comparing the bytes.
  function sendReply(m, obj) {
    const fields = protocol.byteFields(m.t);
    if (!fields.length) return send(obj);
    if (m.bin && fields.some((f) => Buffer.isBuffer(obj[f]))) return send(protocol.encodeBinaryFrame(obj, fields));
    const out = { ...obj };
    for (const f of fields) if (Buffer.isBuffer(out[f])) out[f] = out[f].toString('base64');
    return send(out);
  }

  async function handle(m) {
    // A frame on the OTHER key is not ours, and must fall straight through.
    // relay.js sends { type: 'welcome' } to EVERY agent version, and that is safe
    // only because a type-only frame has no `t` and so matches nothing here. The
    // same is true of anything either side starts sending on that key later: the
    // silence IS the forward-compatibility channel, and it is the one thing that
    // has never needed a version gate. See TYPE_FRAMES in agent-protocol.js.
    if (!m || typeof m.t !== 'string') return;

    const row = protocol.frame(m.t);

    // A capability this build does not have. Until this arm existed the frame was
    // dropped in silence: the master's promise sat there until transport.js gave up
    // 20 seconds later with AGENT_TIMEOUT, which reads to the person waiting like
    // the product is broken rather than like a machine needing an update. Answered
    // under the SAME `t` the master asked with, because that is the only type name
    // this build can know; an unlisted reply type is rejected by the master's own
    // default arm, so the caller learns at once either way.
    //
    // Only when there is an `id` to answer against: a fire-and-forget frame has
    // nothing to correlate a refusal with, and inventing a reply for one would put
    // an unmatched frame on a channel that has always been quiet.
    if (!row) {
      if (m.id != null) send({ t: m.t, id: m.id, ok: false, error: `agent is out of date (this machine cannot do '${m.t}'). Update the agent`, code: 'AGENT_OUTDATED' });
      return;
    }

    // One shared op check, in place of the four hand-written `unknown op: ${m.op}`
    // replies this used to end in. Those carried no code, so a refusal was
    // indistinguishable from a real failure and reached a user as a row reading
    // "unknown op: usage". A row that declares a defaultOp keeps its fall-through
    // for a frame naming no op; what is refused is a NAMED op this build lacks.
    if (row.ops && !protocol.opAllowed(m.t, m.op)) {
      if (m.id != null) send({ t: row.reply, id: m.id, ok: false, error: `agent is out of date (${m.t} here has no '${m.op}'). Update the agent`, code: 'AGENT_OUTDATED' });
      return;
    }

    // A converted op answers here. What is left in the switch below is what has
    // not been converted yet, and it shrinks: an op moves out of the switch only
    // once it has tests, because converting thirty untested things is gambling.
    const op = ops.get(m.t);
    if (op) {
      let out;
      try {
        engineGate(m);
        updateGate(m);
        out = await op.handler(m);
      } catch (e) {
        const body = e && e.capRefusal
          ? { error: e.message, ...(e.capCode ? { code: e.capCode } : {}), ...(e.capExtra || {}) }
          : (op.onError ? op.onError(e) : { error: e && (e.code || e.message) });
        // WHO hears about a failure is the row's business, not the handler's.
        //
        // 'none' has nobody to tell. The master minted no pending entry for it, so
        // a frame answering one would arrive uncorrelated on a channel that has
        // been quiet since the protocol existed. Logged instead, which is strictly
        // more than the switch did: `caps.handle(m)` is called in agent.js:594
        // with no catch, so an op that threw took the whole agent down with an
        // unhandled rejection. That was reachable, and this is what closes it.
        //
        // 'stream' carries no `ok` at all (the table's own words for the family),
        // so its refusal is the one frame its reader will ever get and it has to
        // look exactly like the frames that reader already handles. The master's
        // fsEvent arm hands it to the watch callback verbatim.
        if (op.family === 'none') return void logSwallowed(m.t, e);
        if (op.family === 'stream') return void send({ t: op.reply, id: m.id, ...body });
        return void send({ t: op.reply, id: m.id, ok: false, ...body });
      }
      // A reply-less op has already said everything it is ever going to say: a
      // stream op over its own id for as long as it lives, a 'none' op nothing at
      // all. There is no terminal frame to stamp, and stamping one would put an
      // unmatched frame on the wire.
      if (op.family === 'none' || op.family === 'stream') return;
      return void sendReply(m, { t: op.reply, id: m.id, ok: true, ...(out || {}) });
    }
  }

  // The connection died. Engine runs keep going (agent/engine-runs.js is module
  // level and outlives this connection); only this connection's subscriptions to
  // them end, and the master resubscribes from the last seq it saw. Watchers close
  // too: the master re-issues them on reconnect (ensureWatches), and a watcher has
  // no state worth keeping.
  function park() {
    for (const off of engineSubs.values()) off();
    engineSubs.clear();
    for (const off of codexWatches.values()) off();
    codexWatches.clear();
    endDownloads();
    for (const w of watchers.values()) try { w.close(); } catch {}
    for (const b of watchBatches.values()) if (b.timer) clearTimeout(b.timer);
    watchers.clear(); watchBatches.clear(); watchPaths.clear();
  }

  // Real shutdown (the self-update exit path): nothing survives this process,
  // so nothing may outlive it — an orphaned engine's live-registry pid
  // view-only-locks its session until it happens to die.
  function destroy() {
    engineSubs.clear();
    for (const off of codexWatches.values()) off();
    codexWatches.clear();
    endDownloads();
    runs.destroyAll();
    for (const w of watchers.values()) try { w.close(); } catch {}
    for (const b of watchBatches.values()) if (b.timer) clearTimeout(b.timer);
    watchers.clear(); watchBatches.clear();
  }

  // "busy" = an engine run is unfinished: a live turn self-update must not cut off.
  // So is a CLI being installed or updated: restarting the agent kills its npm
  // halfway, because the service manager ends the whole process tree.
  const cliBusy = () => !!(installer && typeof installer.busyWith === 'function' && installer.busyWith());
  // `indexPeek`: the dial's catch-up walk, whose { epoch, gen } rides the hello
  // so a master already holding that generation asks nothing (agent.js).
  // `codexNative`: whether Codex turns run on the native harness, which agent.js
  // advertises as the `codexNative` cap (docs/codex-native.md, Cutover).
  // `setDisabledEngines`: the welcome's and the `engines` frame's list (agent.js).
  return { handle, park, destroy, setDisabledEngines, disabledEngines: () => [...offEngines], roots: ROOTS, busy: () => runs.busy() > 0 || cliBusy(), engineRuns: () => runs.list(), engineServers: () => runs.servers(), codexNative: () => !!(runs && runs.codexNative && runs.codexHarness), indexPeek: () => (sessionIndex ? sessionIndex.refresh() : Promise.resolve(null)) };
}

// bgLogPathOk is exported for the same reason `confined` is: it is a security
// boundary, and a boundary that can only be exercised through a live WebSocket
// is a boundary nobody tests. See tests/bg-shell-confinement.mjs.
module.exports = { makeCapabilities, makeConfinement, confined, bgLogPathOk, claudeEffortLevels, ROOTS, ENGINES, resolveEngine, findEngines, antigravityLogin, cliStatus };
