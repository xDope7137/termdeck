'use strict';

// Antigravity's history, as Termdeck keeps it.
//
// `agy` stores a conversation as a SQLite file of protobuf blobs, which nothing
// outside it can read. So the agent writes its own record of every chat it drives:
// one ACP session/update per line, in the envelope Grok's CLI writes to its
// updates.jsonl. That makes an Antigravity chat a file the rest of the stack already
// knows how to index, watch, page and parse (lib/transcript.js
// parseAntigravityUpdatesText is Grok's scanner with one switch).
//
//   <root>/acp/<sessionId>/updates.jsonl    the journal, append-only
//   <root>/acp/<sessionId>/summary.json     title, cwd, model: Grok's key names
//
// A line:
//
//   {"timestamp": <unix seconds>, "method": "session/update",
//    "params": {"sessionId", "update": {...},
//               "_meta": {"agentTimestampMs", "promptId"?, "totalTokens"?, "contextWindow"?}}}
//
// What agy's live stream does not carry, the writer adds: the user's prompt (agy
// stopped echoing it in 1.5.9), a promptId per turn so a turn's frames fold into
// one bubble, the context occupancy from the last usage_update, and a
// turn_completed line with the usage session/prompt answered with.
//
// A chat made somewhere else (the agy TUI, an editor) has no journal. importReplay
// writes one from a session/load replay.
//
// Used on the machine by agent/engine-runs.js. No process, no socket: files only.

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const GROUP = 'acp';
// How long a streamed chunk may sit in memory. One write per window instead of one
// per token; a reader tailing the file is at most this far behind.
const FLUSH_MS = 25;
// How long a streaming text block may go quiet before what there is of it is
// written (see `held` in openJournal).
const HOLD_MS = 1500;
const JOURNALED = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);
const TERMINAL = new Set(['completed', 'failed', 'error', 'cancelled']);
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function sessionDir(root, sessionId) {
  if (typeof root !== 'string' || !root) throw new Error('antigravity journal: no sessions root');
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) {
    throw new Error('antigravity journal: bad session id');
  }
  return path.join(root, GROUP, sessionId);
}

const updatesFile = (dir) => path.join(dir, 'updates.jsonl');
const summaryFile = (dir) => path.join(dir, 'summary.json');

