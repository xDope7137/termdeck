'use strict';

// Feature 04: engine-agnostic git helpers. Everything
// here operates purely on the git state of a session's cwd, so it serves Claude
// and Codex sessions identically (it's just git state in the checkout). server.js
// resolves a session -> cwd, then calls collectDiff() here.
//
// Cloud/agent parity: lib/cloud/machine-host.js would expose the same two routes
// per machine (owner-scoped, confined to the transcript roots) and call straight
// into these functions on the agent host, because the git work must run where the
// checkout actually lives — never on the hub. This local-hub implementation is the
// reference; the agent path re-uses it verbatim.

const { execFile } = require('child_process');

const GIT_TIMEOUT_MS = 20_000;
const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_DIFF_BYTES = 400 * 1024; // cap the payload; the UI shows a "truncated" notice
const MAX_UNTRACKED = 40; // include new-file contents up to this many files
const NULL_DEV = process.platform === 'win32' ? 'NUL' : '/dev/null';

function run(cmd, args, cwd, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: opts.timeout || GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
      // Resolve (never reject): git diff --no-index exits 1 when files differ,
      // which is the normal case — callers inspect .err only when they need to.
      resolve({ err: err || null, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

const git = (cwd, args, opts) => run('git', args, cwd, opts);

async function repoRoot(cwd) {
  const r = await git(cwd, ['rev-parse', '--show-toplevel']);
  return r.err ? null : r.stdout.trim() || null;
}

function emptySummary() {
  return { filesChanged: 0, additions: 0, deletions: 0, files: [], untracked: [] };
}

// `git diff --numstat` lines: "<added>\t<deleted>\t<path>" ("-" for binary files).
function parseNumstat(text) {
  const files = [];
  let additions = 0;
  let deletions = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = /^(\S+)\t(\S+)\t(.+)$/.exec(line);
    if (!m) continue;
    const binary = m[1] === '-' || m[2] === '-';
    const add = binary ? null : parseInt(m[1], 10) || 0;
    const del = binary ? null : parseInt(m[2], 10) || 0;
    if (add) additions += add;
    if (del) deletions += del;
    files.push({ path: m[3], additions: add, deletions: del, binary });
  }
  return { files, additions, deletions };
}

// New (untracked) files never show in `git diff`; synthesize a proper +added
// diff for each via `git diff --no-index` against the null device so the agent's
// brand-new files are reviewable too. Bounded and platform-safe (NUL on Windows).
async function untrackedDiff(root, files) {
  const parts = [];
  for (const f of files.slice(0, MAX_UNTRACKED)) {
    const r = await git(root, ['diff', '--no-index', '--', NULL_DEV, f]);
    if (r.stdout) parts.push(r.stdout.replace(/\s+$/, ''));
  }
  return parts.join('\n');
}

// The session's uncommitted work. Runs `git diff` (unstaged) AND `git diff
// --staged` (staged) per the feature spec, then concatenates them into one
// unified-diff blob; numstat comes from `git diff HEAD` when HEAD exists so the
// file/line counts stay deduped even when a file is both staged and re-edited.
//
// `opts.light` skips every patch (unstaged, staged, untracked) and returns the
// summary alone: what the Files dock needs to badge its rows. The patch of one
// file is then a separate read (`opts.file`, see fileDiff), asked for when that
// file is opened, so a 223-file change set is not regenerated and shipped whole
// on every dock open.
async function collectDiff(cwd, opts = {}) {
  if (opts.file) return fileDiff(cwd, opts.file, opts.from);
  const light = !!opts.light;
  const root = await repoRoot(cwd);
  if (!root) {
    return {
      git: false,
      cwd,
      root: null,
      reason: 'Not a git repository',
      branch: null,
      summary: emptySummary(),
      diff: '',
      truncated: false,
    };
  }

  const [unstagedR, stagedR, untrackedR, branchR, headR] = await Promise.all([
    light ? { stdout: '' } : git(root, ['diff']),
    light ? { stdout: '' } : git(root, ['diff', '--staged']),
    git(root, ['ls-files', '--others', '--exclude-standard']),
    git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(root, ['rev-parse', '--verify', 'HEAD']),
  ]);
  const hasHead = !headR.err;

  const numstatR = hasHead
    ? await git(root, ['diff', 'HEAD', '--numstat'])
    : await git(root, ['diff', '--staged', '--numstat']);
  const base = parseNumstat(numstatR.stdout);

  const untracked = untrackedR.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const untrackedText = untracked.length && !light ? await untrackedDiff(root, untracked) : '';

  let text = [stagedR.stdout, unstagedR.stdout, untrackedText]
    .map((s) => s.replace(/\s+$/, ''))
    .filter(Boolean)
    .join('\n');
  const truncated = Buffer.byteLength(text, 'utf8') > MAX_DIFF_BYTES;
  if (truncated) text = text.slice(0, MAX_DIFF_BYTES);

  const summary = {
    filesChanged: base.files.length + untracked.length,
    additions: base.additions,
    deletions: base.deletions,
    files: base.files,
    untracked,
  };

  return {
    git: true,
    cwd,
    root,
    branch: branchR.err ? null : branchR.stdout.trim() || null,
    summary,
    diff: text,
    truncated,
    light,
  };
}

// One file's patch, in the same staged-then-unstaged-then-untracked order the
// whole diff concatenates them, so the client parses it with the same code.
// `--literal-pathspecs` because the name came off the wire: a file called
// `:(top)x` or `*.js` must mean itself. `from` is a rename's old path; without
// it git shows a staged rename as a bare add.
async function fileDiff(cwd, file, from) {
  const root = await repoRoot(cwd);
  if (!root) return { git: false, cwd, root: null, file, diff: '', truncated: false };
  const specs = ['--', String(file)];
  if (from) specs.push(String(from));
  const g = (args) => git(root, ['--literal-pathspecs', ...args]);
  const [staged, unstaged, others] = await Promise.all([
    g(['diff', '--staged', ...specs]),
    g(['diff', ...specs]),
    g(['ls-files', '--others', '--exclude-standard', '--', String(file)]),
  ]);
  const untrackedText = others.stdout.trim() ? await untrackedDiff(root, [String(file)]) : '';
  let text = [staged.stdout, unstaged.stdout, untrackedText]
    .map((s) => s.replace(/\s+$/, ''))
    .filter(Boolean)
    .join('\n');
  const truncated = Buffer.byteLength(text, 'utf8') > MAX_DIFF_BYTES;
  if (truncated) text = text.slice(0, MAX_DIFF_BYTES);
  return { git: true, cwd, root, file, diff: text, truncated };
}

// WHICH BRANCH is this folder on — the two git calls out of collectDiff above,
// without the diff.
//
// It exists because the answer Termdeck was showing came from somewhere else and
// is wrong in the one place people look for it. Claude Code stamps `gitBranch`
// onto every transcript record, and inside a LINKED WORKTREE that field is the
// parent checkout's branch: verified on this repo's own box, a session whose cwd
// is `.claude/worktrees/iterative-enchanting-raven` — a worktree checked out on
// `worktree-iterative-enchanting-raven` — recorded `gitBranch: "main"` on all 171
// of its records. The header chip read "main" while the dock, which asks git,
// read the real branch one panel over.
//
// A branch chip that says `main` when you are not on main is worse than no chip:
// it is the one fact a customer checks before believing their work is isolated.
// So ask git, in the folder the chat is actually in, and cheaply enough that the
// answer can be fetched on open: no diff, no numstat.
async function readBranch(cwd) {
  const root = await repoRoot(cwd);
  if (!root) return { git: false, cwd, root: null, branch: null };
  const r = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // Detached HEAD answers the literal string "HEAD", which names no branch —
  // null, so the caller shows nothing rather than a chip reading "HEAD".
  const branch = r.err ? null : r.stdout.trim() || null;
  return { git: true, cwd, root, branch: branch === 'HEAD' ? null : branch };
}

// EVERY CHECKOUT of this repo — the main one and every linked worktree — so a new
// chat can be started in one instead of only in the folder that was picked.
//
// `git worktree list --porcelain` rather than a directory scan, and that is the
// point: a worktree is a git fact, not a folder shape. Claude Code's `--worktree`
// happens to put its own at <repo>/.claude/worktrees/<name>, but a customer's
// `git worktree add ../hotfix` is just as real, and a stale `.claude/worktrees/x`
// left behind after `git worktree remove` is not real at all. Only git knows.
//
// Porcelain is a stanza per checkout, blank-line separated, key-value lines:
//   worktree <abs path>          (always first)
//   HEAD <sha>                   (absent on a bare main)
//   branch refs/heads/<name>     OR  detached
//   bare                         (main only, when it is)
//   locked [<reason>]            — Claude locks the ones it makes: the reason
//                                  reads "claude session <name> (pid …)", which
//                                  is how the picker can say a checkout is in use.
//
// The FIRST stanza is always the main working tree; `main` is carried rather than
// inferred by the caller, because "which of these is the project itself" is the
// one thing the list is useless without.
function parseWorktreeList(text) {
  const out = [];
  let cur = null;
  const push = () => { if (cur) out.push(cur); cur = null; };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trimEnd();
    if (!line) { push(); continue; }
    const sp = line.indexOf(' ');
    const key = sp === -1 ? line : line.slice(0, sp);
    const value = sp === -1 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      push();
      cur = { path: value, head: null, branch: null, detached: false, bare: false, locked: false, lockReason: null, main: out.length === 0 };
      continue;
    }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = value || null;
    else if (key === 'branch') cur.branch = value.replace(/^refs\/heads\//, '') || null;
    else if (key === 'detached') cur.detached = true;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'locked') { cur.locked = true; cur.lockReason = value || null; }
  }
  push();
  return out;
}

