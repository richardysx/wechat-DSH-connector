// dsh.mjs — DeepSeek Harness client over its local HTTP API.
//
// Wire contract (verified live against dsh 0.1.0-rc.6):
//   POST http://127.0.0.1:<port>/api/<method>
//     body:    { type: 'client-request', rpcId, method, payload }
//     headers: Host: 127.0.0.1:<port>   (the /api trust fence requires a
//              loopback Host; the bridge must run on the same machine as dsh)
//   response: { type: 'server-response', rpcId, result: { ok, value | error } }
//   downlink: WebSocket ws://127.0.0.1:<port>/api/events.mux — each message is
//             { type: 'server-request', rpcId, method: 'events.mux', payload: MuxFrame }
//
// Relevant MuxFrame shapes (payload):
//   { type: 'session/event', sessionId, event: SessionEvent }
//     event.type 'assistant/message' -> { data: { message: { content: [{type:'text',text}] } } }
//     event.type 'turn/end'          -> { data: { turn, reason: { kind: 'completed'|'error', error? } } }
//   { type: 'question/requested', sessionId, questions: [{ id, question, options?, multi_select? }] }
//   { type: 'approval/requested', sessionId, approvalId, toolName, callId?, reason? }
// Answerable frames are answered with POST /api/respond carrying a
// client-response that echoes the ENVELOPE rpcId.

// --- session mapping persistence --------------------------------------------