function readJson(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

function readSummary(root, sessionId) {
  try { return readJson(summaryFile(sessionDir(root, sessionId))); } catch { return null; }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

const iso = (ms) => new Date(ms).toISOString();

// An ISO string or an epoch number (seconds or ms) -> ms, or null.
function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 100_000_000_000 ? v * 1000 : v;
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

// patch: { cwd, title, model, effort, source, listUpdatedAt, updatedAt }. Only the
// keys present are touched; created_at is set once.
function mergeSummary(dir, sessionId, patch, nowMs) {
  const p = patch || {};
  const file = summaryFile(dir);
  const cur = readJson(file) || {};
  const info = cur.info && typeof cur.info === 'object' ? { ...cur.info } : {};
  info.id = sessionId;
  if (typeof p.cwd === 'string' && p.cwd) info.cwd = p.cwd;
  const at = iso(toMs(p.updatedAt) || nowMs);
  const next = { ...cur, info };
  if (typeof p.title === 'string' && p.title.trim()) {
    next.generated_title = p.title.trim();
    next.session_summary = p.title.trim();
  }
  if (!next.created_at) next.created_at = at;
  next.updated_at = at;
  next.last_active_at = at;
  if (typeof p.model === 'string' && p.model) next.current_model_id = p.model;
  if (typeof p.effort === 'string' && p.effort) next.reasoning_effort = p.effort;
  const td = cur.termdeck && typeof cur.termdeck === 'object' ? { ...cur.termdeck } : {};
  if (typeof p.source === 'string' && p.source) td.source = p.source;
  if (!td.source) td.source = 'termdeck';
  if (p.listUpdatedAt != null) td.listUpdatedAt = p.listUpdatedAt;
  next.termdeck = td;
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function envelope(sessionId, update, meta, ms) {
  const _meta = { agentTimestampMs: ms };
  if (meta) {
    if (typeof meta.promptId === 'string' && meta.promptId) _meta.promptId = meta.promptId;
    if (Number.isFinite(meta.totalTokens)) _meta.totalTokens = meta.totalTokens;
    if (Number.isFinite(meta.contextWindow) && meta.contextWindow > 0) _meta.contextWindow = meta.contextWindow;
  }
  return `${JSON.stringify({ timestamp: Math.floor(ms / 1000), method: 'session/update', params: { sessionId, update, _meta } })}\n`;
}

const chunkHasText = (update) => Boolean(update.content && update.content.type === 'text' && typeof update.content.text === 'string' && update.content.text);

// `args` is rawInput again under a second name, on every frame of a call.
function slimTool(update) {
  if (update.rawInput === undefined || update.args === undefined) return update;
  const { args, ...rest } = update;
  return rest;
}

// Journals still holding lines in memory, flushed if the process is going down.
const open = new Set();
let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => { for (const j of open) { try { j.flush(); } catch {} } });
}

function openJournal({ root, sessionId, now = Date.now } = {}) {
  const dir = sessionDir(root, sessionId);
  const updatesPath = updatesFile(dir);
  const summaryPath = summaryFile(dir);
  fs.mkdirSync(dir, { recursive: true });

  let pending = [];
  let timer = null;
  // A write cut short by a crash leaves no newline; the next line must not join it.
  let needNewline = false;
  try {
    const st = fs.statSync(updatesPath);
    if (st.size > 0) {
      const fd = fs.openSync(updatesPath, 'r');
      try {
        const b = Buffer.alloc(1);
        fs.readSync(fd, b, 0, 1, st.size - 1);
        needNewline = b[0] !== 0x0a;
      } finally { fs.closeSync(fd); }
    }
  } catch {}
  // toolCallId -> the rawInput JSON already written for a call in flight. Every
  // frame of a call repeats its whole input (a file write repeats the file), and
  // the parser keeps the first one, so a repeat is dropped.
  const inputs = new Map();

  // An answer streams in as hundreds of chunks. Written one line each, a reader
  // that followed the file as it grew got the answer in as many pieces as it made
  // reads (the parser joins chunks only inside one read) and drew one reply as
  // several blocks. The stream itself reaches the browser as run events, so the
  // file only needs a block once it is whole: chunks of one kind under one prompt
  // are held and written as ONE line when anything else is written, the turn ends,
  // the journal is flushed, or the block has been quiet for HOLD_MS.
  let held = null; // { kind, promptId, text, meta, at }
  let holdTimer = null;
  function writeHeld() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    if (!held) return;
    const h = held;
    held = null;
    pending.push(envelope(sessionId, { sessionUpdate: h.kind, content: { type: 'text', text: h.text } }, h.meta, h.at));
  }
  function writePending() {
    if (!pending.length) return;
    const text = (needNewline ? '\n' : '') + pending.join('');
    pending = [];
    needNewline = false;
    fs.appendFileSync(updatesPath, text);
  }
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    writeHeld();
    writePending();
  }
  const handle = { flush };

  function arm() {
    open.add(handle);
    hookExit();
    if (!timer) {
      // Only what is already whole: a block still streaming stays held.
      timer = setTimeout(() => { timer = null; try { writePending(); } catch {} }, FLUSH_MS);
      if (typeof timer.unref === 'function') timer.unref();
    }
  }
  function queue(line, urgent) {
    writeHeld(); // whatever was streaming ended when this line arrived
    pending.push(line);
    if (urgent) return flush();
    arm();
    return undefined;
  }
  function hold(u, meta) {
    const promptId = (meta && meta.promptId) || null;
    if (held && (held.kind !== u.sessionUpdate || held.promptId !== promptId)) {
      writeHeld();
      arm();
    }
    if (!held) held = { kind: u.sessionUpdate, promptId, text: '', meta, at: now() };
    held.text += u.content.text;
    held.meta = meta;
    open.add(handle);
    hookExit();
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = setTimeout(() => { holdTimer = null; try { flush(); } catch {} }, HOLD_MS);
    if (typeof holdTimer.unref === 'function') holdTimer.unref();
  }

  function summary(patch) {
    return mergeSummary(dir, sessionId, patch, now());
  }

  // The prompt as the reader typed it. agy does not echo it, so this is the only
  // record of it. Written at once: a turn that dies in its first second still
  // shows what was asked.
  //
  // Images ride as one more user_message_chunk each, in ACP's own image block
  // shape, after the text: the transcript parser hangs them on the same message.
  function user(text, { modelId = null, images = [] } = {}) {
    const t = typeof text === 'string' ? text : '';
    const pics = (Array.isArray(images) ? images : []).filter((b) => b && b.type === 'image' && typeof b.data === 'string' && b.data && typeof b.mimeType === 'string');
    if (!t.trim() && !pics.length) return false;
    const at = now();
    const meta = typeof modelId === 'string' && modelId ? { modelId } : null;
    if (t.trim()) {
      const update = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t } };
      if (meta) update._meta = meta;
      queue(envelope(sessionId, update, null, at), true);
    }
    for (const b of pics) {
      const update = { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: b.mimeType, data: b.data } };
      if (meta && !t.trim()) update._meta = meta;
      queue(envelope(sessionId, update, null, at), true);
    }
    try { summary(modelId ? { model: modelId } : {}); } catch {}
    return true;
  }

  // One live session/update. Only what a transcript is made of is kept: text,
  // thoughts and tool frames. Returns whether the frame was journaled.
  function update(u, meta = {}) {
    if (!u || typeof u !== 'object' || !JOURNALED.has(u.sessionUpdate)) return false;
    let out = u;
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      if (!u.toolCallId) return false;
      out = slimTool(u);
      if (out.rawInput !== undefined) {
        let json = null;
        try { json = JSON.stringify(out.rawInput); } catch {}
        if (json !== null && inputs.get(u.toolCallId) === json) {
          const { rawInput, ...rest } = out;
          out = rest;
        } else if (json !== null) {
          inputs.set(u.toolCallId, json);
        }
      }
      if (TERMINAL.has(u.status)) inputs.delete(u.toolCallId);
      else if (inputs.size > 256) inputs.delete(inputs.keys().next().value);
    } else if (!chunkHasText(u)) {
      return false;
    } else {
      hold(u, meta);
      return true;
    }
    queue(envelope(sessionId, out, meta, now()), false);
    return true;
  }

  // The end of a turn, with the usage session/prompt answered with. agy sends no
  // such frame; the parser reads the turn's token counts from this line.
  // totalTokens and contextWindow are the last usage_update's: it lands after the
  // turn's final chunk, so this line is the only one that can carry it.
  function turnCompleted({ promptId = null, stopReason = null, usage = null, totalTokens = null, contextWindow = null } = {}) {
    const u = { sessionUpdate: 'turn_completed' };
    if (promptId) u.prompt_id = promptId;
    if (stopReason) u.stop_reason = stopReason;
    if (usage && typeof usage === 'object') {
      const kept = {};
      for (const k of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'totalTokens']) {
        if (Number.isFinite(usage[k])) kept[k] = usage[k];
      }
      if (Object.keys(kept).length) u.usage = kept;
    }
    inputs.clear();
    queue(envelope(sessionId, u, { promptId, totalTokens, contextWindow }, now()), true);
    try { summary({}); } catch {}
    return true;
  }

  function close() {
    try { flush(); } finally { open.delete(handle); }
    return Promise.resolve();
  }

  // A snapshot of the project taken before a turn (lib/agy-checkpoints.js): the
  // tree to restore from and the repo it belongs to. Written just before the
  // prompt it guards, so the parser can draw the restore marker above it.
  function checkpoint({ checkpointId, tree, root } = {}) {
    if (typeof checkpointId !== 'string' || !checkpointId || typeof tree !== 'string' || !/^[0-9a-f]{40,64}$/.test(tree) || typeof root !== 'string' || !root) return false;
    queue(envelope(sessionId, { sessionUpdate: 'termdeck_checkpoint', checkpointId, tree, root }, null, now()), true);
    return true;
  }

  return { dir, updatesPath, summaryPath, user, update, turnCompleted, summary, checkpoint, flush, close };
}

