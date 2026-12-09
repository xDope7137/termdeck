'use strict';

// Antigravity checkpoints: "put this prompt's files back to how they were before
// it ran", the restore Claude chats get from the CLI's own file history.
//
// agy keeps no file history Termdeck can read, and it does its file writes
// itself: offered ACP's fs/write_text_file it never calls it (measured on agy
// 1.5.26, 2026-12-08), so there is no write to back up on its way past. What is
// left is a snapshot of the project taken before each turn, and git can take one
// without touching anything the person owns:
//
//   snapshot  a throwaway index (a copy of the repo's own, so unchanged files cost
//             a stat), `git add -A` into it, `git write-tree`. The tree holds the
//             working copy as it was, untracked files included and ignored ones
//             left out. No commit, no ref, no stash entry, no change to the real
//             index: the tree is a loose object git prunes on its own schedule
//             (two weeks by default), after which its restore says so.
//   restore   only the files agy edited from that turn on (the journal's edit tool
//             calls, which name their paths): each one is written back from the
//             tree. A file that was not there yet is left in place and named, as
//             the Claude restore does ("restore does not delete files"). Nothing
//             else in the folder is touched.
//
// The checkpoint is a line in the chat's journal (lib/antigravity-journal.js
// checkpoint()), so the transcript can draw the marker above the prompt and the
// restore can find the tree with nothing but the journal in hand.
//
// Shipped to agents by name (AGENT_FILES in master.js): siblings in lib/ only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SNAPSHOT_TIMEOUT_MS = 15_000;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILES = 500;

function git(args, { cwd, env = null, timeout = SNAPSHOT_TIMEOUT_MS, encoding = 'utf8', input = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, env: env || process.env, timeout, encoding, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stderr: String(stderr || '') }));
      resolve(stdout);
    });
    if (input != null) child.stdin.end(input);
  });
}

// The repo root and git dir for a folder, or null when it is not in a work tree.
async function repoOf(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  try {
    const out = await git(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--is-inside-work-tree'], { cwd, timeout: 5000 });
    const [root, gitDir, inside] = out.split(/\r?\n/);
    if (inside !== 'true' || !root || !gitDir) return null;
    return { root: path.resolve(root), gitDir: path.resolve(gitDir) };
  } catch {
    return null;
  }
}

// cwd -> { tree, root } or null (not a repo, git missing, or too slow). Never
// throws: a turn without a checkpoint is still a turn.
async function snapshot(cwd) {
  const repo = await repoOf(cwd);
  if (!repo) return null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'termdeck-agy-ckpt-'));
  const index = path.join(tmpDir, 'index');
  try {
    try { fs.copyFileSync(path.join(repo.gitDir, 'index'), index); } catch { /* a fresh repo has none */ }
    const env = { ...process.env, GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' };
    await git(['add', '-A', '--', '.'], { cwd: repo.root, env });
    const tree = (await git(['write-tree'], { cwd: repo.root, env })).trim();
    return SHA_RE.test(tree) ? { tree, root: repo.root } : null;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// The journal's lines, parsed, oldest first.
function journalRecords(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn last line */ }
  }
  return out;
}

// The paths an edit tool call names: ACP locations, a diff's path, agy's own
// argument names. Absolute paths only; agy writes them that way.
function editPaths(u) {
  const out = [];
  const add = (p) => { if (typeof p === 'string' && path.isAbsolute(p)) out.push(path.normalize(p)); };
  if (Array.isArray(u.locations)) for (const l of u.locations) add(l && l.path);
  if (Array.isArray(u.content)) for (const c of u.content) if (c && c.type === 'diff') add(c.path);
  const raw = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : null;
  if (raw) { add(raw.Path); add(raw.TargetFile); add(raw.path); add(raw.file_path); }
  return out;
}

// What a checkpoint covers: its tree, and every file an edit touched after it.
// Edits after a LATER checkpoint still count: restoring to an earlier point undoes
// the turns that came after it too, the way the Claude restore does.
function resolve(records, checkpointId) {
  let found = null;
  const editIds = new Set();
  const files = new Set();
  for (const rec of records) {
    const u = rec && rec.params && rec.params.update;
    if (!u) continue;
    if (u.sessionUpdate === 'termdeck_checkpoint') {
      if (!found && u.checkpointId === checkpointId) found = { tree: u.tree, root: u.root, at: rec.timestamp || null };
      continue;
    }
    if (!found) continue;
    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') continue;
    if (u.kind === 'edit' && u.toolCallId) editIds.add(u.toolCallId);
    if (u.kind === 'edit' || (u.toolCallId && editIds.has(u.toolCallId))) for (const p of editPaths(u)) files.add(p);
  }
  if (!found || !SHA_RE.test(found.tree || '') || typeof found.root !== 'string') return null;
  return { ...found, files: [...files].slice(0, MAX_FILES) };
}

const inside = (root, p) => {
  const rel = path.relative(root, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

// Put the files back, in the shape the Claude restore answers with (the SPA's
// confirm reads it): { restored: [{ relPath, path }], skipped: [{ relPath, path,
// reason }] }. dryRun says what would happen and writes nothing.
async function restore(journalText, checkpointId, { dryRun = false } = {}) {
  if (typeof checkpointId !== 'string' || !UUID_RE.test(checkpointId)) return { error: 'bad checkpoint id' };
  const ck = resolve(journalRecords(journalText), checkpointId);
  if (!ck) return { error: 'checkpoint not found in this chat' };
  const repo = await repoOf(ck.root);
  if (!repo || repo.root !== path.resolve(ck.root)) return { error: 'the project folder is no longer a git repository' };
  try {
    await git(['cat-file', '-e', `${ck.tree}^{tree}`], { cwd: repo.root, timeout: 5000 });
  } catch {
    return { error: 'this checkpoint has been cleaned up by git and can no longer be restored' };
  }
  const restored = [];
  const skipped = [];
  for (const abs of ck.files) {
    const relPath = path.relative(repo.root, abs).split(path.sep).join('/');
    if (!inside(repo.root, abs)) { skipped.push({ relPath: abs, path: abs, reason: 'outside the project' }); continue; }
    let entry = '';
    try { entry = (await git(['ls-tree', ck.tree, '--', relPath], { cwd: repo.root, timeout: 5000 })).trim(); } catch { entry = ''; }
    if (!entry) { skipped.push({ relPath, path: abs, reason: 'created by this turn' }); continue; }
    const [meta] = entry.split('\t');
    const [mode, type, sha] = meta.split(' ');
    if (type !== 'blob' || mode === '120000') { skipped.push({ relPath, path: abs, reason: 'not a plain file' }); continue; }
    if (!dryRun) {
      try {
        const bytes = await git(['cat-file', 'blob', sha], { cwd: repo.root, timeout: 15000, encoding: 'buffer' });
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, bytes);
        if (mode === '100755') { try { fs.chmodSync(abs, 0o755); } catch {} }
      } catch (e) {
        skipped.push({ relPath, path: abs, reason: e.code || 'could not write' });
        continue;
      }
    }
    restored.push({ relPath, path: abs });
  }
  return { restored, skipped, dryRun: !!dryRun };
}

module.exports = { snapshot, restore, resolve, journalRecords, editPaths, repoOf };