async function listWorktrees(cwd) {
  const root = await repoRoot(cwd);
  if (!root) return { git: false, cwd, root: null, worktrees: [] };
  const r = await git(root, ['worktree', 'list', '--porcelain']);
  // A git old enough not to know `--porcelain` here (pre-2.7) answers an error
  // rather than nothing. One checkout is the honest answer for that box: the
  // folder it was asked about, and no picker.
  if (r.err) return { git: true, cwd, root, worktrees: [] };
  return { git: true, cwd, root, worktrees: parseWorktreeList(r.stdout) };
}

// A new worktree for a chat whose engine has no worktree feature of its own
// (Antigravity; machine-host.startNew). The SAME artifact Claude Code's
// `--worktree <name>` makes, so everything that already understands those reads
// this one too (lib/project-path.js groups the chat under its repo, the New chat
// page sees it as a checkout): <repo>/.claude/worktrees/<name> on a new branch
// worktree-<name> from HEAD, with /.claude/worktrees/ in .git/info/exclude so
// it never shows in `git status`. Nothing else in the repo changes.
//
// -> { path, branch, root } or throws with a sentence a person can act on.
const WORKTREE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
function worktreeName(name) {
  if (typeof name === 'string' && name.trim()) {
    const n = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 40).replace(/[^a-z0-9]+$/, '');
    if (WORKTREE_NAME_RE.test(n) && !n.includes('..') && !n.endsWith('.lock')) return n;
    throw Object.assign(new Error('That worktree name cannot be used. Use letters, digits, dots and dashes.'), { code: 'BAD_WORKTREE' });
  }
  return `chat-${require('crypto').randomBytes(3).toString('hex')}`;
}