/* ---------------- import of a chat made outside Termdeck ---------------- */

const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const textOf = (update) => (update && update.content && update.content.type === 'text' && typeof update.content.text === 'string' ? update.content.text : '');

// A frame is an ACP notification, the recorder's {msg} wrapper around one, or a
// bare update.
function updateOf(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const f = frame.msg && typeof frame.msg === 'object' ? frame.msg : frame;
  const u = (f.params && f.params.update) || f.update || (typeof f.sessionUpdate === 'string' ? f : null);
  return u && typeof u.sessionUpdate === 'string' ? u : null;
}

// Turns of a replay or of a journal: { user, promptId, text, toolIds, updates }.
// A turn opens on a user message; frames before the first one form a turn with
// no prompt.
function turnsOf(updates, metaOf = () => null) {
  const turns = [];
  let cur = null;
  let lastWasUser = false;
  for (let i = 0; i < updates.length; i++) {
    const u = updates[i];
    const kind = u.sessionUpdate;
    if (kind === 'user_message_chunk') {
      const t = textOf(u);
      if (!t.trim()) continue;
      // Grok can split one prompt over chunks; agy's replay sends it whole.
      // Chunks with nothing between them are one prompt.
      if (lastWasUser && cur) cur.user += t;
      else { cur = { user: t, promptId: null, text: '', toolIds: new Set(), updates: [] }; turns.push(cur); }
      lastWasUser = true;
      continue;
    }
    if (!JOURNALED.has(kind)) continue;
    lastWasUser = false;
    if (!cur) { cur = { user: null, promptId: null, text: '', toolIds: new Set(), updates: [] }; turns.push(cur); }
    const meta = metaOf(i);
    if (meta && typeof meta.promptId === 'string' && meta.promptId) cur.promptId = meta.promptId;
    if (kind === 'agent_message_chunk') cur.text += textOf(u);
    else if (u.toolCallId) cur.toolIds.add(u.toolCallId);
    cur.updates.push(u);
  }
  return turns;
}

