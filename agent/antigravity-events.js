'use strict';

// Antigravity's half of the engine adapter: `agy acp` (the Agent Client Protocol,
// JSON-RPC 2.0 over stdio) in, engine events out (lib/engine-events.js). Pure, like
// lib/grok-events.js: no process, no timer, no socket, no file.
//
// One translator follows ONE TURN of one chat. Each chat has its own `agy acp` child
// (agent/engine-runs.js), so every frame the driver hands over is this chat's.
//
// Protocol facts, recorded against agy 1.5.22 (2026-12-02):
//
//  - Streaming frames are session/update notifications. They carry no turn id, no
//    timestamp and no echo of the prompt, so the driver mints the turn id and passes
//    it to prompting(); `turn:<id>` is the same key the journal gets
//    (lib/antigravity-journal.js), which is how a live bubble settles into the block
//    the disk parser builds.
//  - usage_update {used, size} is the context occupancy and the window. The prompt's
//    own result carries the turn's token sums, where inputTokens EXCLUDES the cached
//    part (4441 + 14881 cached + 164 out = 19486 total), so the two are added here:
//    downstream, input means everything the model read.
//  - session/request_permission (agent -> client, string id) is the approval:
//    {toolCall:{toolCallId, kind, title, rawInput, content?}, options:[{optionId, kind}]}.
//    Only an OFFERED optionId is ever sent back; with none to pick the reply is
//    `cancelled`.
//  - A second session/prompt while a turn runs steers it: the first request resolves
//    at once with end_turn and the newest request carries the real ending. The driver
//    says which resolution is which (promptResolved's `superseded`).
//  - A model or executor failure is not a protocol error. It arrives as answer text
//    that starts "⚠ agent executor error:" followed by an ordinary end_turn, so a
//    turn that ends on that text is reported as failed with it.
//
// The driver calls:
//
//   bound(sessionId, { cwd, transcriptPath, window })  the chat is open on the child
//   prompting(turnId)                                  session/prompt went out
//   steered(turnId)                                    a mid-turn prompt went out
//   notification(msg)                                  one frame -> { events }
//   request(method, params, rpcId)                     one server request -> { events, writes }
//   answer(requestId, decision)                        the master's decision -> { events, writes }
//   promptResolved(result, { superseded })             session/prompt came back
//   abort() / fail(message, detail) / exit({ code, error })
//
// Whether an approval is allowed by the chat's mode, a policy or a person is the
// master's call (lib/cloud/agent-antigravity-runner.js); every one is raised here.

const transcript = require('./transcript');

const TERMINAL = new Set(['completed', 'failed', 'error', 'cancelled']);
const EXECUTOR_ERROR = /^\s*⚠\s*agent executor error:\s*/;

// The one naming rule the disk parser uses too (lib/transcript.js agyToolParts). The
// fallback only serves an agent that pulled this file a beat before that one.
function toolParts(update) {
  if (typeof transcript.agyToolParts === 'function') return transcript.agyToolParts(update);
  const u = update || {};
  const raw = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {};
  if (u.kind === 'execute') return { name: 'Bash', input: { command: raw.CommandLine || raw.command || u.title || '' } };
  return { name: u.name || u.title || 'tool', input: raw };
}

// A real optionId from the ones agy offered, or null (the reply is then cancelled).
// scope 'session' prefers the *_always variant when one is offered.
function pickOption(options, wantAllow, scope) {
  const list = Array.isArray(options) ? options : [];
  const prefix = wantAllow ? 'allow_' : 'reject_';
  const preferred = scope === 'session' ? `${prefix}always` : `${prefix}once`;
  return list.find((o) => o && o.kind === preferred) || list.find((o) => o && typeof o.kind === 'string' && o.kind.startsWith(prefix)) || null;
}

function permissionReply(options, rpcId, decision) {
  const d = decision || {};
  const opt = d.cancelled || d.timedOut ? null : pickOption(options, d.behavior === 'allow', d.scope);
  const outcome = opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' };
  return { jsonrpc: '2.0', id: rpcId, result: { outcome } };
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const chunkText = (content) => (content && content.type === 'text' && typeof content.text === 'string' ? content.text : '');

// The prompt result's usage in the shape the rest of Termdeck counts in: input is
// everything read, cached included. Null when the result carried none.
function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const fresh = num(u.inputTokens);
  const cached = num(u.cachedReadTokens);
  const written = num(u.cachedWriteTokens);
  const out = {};
  if (fresh != null || cached != null) out.inputTokens = (fresh || 0) + (cached || 0) + (written || 0);
  if (num(u.outputTokens) != null) out.outputTokens = u.outputTokens;
  if (cached != null) out.cachedReadTokens = cached;
  if (written != null) out.cachedWriteTokens = written;
  if (num(u.thoughtTokens) != null) out.thoughtTokens = u.thoughtTokens;
  if (num(u.totalTokens) != null) out.totalTokens = u.totalTokens;
  return Object.keys(out).length ? out : null;
}