async function addWorktree(cwd, name) {
  const fail = (message, code) => Object.assign(new Error(message), { code });
  const root = await repoRoot(cwd);
  if (!root) throw fail('This folder is not in a git repository, so a worktree cannot be made for it.', 'NOT_GIT');
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.err) throw fail('This repository has no commits yet, so there is nothing to branch a worktree from.', 'NO_COMMITS');
  const n = worktreeName(name);
  const path = require('path');
  const fs = require('fs');
  const dir = path.join(root, '.claude', 'worktrees', n);
  const branch = `worktree-${n}`;
  if (fs.existsSync(dir)) throw fail(`A worktree named ${n} already exists in this repository.`, 'WORKTREE_EXISTS');
  const taken = await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!taken.err) throw fail(`The branch ${branch} already exists in this repository.`, 'WORKTREE_EXISTS');
  const add = await git(root, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
  if (add.err) throw fail(`git could not make the worktree: ${(add.stderr || add.err.message || '').trim().split('\n').pop()}`, 'WORKTREE_FAILED');
  // Keep it out of `git status`, as Claude Code does: the repo's own exclude file,
  // never the tracked .gitignore.
  const common = await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const gitDir = !common.err && common.stdout.trim() ? common.stdout.trim() : path.join(root, '.git');
  try {
    const file = path.join(gitDir, 'info', 'exclude');
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!cur.split(/\r?\n/).some((l) => l.trim() === '/.claude/worktrees/' || l.trim() === '.claude/worktrees/')) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}/.claude/worktrees/\n`);
    }
  } catch { /* status shows the folder; the worktree still works */ }
  return { path: dir, branch, root };
}

// parseNumstat is exported for lib/git-checkpoint.js, which reads the same
// `--numstat` output between two checkpoint commits. ONE parser: a second copy
// would drift on the binary-file `-` case, which is the only interesting one.
module.exports = { collectDiff, repoRoot, readBranch, listWorktrees, parseWorktreeList, addWorktree, worktreeName };
