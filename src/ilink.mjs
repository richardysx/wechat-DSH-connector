// ilink.mjs — Tencent official WeChat Bot API (iLink protocol) client.
//
// Protocol facts verified against the official plugin source
// (@tencent-weixin/openclaw-weixin 2.4.6, published by Tencent on npm):
//   - Fixed API base: https://ilinkai.weixin.qq.com
//   - Login: POST ilink/bot/get_bot_qrcode?bot_type=3 {local_token_list} →
//            GET ilink/bot/get_qrcode_status?qrcode=… (long-poll)
//   - Inbound: POST ilink/bot/getupdates (long-poll, Telegram-getUpdates style)
//   - Outbound: POST ilink/bot/sendmessage (must echo context_token)
//   - Headers: AuthorizationType: ilink_bot_token, X-WECHAT-UIN (base64 of a
//     random uint32), iLink-App-Id, iLink-App-ClientVersion, Bearer token
//   - Every POST body carries base_info {channel_version, bot_agent}
//   - errcode/ret -14 = stale token → re-login required
//
// We implement only what the bridge needs: login, text/voice-text inbound,
// text outbound, typing indicator, notify start/stop. Media upload/download
// (AES-128-ECB CDN) is deliberately out of scope for v1.

import crypto from 'node:crypto';
import readline from 'node:readline';

const CHANNEL_VERSION = '2.4.6'; // wire channel_version of our client build
const ILINK_APP_ID = 'bot';      // the official app id used by the Tencent plugin
const ILINK_APP_CLIENT_VERSION = 132102; // 2.4.6 -> (2<<16)|(4<<8)|6

// Long-poll timeouts, same as the official plugin.
const QR_POLL_TIMEOUT_MS = 35_000;
const GET_UPDATES_TIMEOUT_MS = 35_000;
const API_TIMEOUT_MS = 15_000;

const QR_STATUSES = new Set([
  'wait', 'scaned', 'confirmed', 'expired',
  'scaned_but_redirect', 'need_verifycode', 'verify_code_blocked', 'binded_redirect',
]);

export class ILinkError extends Error {
  constructor(message, { ret, errcode, errmsg } = {}) {
    super(message);
    this.name = 'ILinkError';
    this.ret = ret;
    this.errcode = errcode;
    this.errmsg = errmsg;
  }
  get staleToken() {
    return this.errcode === -14 || this.ret === -14;
  }
}

// --- low-level transport ---------------------------------------------------

function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf-8').toString('base64');
}

function buildCommonHeaders() {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
  };
}

function buildAuthHeaders(token) {
  const h = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    ...buildCommonHeaders(),
  };
  if (token) h.Authorization = `Bearer ${token.trim()}`;
  return h;
}

export function buildBaseInfo(botAgent) {
  return { channel_version: CHANNEL_VERSION, bot_agent: botAgent || 'DSH-WeChat-Bridge/1.0.0' };
}