function readJournal(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const updates = [];
  const metas = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const params = rec && rec.params;
    const u = params && params.update;
    if (!u || typeof u.sessionUpdate !== 'string') continue;
    updates.push(u);
    metas.push(params._meta || null);
  }
  return { turns: turnsOf(updates, (i) => metas[i]), endsClean: !text || text.endsWith('\n') };
}

// A turn's frames as journal lines. A replayed tool_call already holds its ending
// (status, output, diff), so it is written the way a live call arrives: the call,
// then its terminal update.
function turnLines(sessionId, turn, promptId, ms, { withUser = true, only = null } = {}) {
  const lines = [];
  if (withUser && turn.user != null) {
    lines.push(envelope(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: turn.user } }, null, ms));
  }
  for (const u0 of only || turn.updates) {
    const u = slimTool(u0);
    const meta = { promptId };
    if (u.sessionUpdate === 'tool_call' && TERMINAL.has(u.status)) {
      const { status, rawOutput, content, ...call } = u;
      lines.push(envelope(sessionId, { ...call, status: 'in_progress' }, meta, ms));
      const end = { sessionUpdate: 'tool_call_update', toolCallId: u.toolCallId, status };
      for (const k of ['name', 'kind', 'title', 'locations']) if (u[k] !== undefined) end[k] = u[k];
      if (rawOutput !== undefined) end.rawOutput = rawOutput;
      if (content !== undefined) end.content = content;
      lines.push(envelope(sessionId, end, meta, ms));
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update' || chunkHasText(u)) {
      lines.push(envelope(sessionId, u, meta, ms));
    }
  }
  return lines;
}

