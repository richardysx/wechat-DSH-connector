// bridge.mjs — WeChat ⇄ DeepSeek Harness bridge.
//
// Follows the exact architecture of OpenClaw's official WeChat channel
// (@tencent-weixin/openclaw-weixin): a standalone client of Tencent's official
// iLink Bot API (https://ilinkai.weixin.qq.com) replaces the OpenClaw plugin,
// and the DSH local HTTP API (dsh --profile web) replaces the OpenClaw agent.
//
//   WeChat user ⇄ ilinkai.weixin.qq.com (Tencent) ⇄ this bridge ⇄ dsh HTTP API
//
// Run:  node src/bridge.mjs          (login on first run / reuse saved token)
//       node src/bridge.mjs --login  (force a fresh QR login)
//
// DSH must be running on the same machine:  dsh --profile web --port 3080

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import * as ilink from './ilink.mjs';
import { DshClient, DshError, SessionMapping } from './dsh.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// --- config & state -----------------------------------------------------------

function loadConfig() {
  const configPath = path.join(__dirname, '..', 'config.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

function loadState(stateFile) {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf-8')); } catch { return {}; }
}

function saveState(stateFile, state) {
  fs.mkdirSync(path.dirname(path.resolve(stateFile)), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

// --- helpers -------------------------------------------------------------------

function cleanMarkdown(text) {
  return text
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '')      // code fence open
    .replace(/```/g, '')                        // code fence close
    .replace(/`([^`]+)`/g, '$1')                // inline code
    .replace(/^#{1,6}\s+/gm, '')                // headings
    .replace(/\*\*([^*]+)\*\*/g, '$1')          // bold
    .replace(/\*([^*]+)\*/g, '$1')              // italic
    .replace(/~~([^~]+)~~/g, '$1')              // strikethrough
    .replace(/^[-*+]\s+/gm, '· ')               // list bullets
    .replace(/^\s*>\s?/gm, '')                  // blockquote
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')    // links -> text
    .replace(/\n{3,}/g, '\n\n');
}

function splitReply(text, chunkSize) {
  if (!text) return [];
  const chunks = [];
  let rest = text;
  while (rest.length > chunkSize) {
    let cut = rest.lastIndexOf('\n', chunkSize);
    if (cut <= 0) cut = rest.lastIndexOf('。', chunkSize);
    if (cut <= 0) cut = rest.lastIndexOf('，', chunkSize);
    if (cut <= 0) cut = chunkSize;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest.trim());
  return chunks;
}

// --- main ---------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const forceLogin = args.includes('--login');

  const config = loadConfig();
  const dshCfg = config.dsh;
  const wxCfg = config.wechat;
  const behavior = config.behavior;
  const stateFile = path.resolve(__dirname, '..', config.paths.stateFile);
  const state = loadState(stateFile);

  // 1) DSH must be up on this machine (the /api trust fence requires loopback).
  const dsh = new DshClient({
    baseUrl: dshCfg.baseUrl,
    cwd: dshCfg.cwd,
    rpcTimeoutMs: dshCfg.rpcTimeoutMs,
    turnTimeoutMs: dshCfg.turnTimeoutMs,
  });
  console.log(`[bridge] checking DSH at ${dshCfg.baseUrl} …`);
  let dshUp = false;
  for (let i = 0; i < 10 && !dshUp; i++) {
    try { dshUp = await dsh.healthCheck(); } catch { await ilink.sleep(2000); }
  }
  if (!dshUp) {
    console.error(`[bridge] DSH is not reachable at ${dshCfg.baseUrl}.`);
    console.error(`Start it first:  dsh --profile web --port ${new URL(dshCfg.baseUrl).port || 3080}`);
    process.exit(1);
  }
  console.log('[bridge] DSH reachable ✓');

  const mapping = new SessionMapping(state);
  if (!state.sessions) state.sessions = {};

  // 2) WeChat login (reuse token unless forced).
  let account = state.account;
  if (!account || forceLogin) {
    const localTokenList = account?.token ? [account.token] : [];
    const result = await ilink.login({
      apiBaseUrl: wxCfg.apiBaseUrl,
      botType: wxCfg.botType,
      botAgent: wxCfg.botAgent,
      localTokenList,
      onQr: async (qrUrl) => {
        // 1) write a proper PNG the user can scan (terminal ASCII QR is fragile)
        try {
          const qrcode = require('qrcode');
          const pngPath = path.join(__dirname, '..', 'login-qr.png');
          await qrcode.toFile(pngPath, qrUrl, { width: 480, margin: 2 });
          console.log(`[bridge] 二维码图片已生成: ${pngPath}`);
          fs.writeFileSync(path.join(__dirname, '..', 'login-url.txt'), qrUrl);
        } catch (err) {
          console.warn(`[bridge] QR png generation failed: ${err.message}`);
        }
        // 2) fallback: terminal render
        try {
          const qrcodeTerminal = require('qrcode-terminal');
          qrcodeTerminal.generate(qrUrl, { small: true });
        } catch { /* qrcode-terminal optional; URL already printed */ }
      },
    });
    account = {
      token: result.token,
      baseurl: result.baseurl,
      ilinkUserId: result.ilinkUserId,
      ilinkBotId: result.ilinkBotId,
      loggedInAt: Date.now(),
    };
    state.account = account;
    saveState(stateFile, state);
    try { fs.rmSync(path.join(__dirname, '..', 'login-qr.png'), { force: true }); fs.rmSync(path.join(__dirname, '..', 'login-url.txt'), { force: true }); } catch { /* ignore */ }
  } else {
    console.log(`[bridge] reusing saved WeChat login (bot ${account.ilinkBotId ?? '?'})`);
  }

  const { baseurl, token } = account;
  await ilink.notifyStart(baseurl, token, wxCfg.botAgent);

  // 3) per-user bookkeeping
  /** wechatUserId -> { busy: bool, queue: string[], pendingInteraction: {...}|null } */
  const users = new Map();
  const userOf = (id) => {
    if (!users.has(id)) users.set(id, { busy: false, queue: [], pendingInteraction: null });
    return users.get(id);
  };

  async function sendToUser(toUserId, contextToken, text) {
    if (!text) return;
    const clean = cleanMarkdown(text);
    const chunks = splitReply(clean, behavior.replyChunkSize);
    console.log(`[bridge] >> ${toUserId}: ${chunks.length} chunk(s), head="${chunks[0]?.slice(0, 60)}"`);
    for (const chunk of chunks) {
      try {
        await ilink.sendText(baseurl, token, toUserId, contextToken, chunk, wxCfg.botAgent);
        console.log(`[bridge] >> sent ${chunk.length} chars to ${toUserId}`);
      } catch (err) {
        console.error(`[bridge] >> send FAILED (${chunk.length} chars): ${err.message}`);
        throw err;
      }
      await ilink.sleep(150); // pacing between chunks
    }
  }

  async function sendTypingTo(toUserId, contextToken, status) {
    if (!behavior.typing) return;
    try {
      const ticket = await ilink.getTypingTicket(baseurl, token, toUserId, contextToken, wxCfg.botAgent);
      if (ticket) await ilink.sendTyping(baseurl, token, toUserId, ticket, status, wxCfg.botAgent);
    } catch (err) {
      if (!err.staleToken) console.warn(`[bridge] typing failed: ${err.message}`);
    }
  }

  // 4) one full DSH turn for a user, forwarding questions/approvals to WeChat.
  async function runTurn(toUserId, contextToken, text) {
    const u = userOf(toUserId);
    u.busy = true;
    let dshSessionId = mapping.get(toUserId);
    try {
      if (!dshSessionId) {
        dshSessionId = await dsh.createSession();
        mapping.set(toUserId, dshSessionId);
        saveState(stateFile, state); // persist the mapping so restarts keep memory
        console.log(`[bridge] new DSH session ${dshSessionId} for ${toUserId}`);
      }

      await sendTypingTo(toUserId, contextToken, 1);

      const handlers = {
        onQuestion: async (rpcId, sessionId, questions, respond) => {
          const lines = questions.map((q, i) => {
            const opts = (q.options ?? []).map((o, j) => `${j + 1}. ${o.label}`).join('  ');
            return `${i + 1}) ${q.header ? `[${q.header}] ` : ''}${q.question}${opts ? `\n   选项: ${opts}` : ''}`;
          });
          const answer = await askUserOnWeChat(toUserId, contextToken, `❓ 需要你确认:\n${lines.join('\n')}\n(回复选项序号/文字即可)`);
          const answers = questions.map((q, idx) => parseAnswer(q, answer, idx));
          await respond({ sessionId, answer: { answers } });
        },
        onApproval: async (rpcId, sessionId, approval, respond) => {
          if (behavior.approvalMode === 'auto-approve') {
            await respond({ sessionId, approvalId: approval.approvalId, outcome: 'allowed-once' });
            return;
          }
          if (behavior.approvalMode === 'auto-reject') {
            await respond({ sessionId, approvalId: approval.approvalId, outcome: 'rejected' });
            return;
          }
          const a = await askUserOnWeChat(
            toUserId, contextToken,
            `🔐 工具「${approval.toolName}」请求授权${approval.reason ? `（原因: ${approval.reason}）` : ''}\n回复「批准」允许这一次，回复「拒绝」拒绝。`,
          );
          const allow = /^(批准|允许|同意|好的|是|可以|y|yes|1)$/i.test(a.trim());
          await respond({ sessionId, approvalId: approval.approvalId, outcome: allow ? 'allowed-once' : 'rejected' });
        },
      };

      const { text: replyText, reason } = await dsh.promptAndWait(dshSessionId, text, { handlers });
      console.log(`[bridge] turn done for ${toUserId}: ${reason.kind}`);
      await sendToUser(toUserId, contextToken, replyText);
    } catch (err) {
      console.error(`[bridge] turn error for ${toUserId}:`, err.message);
      const msg = err instanceof DshError && err.code === 'timeout'
        ? '⏱️ 处理超时了，请稍后重试。'
        : `⚠️ 出错了: ${err.message}`;
      try { await sendToUser(toUserId, contextToken, msg); } catch { /* offline */ }
    } finally {
      u.busy = false;
      try { await sendTypingTo(toUserId, contextToken, 2); } catch { /* ignore */ }
      const next = u.queue.shift();
      if (next) runTurn(next.toUserId, next.contextToken, next.text); // chain queued work
    }
  }

  /**
   * Ask the user on WeChat and wait for their next inbound message.
   * Inbound messages while an interaction is pending route here, not to DSH.
   */
  function askUserOnWeChat(toUserId, contextToken, prompt) {
    const u = userOf(toUserId);
    return new Promise((resolve) => {
      u.pendingInteraction = {
        contextToken,
        resolve,
        timer: setTimeout(() => {
          if (u.pendingInteraction?.resolve === resolve) {
            u.pendingInteraction = null;
            resolve('');
          }
        }, 10 * 60 * 1000), // 10 min to answer
      };
      sendToUser(toUserId, contextToken, prompt).catch(() => {});
    });
  }

  function parseAnswer(question, raw) {
    if (!raw || !raw.trim()) return { id: question.id, selected: [] }; // skipped
    const parts = raw.split(/[、，,;；\s]+/).map((s) => s.trim()).filter(Boolean);
    const labels = (question.options ?? []).map((o) => o.label);
    const selected = [];
    const customParts = [];
    for (const p of parts) {
      const num = /^\d+$/.test(p) ? Number(p) - 1 : -1;
      const byLabel = labels.find((l) => l === p);
      if (num >= 0 && num < labels.length) selected.push(labels[num]);
      else if (byLabel) selected.push(byLabel);
      else customParts.push(p);
    }
    if (question.multiSelect !== true) {
      // single-select: either one selected label, or custom text — never both
      if (selected.length > 0) return { id: question.id, selected: selected.slice(0, 1) };
      if (customParts.length > 0) return { id: question.id, selected: [], custom: customParts.join(' ') };
      return { id: question.id, selected: [] };
    }
    return {
      id: question.id,
      selected,
      ...(customParts.length ? { custom: customParts.join(', ') } : {}),
    };
  }

  // 5) commands
  async function handleCommand(toUserId, contextToken, cmd) {
    switch (cmd) {
      case '/help':
        await sendToUser(toUserId, contextToken,
          '可用指令:\n/help 帮助\n/new 开启新对话(清空记忆)\n/status 查看当前会话状态\n直接发消息即可和 DSH 对话。');
        break;
      case '/new': {
        const sid = mapping.get(toUserId);
        if (sid) {
          mapping.delete(toUserId);
          saveState(stateFile, state);
          try { await dsh.archiveSession(sid); } catch (e) { console.warn(`[bridge] archive old session failed: ${e.message}`); }
          await sendToUser(toUserId, contextToken, '✅ 已开启新会话，记忆已清空。');
        } else {
          await sendToUser(toUserId, contextToken, '当前没有旧会话，直接发消息即可。');
        }
        break;
      }
      case '/status': {
        const s = mapping.get(toUserId) ? '有' : '无';
        await sendToUser(toUserId, contextToken,
          `DSH: ${dshCfg.baseUrl}\n工作目录: ${dshCfg.cwd}\n当前会话: ${s ? mapping.get(toUserId) : '未创建'}\n微信Bot: ${account.ilinkBotId ?? '?'}`);
        break;
      }
      default:
        await sendToUser(toUserId, contextToken, `未知指令 ${cmd}，发送 /help 查看可用指令。`);
    }
  }

  // 6) inbound pump
  console.log('[bridge] starting long-poll pump…');
  let getUpdatesBuf = '';
  let consecutiveFailures = 0;

  while (true) {
    let resp;
    try {
      resp = await ilink.getUpdates(baseurl, token, getUpdatesBuf, wxCfg.botAgent, {});
    } catch (err) {
      consecutiveFailures++;
      console.error(`[bridge] getUpdates error (${consecutiveFailures}): ${err.message}`);
      if (err.staleToken) {
        console.error('[bridge] WeChat token expired (-14), re-login required…');
        state.account = null;
        saveState(stateFile, state);
        process.exit(2); // let a supervisor (systemd/pm2/docker restart) re-login
      }
      if (consecutiveFailures >= 5) { console.error('[bridge] too many failures, backing off 30s'); await ilink.sleep(30000); consecutiveFailures = 0; }
      else await ilink.sleep(3000);
      continue;
    }

    consecutiveFailures = 0;

    if (resp.ret !== undefined && resp.ret !== 0 || resp.errcode !== undefined && resp.errcode !== 0) {
      console.error(`[bridge] getUpdates api error ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg}`);
      if (resp.errcode === -14 || resp.ret === -14) {
        console.error('[bridge] token stale (-14), re-login required…');
        state.account = null;
        saveState(stateFile, state);
        process.exit(2);
      }
      await ilink.sleep(5000);
      continue;
    }

    if (resp.get_updates_buf && resp.get_updates_buf !== getUpdatesBuf) {
      getUpdatesBuf = resp.get_updates_buf;
      console.log(`[bridge] sync cursor updated (${getUpdatesBuf.length} bytes)`);
    }

    for (const msg of resp.msgs ?? []) {
      const fromUserId = msg.from_user_id;
      if (!fromUserId) continue;
      if (behavior.ignoreGroupMessages && msg.group_id) {
        console.log(`[bridge] ignoring group message (group ${msg.group_id})`);
        continue;
      }
      if (msg.message_type !== 1) continue; // only USER messages
      const allowedUserIds = behavior.allowedUserIds ?? [];
      if (allowedUserIds.length > 0 && !allowedUserIds.includes(fromUserId)) {
        console.log(`[bridge] ignoring message from non-allowed user ${fromUserId}`);
        continue;
      }

      const text = ilink.extractInboundText(msg);
      if (!text) {
        console.log('[bridge] inbound message without text, ignored');
        continue;
      }
      console.log(`[bridge] << ${fromUserId}: ${text.slice(0, 80)}`);

      const u = userOf(fromUserId);
      if (u.pendingInteraction) {
        // this message answers a pending question/approval
        const { resolve, contextToken, timer } = u.pendingInteraction;
        u.pendingInteraction = null;
        clearTimeout(timer);
        resolve(text);
        continue;
      }

      if (text.startsWith('/')) {
        await handleCommand(fromUserId, msg.context_token, text.trim());
        continue;
      }

      if (u.busy) {
        u.queue.push({ toUserId: fromUserId, text, contextToken: msg.context_token });
        await sendToUser(fromUserId, msg.context_token, '⏳ 上一轮还在处理中，已排队，稍后回复。');
        continue;
      }

      runTurn(fromUserId, msg.context_token, text); // async; pump continues
    }
  }
}

// graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n[bridge] shutting down…');
  try {
    const config = loadConfig();
    const stateFile = path.resolve(__dirname, '..', config.paths.stateFile);
    const state = loadState(stateFile);
    if (state.account) {
      await ilink.notifyStop(state.account.baseurl, state.account.token, config.wechat.botAgent);
    }
  } catch { /* ignore */ }
  process.exit(0);
});

main().catch((err) => {
  console.error('[bridge] fatal:', err);
  process.exit(1);
});