export class DshError extends Error {
  constructor(message, code) { super(message); this.name = 'DshError'; this.code = code; }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export class DshClient {
  constructor({ baseUrl, cwd, rpcTimeoutMs = 20000, turnTimeoutMs = 1800000 } = {}) {
    this.baseUrl = baseUrl || 'http://127.0.0.1:3080';
    this.cwd = cwd || process.cwd();
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.turnTimeoutMs = turnTimeoutMs;
    this._rpcSeq = 0;
    this._ws = null;
    this._wsGeneration = 0;
    this._waiters = new Map(); // sessionId -> { texts, resolve, reject, handlers, timer }
    this._started = false;
    this._muxReady = null;
    this._muxReadyResolve = null;
  }

  /** POST one RPC method; returns the result slot ({ok:true,value}|{ok:false,error}). */
  async rpc(method, payload) {
    const rpcId = `bridge-${++this._rpcSeq}-${Date.now().toString(36)}`;
    const url = new URL(`/api/${method}`, this.baseUrl);
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), this.rpcTimeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: new URL(this.baseUrl).host },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
        signal: controller.signal,
      });
      if (!res.ok) throw new DshError(`HTTP ${res.status} from /api/${method}`, 'http');
      const body = await res.json();
      if (body.type !== 'server-response' || body.rpcId !== rpcId) {
        throw new DshError('malformed server-response envelope', 'protocol');
      }
      return body.result;
    } catch (err) {
      if (err.name === 'AbortError') throw new DshError(`rpc ${method} timed out`, 'timeout');
      throw err;
    } finally {
      clearTimeout(t);
    }
  }

  async healthCheck() {
    const res = await fetch(new URL('/api/session.list', this.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: new URL(this.baseUrl).host },
      body: JSON.stringify({ type: 'client-request', rpcId: `health-${Date.now()}`, method: 'session.list', payload: {} }),
    });
    return res.ok;
  }

  /** Create a session; returns sessionId. Reuses caller-supplied id when given. */
  async createSession(sessionId) {
    const payload = { cwd: this.cwd };
    if (sessionId) payload.sessionId = sessionId;
    const result = await this.rpc('session.create', payload);
    if (!result.ok) throw new DshError(result.error.message || 'session.create failed', result.error.code);
    return result.value.sessionId;
  }

  /** Archive a session (removes it from grouping surfaces, keeps the log). */
  async archiveSession(sessionId) {
    const result = await this.rpc('workspace.archiveSession', { sessionId });
    if (!result.ok) throw new DshError(result.error.message || 'workspace.archiveSession failed', result.error.code);
    return result.value;
  }

  /**
   * Submit text and wait for the turn to finish.
   *
   * handlers: {
   *   onQuestion(rpcId, sessionId, questions, respond)   // respond(value) posts the client-response
   *   onApproval(rpcId, sessionId, approval, respond)
   * }
   *
   * Returns { text, reason } on completion; throws DshError on turn error/timeout.
   */
  async promptAndWait(sessionId, text, { handlers = {} } = {}) {
    this._ensureMux();

    if (this._waiters.has(sessionId)) {
      throw new DshError('session already has an in-flight turn', 'agent-busy');
    }

    const waiter = { texts: [], resolve: null, reject: null, handlers, timer: null };
    this._waiters.set(sessionId, waiter);

    // Wait for the mux downlink to be open so no turn events are missed.
    await this._awaitMux(10000);
    if (this._ws?.readyState !== WebSocket.OPEN) {
      this._waiters.delete(sessionId);
      throw new DshError('mux stream not connected', 'mux-down');
    }

    const settled = new Promise((resolve, reject) => {
      waiter.resolve = resolve;
      waiter.reject = reject;
      waiter.timer = setTimeout(() => {
        if (this._waiters.get(sessionId) === waiter) {
          this._waiters.delete(sessionId);
          reject(new DshError('turn timed out', 'timeout'));
        }
      }, this.turnTimeoutMs);
    });

    try {
      // Register the waiter BEFORE submitting so no mux events are missed.
      // DSH rejects prompts while its agent is still settling after a turn
      // (agent-busy); retry with backoff until it accepts.
      let result;
      for (let attempt = 0; ; attempt++) {
        result = await this.rpc('session.prompt', {
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        });
        if (result.ok) break;
        if (result.error.code === 'agent-busy' && attempt < 30) {
          await sleep(1000);
          continue;
        }
        throw new DshError(result.error.message || 'session.prompt failed', result.error.code);
      }
      return await settled;
    } catch (err) {
      clearTimeout(waiter.timer);
      if (this._waiters.get(sessionId) === waiter) this._waiters.delete(sessionId);
      throw err;
    }
  }

  /** Answer an answerable server-request (question or approval) via POST /api/respond. */
  async respond(rpcId, value) {
    const url = new URL('/api/respond', this.baseUrl);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: new URL(this.baseUrl).host },
      body: JSON.stringify({
        type: 'client-response',
        rpcId,
        result: { ok: true, value },
      }),
    });
    const receipt = await res.json();
    if (!receipt.accepted) throw new DshError(`respond rejected: ${JSON.stringify(receipt)}`, 'respond-rejected');
  }

  // --- mux downlink ----------------------------------------------------------

  _ensureMux() {
    if (this._started) return;
    this._started = true;
    this._muxReady = new Promise((resolve) => { this._muxReadyResolve = resolve; });
    this._connectMux();
  }

  async _awaitMux(timeoutMs) {
    if (!this._muxReady) return;
    await Promise.race([
      this._muxReady,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  _connectMux() {
    const gen = ++this._wsGeneration;
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + '/api/events.mux';
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (err) {
      console.error(`[dsh] WebSocket unavailable: ${err.message}`);
      setTimeout(() => this._connectMux(), 3000);
      return;
    }
    this._ws = ws;
    ws.onopen = () => {
      console.log('[dsh] mux stream connected');
      this._muxReadyResolve?.();
    };
    ws.onmessage = (ev) => {
      let frame;
      try { frame = JSON.parse(ev.data); } catch { return; }
      const payload = frame.payload;
      if (!payload || typeof payload !== 'object') return;
      this._dispatchFrame(frame.rpcId, payload);
    };
    ws.onclose = () => {
      console.warn('[dsh] mux stream closed, reconnecting…');
      if (this._wsGeneration === gen) setTimeout(() => this._connectMux(), 3000);
    };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }

  _dispatchFrame(rpcId, payload) {
    if (payload.type === 'session/event') {
      const waiter = this._waiters.get(payload.sessionId);
      if (!waiter) return;
      const e = payload.event;
      if (e.type === 'assistant/message') {
        const content = e.data?.message?.content ?? [];
        const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (text) waiter.texts.push(text);
      } else if (e.type === 'turn/end') {
        this._waiters.delete(payload.sessionId);
        const reason = e.data?.reason;
        if (reason?.kind === 'completed') {
          waiter.resolve({ text: waiter.texts.join('\n'), reason });
        } else {
          const msg = reason?.error?.message || `turn ended with ${reason?.kind ?? 'unknown'} reason`;
          waiter.reject(new DshError(msg, 'turn-error'));
        }
      }
      return;
    }

    if (payload.type === 'question/requested') {
      const waiter = this._waiters.get(payload.sessionId);
      if (!waiter?.handlers?.onQuestion) return;
      waiter.handlers.onQuestion(
        rpcId,
        payload.sessionId,
        payload.questions,
        (value) => this.respond(rpcId, value),
      );
      return;
    }

    if (payload.type === 'approval/requested') {
      const waiter = this._waiters.get(payload.sessionId);
      if (!waiter?.handlers?.onApproval) return;
      waiter.handlers.onApproval(
        rpcId,
        payload.sessionId,
        {
          approvalId: payload.approvalId,
          toolName: payload.toolName,
          reason: payload.reason,
        },
        (value) => this.respond(rpcId, value),
      );
      return;
    }
  }

  close() {
    this._wsGeneration++;
    try { this._ws?.close(); } catch { /* ignore */ }
  }
}

// --- session mapping persistence --------------------------------------------

/**
 * Maps one WeChat user id to one DSH session id so multi-turn memory works.
 * Operates on a caller-owned shared state object ({sessions: {...}}); the
 * caller persists it (see bridge.mjs saveState) so account and sessions live
 * in one state.json without clobbering each other.
 */
export class SessionMapping {
  constructor(state) {
    if (!state.sessions) state.sessions = {};
    this.state = state;
  }

  get(wechatUserId) { return this.state.sessions[wechatUserId]; }
  set(wechatUserId, dshSessionId) { this.state.sessions[wechatUserId] = dshSessionId; }
  delete(wechatUserId) { delete this.state.sessions[wechatUserId]; }
}