async function fetchWithTimeout(url, options, timeoutMs, label) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const raw = await res.text();
    if (!res.ok) throw new ILinkError(`${label} HTTP ${res.status}: ${raw.slice(0, 300)}`);
    return raw;
  } catch (err) {
    if (err.name === 'AbortError') {
      const e = new ILinkError(`${label}: timeout after ${timeoutMs}ms`);
      e.timeout = true;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}

async function apiPost(baseUrl, endpoint, body, { token, timeoutMs = API_TIMEOUT_MS, label = endpoint } = {}) {
  const url = new URL(endpoint, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  const raw = await fetchWithTimeout(
    url.toString(),
    { method: 'POST', headers: buildAuthHeaders(token), body: JSON.stringify(body) },
    timeoutMs,
    label,
  );
  let json;
  try { json = JSON.parse(raw); } catch { throw new ILinkError(`${label}: non-JSON response`); }
  return json;
}

async function apiGet(baseUrl, endpoint, { token, timeoutMs = API_TIMEOUT_MS, label = endpoint } = {}) {
  const url = new URL(endpoint, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  const raw = await fetchWithTimeout(
    url.toString(),
    { method: 'GET', headers: buildCommonHeaders() },
    timeoutMs,
    label,
  );
  try { return JSON.parse(raw); } catch { throw new ILinkError(`${label}: non-JSON response`); }
}

// --- login -----------------------------------------------------------------

function promptFromStdin(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

/**
 * Full QR login flow.
 * Returns { token, baseurl, ilinkUserId, ilinkBotId } on success.
 * options: { apiBaseUrl, botType, botAgent, localTokenList, onQr, printQr }
 */
export async function login({ apiBaseUrl, botType = '3', botAgent, localTokenList = [], onQr } = {}) {
  let baseUrl = apiBaseUrl || 'https://ilinkai.weixin.qq.com';

  // Refresh the QR until the user actually scans (QRs expire quickly, ~1-2 min).
  for (let attempt = 0; attempt < 60; attempt++) {
    // 1) fetch QR
    const qr = await apiPost(
      baseUrl,
      `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
      { local_token_list: localTokenList },
      { label: 'get_bot_qrcode' },
    );
    const qrcode = qr.qrcode;
    const qrcodeUrl = qr.qrcode_img_content;
    if (!qrcode || !qrcodeUrl) throw new ILinkError('get_bot_qrcode: missing qrcode fields');

    console.log('\n===== 微信扫码登录 =====');
    console.log(`二维码链接: ${qrcodeUrl}`);
    if (onQr) await onQr(qrcodeUrl);
    console.log('请用手机微信扫描上方二维码（若终端未渲染，复制链接到手机打开）\n');

    // 2) poll status
    let verifyCode;
    for (let poll = 0; poll < 600; poll++) {
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
      if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;

      let status;
      try {
        status = await apiGet(baseUrl, endpoint, { timeoutMs: QR_POLL_TIMEOUT_MS, label: 'get_qrcode_status' });
      } catch (err) {
        if (err.timeout) { status = { status: 'wait' }; } // long-poll timeout = keep waiting
        else { console.warn(`[login] status poll error, retrying: ${err.message}`); status = { status: 'wait' }; }
      }

      const s = status.status;
      if (!QR_STATUSES.has(s)) { status = { status: 'wait' }; }

      switch (s) {
        case 'wait':
          if (poll % 12 === 0) console.log(`[login] 等待扫码…（二维码已刷新 ${attempt} 次）`);
          break;
        case 'scaned':
          if (poll % 2 === 0) console.log('· 已扫码，等待确认…');
          break;
        case 'need_verifycode':
          if (!verifyCode) {
            verifyCode = await promptFromStdin('手机端显示了配对码，请输入: ');
            console.log(`将携带配对码继续轮询: ${verifyCode}`);
          }
          break;
        case 'scaned_but_redirect':
          if (status.redirect_host) {
            console.log(`[login] 重定向到 ${status.redirect_host}`);
            baseUrl = status.redirect_host;
            // restart the whole QR fetch on the new host
            attempt = -1;
            break;
          }
          break;
        case 'confirmed': {
          const token = status.bot_token;
          const botBaseUrl = status.baseurl || baseUrl;
          if (!token) throw new ILinkError('login confirmed but no bot_token');
          console.log('\n✅ 登录成功！');
          return {
            token,
            baseurl: botBaseUrl,
            ilinkUserId: status.ilink_user_id,
            ilinkBotId: status.ilink_bot_id,
          };
        }
        case 'expired':
          console.warn('[login] 二维码已过期，重新获取…');
          break;
        case 'binded_redirect':
          throw new ILinkError('该微信已绑定其他 bot，无法重复绑定（binded_redirect）');
        case 'verify_code_blocked':
          throw new ILinkError('配对码校验被限制（verify_code_blocked）');
        default:
          break;
      }

      if (s === 'expired') break; // outer loop fetches a fresh QR
      if (attempt === -1) break;  // redirected → refetch QR on new host
      await sleep(1200);
    }
  }
  throw new ILinkError('登录超时：未能完成扫码确认');
}

// --- long-poll inbound ------------------------------------------------------

/**
 * One getUpdates long-poll. On client-side timeout returns { ret: 0, msgs: [] }
 * (normal for long-poll); the caller retries immediately.
 */
export async function getUpdates(baseUrl, token, getUpdatesBuf, botAgent, { timeoutMs = GET_UPDATES_TIMEOUT_MS } = {}) {
  try {
    const resp = await apiPost(
      baseUrl,
      'ilink/bot/getupdates',
      { get_updates_buf: getUpdatesBuf || '', base_info: buildBaseInfo(botAgent) },
      { token, timeoutMs, label: 'getUpdates' },
    );
    return resp;
  } catch (err) {
    if (err.timeout) return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
    throw err;
  }
}

// --- outbound ----------------------------------------------------------------

export async function sendMessage(baseUrl, token, msg, botAgent) {
  const resp = await apiPost(
    baseUrl,
    'ilink/bot/sendmessage',
    { msg, base_info: buildBaseInfo(botAgent) },
    { token, label: 'sendMessage' },
  );
  if (resp.ret && resp.ret !== 0) {
    throw new ILinkError(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? '(none)'}`, resp);
  }
}

/** Send a finished text message to a user; context_token must echo the inbound one. */
export function sendText(baseUrl, token, toUserId, contextToken, text, botAgent) {
  const clientId = `dsh-wechat-bridge:${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  return sendMessage(baseUrl, token, {
    from_user_id: '',
    to_user_id: toUserId,
    client_id: clientId,          // required for delivery/ack (mirrors official plugin)
    message_type: 2,              // BOT
    message_state: 2,             // FINISH
    context_token: contextToken,
    item_list: [{ type: 1, text_item: { text } }],
  }, botAgent);
}

/** Fetch the typing ticket for a conversation. */
export async function getTypingTicket(baseUrl, token, ilinkUserId, contextToken, botAgent) {
  const resp = await apiPost(
    baseUrl,
    'ilink/bot/getconfig',
    { ilink_user_id: ilinkUserId, context_token: contextToken, base_info: buildBaseInfo(botAgent) },
    { token, label: 'getConfig' },
  );
  return resp.typing_ticket;
}

/** status: 1 = typing, 2 = cancel typing. */
export async function sendTyping(baseUrl, token, ilinkUserId, typingTicket, status, botAgent) {
  await apiPost(
    baseUrl,
    'ilink/bot/sendtyping',
    { ilink_user_id: ilinkUserId, typing_ticket: typingTicket, status, base_info: buildBaseInfo(botAgent) },
    { token, label: 'sendTyping' },
  );
}

export async function notifyStart(baseUrl, token, botAgent) {
  try {
    await apiPost(baseUrl, 'ilink/bot/msg/notifystart', { base_info: buildBaseInfo(botAgent) }, { token, label: 'notifyStart' });
  } catch (err) {
    console.warn(`[ilink] notifyStart failed (non-fatal): ${err.message}`);
  }
}

export async function notifyStop(baseUrl, token, botAgent) {
  try {
    await apiPost(baseUrl, 'ilink/bot/msg/notifystop', { base_info: buildBaseInfo(botAgent) }, { token, label: 'notifyStop' });
  } catch (err) {
    console.warn(`[ilink] notifyStop failed (non-fatal): ${err.message}`);
  }
}

// --- helpers -----------------------------------------------------------------

/** Extract inbound text from a WeixinMessage (text item or voice-to-text). */
export function extractInboundText(msg) {
  const items = msg.item_list ?? [];
  const parts = [];
  for (const item of items) {
    if (item.type === 1 && item.text_item?.text) parts.push(item.text_item.text);
    else if (item.type === 3 && item.voice_item?.text) parts.push(`[语音转文字] ${item.voice_item.text}`);
  }
  return parts.join('\n').trim();
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