// frames: what session/load sent before it answered. listed: the session's row
// from session/list ({ title, cwd, updatedAt }).
//
//   new        no journal yet: the whole replay is written
//   appended   the journal's prompts are the replay's first prompts: only what
//              the journal lacks is added, so a byte cursor on it stays valid
//   replaced   the two disagree (a rewind, a compaction, a fork): rewritten
//   unchanged  the journal already holds everything the replay does
//
// Imported lines are stamped with listed.updatedAt: a replay carries no times.
function importReplay({ root, sessionId, frames, listed = {}, now = Date.now } = {}) {
  const dir = sessionDir(root, sessionId);
  const file = updatesFile(dir);
  const updates = (Array.isArray(frames) ? frames : []).map(updateOf).filter(Boolean);
  const replay = turnsOf(updates);
  const prompts = replay.filter((t) => t.user != null).length;
  const ms = toMs(listed && listed.updatedAt) || now();
  fs.mkdirSync(dir, { recursive: true });

  const have = readJournal(file);
  const existing = have ? have.turns : [];
  let written;

  const sameUser = (a, b) => (a.user == null ? b.user == null : b.user != null && squash(a.user) === squash(b.user));
  const isPrefix = existing.length <= replay.length && existing.every((t, i) => sameUser(t, replay[i]));

  if (!existing.length) {
    const lines = [];
    for (const t of replay) lines.push(...turnLines(sessionId, t, randomUUID(), ms));
    if (lines.length) {
      writeAtomic(file, lines.join(''));
      written = 'new';
    } else {
      written = 'unchanged';
    }
  } else if (isPrefix) {
    const lines = [];
    // The last turn both hold: the journal may have stopped short of its end (a
    // run that died, or work another client did after it).
    const li = existing.length - 1;
    const mine = existing[li];
    const theirs = replay[li];
    const missing = theirs.updates.filter((u) => u.toolCallId && !mine.toolIds.has(u.toolCallId));
    const tail = theirs.text.length > mine.text.length && theirs.text.startsWith(mine.text) ? theirs.text.slice(mine.text.length) : '';
    if (missing.length || tail.trim()) {
      const only = [...missing];
      if (tail.trim()) only.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tail } });
      lines.push(...turnLines(sessionId, theirs, mine.promptId || randomUUID(), ms, { withUser: false, only }));
    }
    for (const t of replay.slice(existing.length)) lines.push(...turnLines(sessionId, t, randomUUID(), ms));
    if (lines.length) {
      fs.appendFileSync(file, (have.endsClean ? '' : '\n') + lines.join(''));
      written = 'appended';
    } else {
      written = 'unchanged';
    }
  } else if (replay.length < existing.length && replay.every((t, i) => sameUser(t, existing[i]))) {
    // The journal knows more than the replay (a prompt agy has not stored yet).
    // Nothing here is worth destroying a timed, metered record for.
    written = 'unchanged';
  } else {
    const lines = [];
    for (const t of replay) lines.push(...turnLines(sessionId, t, randomUUID(), ms));
    writeAtomic(file, lines.join(''));
    written = 'replaced';
  }

  const prev = readJson(summaryFile(dir));
  const patch = { listUpdatedAt: (listed && listed.updatedAt) || null };
  if (listed && typeof listed.title === 'string') patch.title = listed.title;
  if (listed && typeof listed.cwd === 'string') patch.cwd = listed.cwd;
  if (!prev || !prev.termdeck || !prev.termdeck.source) patch.source = 'import';
  // The row's time is the chat's own, not the moment it was imported.
  if (written !== 'unchanged' || !prev) patch.updatedAt = ms;
  else if (prev.updated_at) patch.updatedAt = prev.updated_at;
  mergeSummary(dir, sessionId, patch, now());

  return { written, turns: prompts };
}

module.exports = { GROUP, FLUSH_MS, HOLD_MS, sessionDir, readSummary, openJournal, importReplay };