function addUsage(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (num(out[k]) || 0) + v;
  return out;
}

// Google's error text is long (a quota failure quotes its whole status detail). The
// person gets the part that says what happened; the rest stays in the transcript.
function executorMessage(text) {
  const body = String(text || '').replace(EXECUTOR_ERROR, '').trim();
  const first = body.split(/\n\s*\n|\nPlease retry|, Status:/)[0].replace(/\s+/g, ' ').trim();
  const short = first.length > 600 ? `${first.slice(0, 600)}...` : first;
  return short ? `Antigravity could not finish the turn: ${short}` : 'Antigravity could not finish the turn';
}

function createAntigravityTranslator({ sessionId = null } = {}) {
  let sid = sessionId;
  let turnId = null;
  let messageId = null;
  let started = false;
  let ended = false;
  let aborted = false;
  let usage = null;           // the turn's token sums, every prompt request of it added up
  let contextTokens = null;   // usage_update.used
  let contextWindow = null;   // usage_update.size, or the driver's catalogue value
  let sentContext = null;
  let stopReason = null;
  let blocks = [];            // this message's blocks: { index, kind, toolName, text, stopped }
  let answerText = '';        // text since the last tool call or steer, for the executor-error check
  const toolBlocks = new Map(); // toolCallId -> { block, messageId, finished }
  const pending = new Map();  // requestId -> { options, rpcId }

  const out = (events = [], writes = [], extra = {}) => ({ events, writes, ended: false, ...extra });

  function openMessage(events) {
    if (messageId) return;
    messageId = turnId ? `turn:${turnId}` : `turn:pending:${sid || 'new'}`;
    events.push({ type: 'message.started', messageId });
  }

  function stopBlock(events, b, inMessage = messageId) {
    if (!b || b.stopped) return;
    b.stopped = true;
    events.push({ type: 'block.stopped', messageId: inMessage, blockIndex: b.index });
  }

  function closeMessage(events) {
    if (!messageId) return;
    for (const b of blocks) stopBlock(events, b);
    events.push({ type: 'message.stopped', messageId });
    messageId = null;
    blocks = [];
  }

  function delta(events, block, text) {
    if (!text) return;
    block.text += text;
    const ev = { type: 'block.delta', messageId, blockIndex: block.index, kind: block.kind, delta: text };
    if (block.toolName) ev.toolName = block.toolName;
    events.push(ev);
  }

  // Consecutive chunks of one kind grow one block, the live twin of the disk
  // parser's merge. Anything else arriving closes the open one.
  function pushText(events, kind, text) {
    if (!text) return;
    openMessage(events);
    const last = blocks[blocks.length - 1];
    if (last && last.kind === kind && !last.toolName && !last.stopped) return delta(events, last, text);
    stopBlock(events, last);
    const block = { index: blocks.length, kind, toolName: null, text: '', stopped: false };
    blocks.push(block);
    return delta(events, block, text);
  }

  function toolCall(events, update) {
    const id = update.toolCallId;
    if (!id) return null;
    openMessage(events);
    stopBlock(events, blocks[blocks.length - 1]);
    const parts = toolParts(update);
    const toolName = parts.name || 'tool';
    const block = { index: blocks.length, kind: 'tool_use', toolName, text: '', stopped: false };
    blocks.push(block);
    const entry = { block, messageId, finished: false };
    toolBlocks.set(id, entry);
    const preview = (typeof update.title === 'string' && update.title) || transcript.inputPreview(toolName, parts.input || {});
    delta(events, block, preview);
    const ev = { type: 'tool.started', toolCallId: String(id), toolName };
    if (parts.input && typeof parts.input === 'object' && Object.keys(parts.input).length) ev.input = parts.input;
    if (preview) ev.preview = preview;
    events.push(ev);
    // The call arrives whole in this one frame, and the journal writes its row at
    // once. The streamed block is therefore finished HERE, not when the tool ends:
    // a block still open while its row is already in the transcript is never taken
    // down by it, and stayed as a second row for as long as the call waited (an
    // approval, a slow command) and after a denied one.
    stopBlock(events, block);
    answerText = '';
    return entry;
  }

  function toolStatus(events, id, update) {
    const entry = toolBlocks.get(id);
    const status = typeof update.status === 'string' ? update.status : '';
    if (!entry || entry.finished || !TERMINAL.has(status)) return;
    entry.finished = true;
    stopBlock(events, entry.block, entry.messageId);
    const code = update.rawOutput && num(update.rawOutput.exit_code);
    events.push({ type: 'tool.finished', toolCallId: String(id), ok: status === 'completed' && !(code != null && code !== 0) });
  }

  function usageEvent(final) {
    const u = usage || {};
    const ev = { type: 'usage' };
    const put = (k, v) => { if (v != null) ev[k] = v; };
    put('inputTokens', num(u.inputTokens));
    put('outputTokens', num(u.outputTokens));
    put('cacheReadTokens', num(u.cachedReadTokens));
    put('cacheWriteTokens', num(u.cachedWriteTokens));
    put('contextTokens', contextTokens);
    put('contextWindow', contextWindow);
    return Object.keys(ev).length > 1 || final ? (Object.keys(ev).length > 1 ? ev : null) : null;
  }

  function settleAll(events, writes, outcome) {
    for (const [requestId, p] of pending) {
      writes.push(permissionReply(p.options, p.rpcId, { cancelled: true }));
      events.push({ type: 'approval.resolved', requestId, outcome });
    }
    pending.clear();
  }

  const executorError = () => (EXECUTOR_ERROR.test(answerText) ? executorMessage(answerText) : null);

  function finish(events, writes, status, error) {
    if (ended) return;
    ended = true;
    settleAll(events, writes, 'run-ended');
    const last = status === 'ok' ? blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('\n').trim() : '';
    closeMessage(events);
    const u = usageEvent(true);
    if (u) events.push(u);
    const fin = { type: 'run.finished', status };
    if (status === 'error') fin.error = error || 'Antigravity turn failed';
    if (last) fin.lastMessage = last;
    const detail = {};
    if (turnId) detail.turnId = turnId;
    if (stopReason) detail.stopReason = stopReason;
    if (Object.keys(detail).length) fin.detail = detail;
    events.push(fin);
  }

  function bound(id, { cwd = null, transcriptPath = null, window = null } = {}) {
    sid = id;
    if (num(window) != null) contextWindow = window;
    const ev = { type: 'session.bound', sessionId: id };
    if (cwd) ev.cwd = cwd;
    if (transcriptPath) ev.transcriptPath = transcriptPath;
    return out([ev]);
  }

  function prompting(id = null) {
    if (started || ended) return out();
    started = true;
    if (id) turnId = String(id);
    return out([{ type: 'run.status', status: 'running' }]);
  }

  // A mid-turn prompt went out. What the agent says from here answers both messages,
  // and on disk it sits after the new user message, so it opens a new bubble under
  // the new id. The run itself carries on: same approvals, same tools in flight.
  function steered(id) {
    if (!started || ended) return out();
    const events = [];
    closeMessage(events);
    if (id) turnId = String(id);
    answerText = '';
    return out(events);
  }

  function notification(msg) {
    const events = [];
    const params = msg && msg.params;
    const update = params && params.update;
    if (!update || typeof update.sessionUpdate !== 'string') return out();
    // The context meter moves outside turns too (session/load reports it), and the
    // next turn's first usage event should already be right.
    if (update.sessionUpdate === 'usage_update') {
      if (num(update.used) != null) contextTokens = update.used;
      if (num(update.size) != null && update.size > 0) contextWindow = update.size;
    }
    // Nothing before prompting() is this turn: session/load answers by replaying the
    // chat's earlier turns as these same frames.
    if (ended || !started) return out();
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const t = chunkText(update.content);
        answerText += t;
        pushText(events, 'text', t);
        break;
      }
      case 'agent_thought_chunk':
        pushText(events, 'thinking', chunkText(update.content));
        break;
      case 'tool_call': {
        const id = update.toolCallId;
        if (!id) break;
        if (!toolBlocks.has(id)) toolCall(events, update);
        toolStatus(events, id, update); // a replayed call arrives already finished
        break;
      }
      case 'tool_call_update': {
        const id = update.toolCallId;
        if (!id) break;
        // An update with no tool_call seen this turn gets a stub, so its status lands.
        if (!toolBlocks.has(id)) toolCall(events, update);
        toolStatus(events, id, update);
        break;
      }
      default:
        break; // usage_update (read above), session_info_update, config and mode updates
    }
    if (contextTokens != null && contextTokens !== sentContext) {
      sentContext = contextTokens;
      const u = usageEvent(false);
      if (u) events.push(u);
    }
    return out(events);
  }

  function request(method, params = {}, rpcId) {
    if (method !== 'session/request_permission') {
      // fs and terminal were declared off at initialize; anything else arriving as a
      // request is refused rather than left hanging the agent's wait.
      return out([], [{ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Termdeck does not handle ${method}` } }]);
    }
    const options = Array.isArray(params.options) ? params.options : [];
    if (ended || !started) return out([], [permissionReply(options, rpcId, { cancelled: true })]);
    const tc = params.toolCall || {};
    const parts = toolParts(tc);
    const requestId = `agy-${rpcId}`;
    pending.set(requestId, { options, rpcId });
    const ev = {
      type: 'approval.requested',
      requestId,
      toolName: parts.name || 'tool',
      input: parts.input && typeof parts.input === 'object' ? parts.input : {},
    };
    if (tc.title) ev.preview = String(tc.title);
    const entry = tc.toolCallId ? toolBlocks.get(tc.toolCallId) : null;
    if (tc.toolCallId) ev.toolUseId = String(tc.toolCallId);
    if (entry && entry.messageId) ev.anchor = { messageId: entry.messageId, blockIndex: entry.block.index };
    return out([ev, { type: 'run.status', status: 'awaiting-permission' }]);
  }

  function answer(requestId, decision) {
    const p = pending.get(requestId);
    if (!p) return out(); // already settled: a second copy of an answer is harmless
    pending.delete(requestId);
    const d = decision || {};
    const outcome = d.timedOut ? 'timeout' : d.cancelled ? 'cancelled' : d.behavior === 'allow' ? 'allow' : 'deny';
    const events = [{ type: 'approval.resolved', requestId, outcome }];
    if (!pending.size && !ended) events.push({ type: 'run.status', status: 'running' });
    return out(events, [permissionReply(p.options, p.rpcId, d)]);
  }

  // session/prompt came back. `superseded` is a request a later prompt (a steer) took
  // over: agy resolves it at once with end_turn while the turn carries on, so only
  // its token counts are kept. Otherwise this is the end of the turn. `journal` is
  // what the driver writes as the turn's closing line.
  function promptResolved(result, { superseded = false } = {}) {
    const events = [];
    const writes = [];
    if (ended) return out([], [], { ended: true });
    usage = addUsage(usage, normalizeUsage(result && result.usage));
    if (superseded) return out();
    const reason = (result && result.stopReason) || null;
    stopReason = reason;
    const failed = executorError();
    let status = 'error';
    let error = null;
    if (aborted || reason === 'cancelled') status = 'aborted';
    else if (reason === 'end_turn' && !failed) status = 'ok';
    else if (failed) error = failed;
    else if (reason === 'refusal') error = 'Antigravity declined this request';
    else if (reason === 'max_tokens') error = 'Antigravity stopped: the answer hit the output limit';
    else if (reason === 'max_turn_requests') error = 'Antigravity stopped: the turn hit its step limit';
    else error = `Antigravity turn ended with stopReason=${reason || 'unknown'}`;
    finish(events, writes, status, error);
    return out(events, writes, { ended: true, journal: { stopReason: reason || (status === 'aborted' ? 'cancelled' : 'error'), usage } });
  }

  function abort() {
    aborted = true;
  }

  function fail(message, detail = null) {
    const events = [];
    const writes = [];
    if (!ended) {
      finish(events, writes, aborted ? 'aborted' : 'error', message);
      const fin = events[events.length - 1];
      if (detail) fin.detail = { ...(fin.detail || {}), ...detail };
    }
    return out(events, writes, { ended: true, journal: { stopReason: aborted ? 'cancelled' : 'error', usage } });
  }

  function exit({ code = null, error = null } = {}) {
    const r = fail(error || `agy acp exited${code != null ? ` (code ${code})` : ''}`);
    r.writes = []; // nobody is left to read these replies
    return r;
  }

  return {
    bound,
    prompting,
    steered,
    notification,
    request,
    answer,
    promptResolved,
    abort,
    fail,
    exit,
    get sessionId() { return sid; },
    get turnId() { return turnId; },
    get started() { return started; },
    get ended() { return ended; },
    get contextTokens() { return contextTokens; },
    get contextWindow() { return contextWindow; },
    pendingApprovals: () => pending.size,
  };
}

module.exports = { createAntigravityTranslator, pickOption, permissionReply, normalizeUsage, executorMessage, EXECUTOR_ERROR };
