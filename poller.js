// 手表 AI 短连接轮询器 —— 跑在 GitHub Actions 上
// 每次执行：连 IM → 拉未读 → 用 AI 回复 → 记录 syncKey → 断开
// Secrets：IM_CONFIG_JSON（设备凭证）、CLOUDFLARE_CONFIG_JSON（主力 AI）、ZHIPU_KEY（兜底 AI）
const fs = require('fs');
const https = require('https');
const path = require('path');
const { execFileSync } = require('child_process');
const { ImClient } = require('./lib/im');

const USER_IM_ID = 211719271;          // 手表端（唯一要服务的对象）
const STATE_FILE = path.join(__dirname, 'state.json');
const PROMPT_FILE = path.join(__dirname, 'sys_prompt.txt');
const REPLY_WINDOW_MIN = 6;            // 至少 6 分钟前才回，避免和云主机实时桥接抢答
const MAX_AGE_MIN = 90;                // 超过 90 分钟的不再回，避免把积压的旧消息逐条回复
const COLLECT_MS = 16000;              // 连上后收集消息的时长
const MAX_REPLY = 3;                   // 单次最多回几条，防止刷屏
const FORCE_MINUTES = 60;   // /切换 后云端强制接管多久（和本地暂停时长保持一致）              // /切换 后云端强制接管多久
const AUTO_TAKEOVER = false;  // 2026-12-22 用户确认 GitHub 只做“通报”，不自动接管聊天；仅手动强制接管(state.forceCloudUntil)时才连 IM 回话
const OFFLINE_FIRST_MIN = 15;  // 掉线满 15 分钟：第一次通报（说清最后心跳时间和断了多久）
const OFFLINE_LEVEL2_MIN = 120; // 掉线满 2 小时：第二次通报（换一种更严肃的说法）
const OFFLINE_LEVEL3_MIN = 720; // 掉线满 12 小时：第三次通报（可能真故障）

// —— 和云主机桥接完全同源的人设，外加云端通道的能力边界补充 ——
let sysPrompt = '你是手表上的AI智能体。用户是六年级男生，叫六七，六九班，喜欢软硬件折腾。';
try {
  sysPrompt = fs.readFileSync(PROMPT_FILE, 'utf8');
} catch (e) {
  console.log('读人设文件失败，用简版', e.message);
}
sysPrompt += '\n【云端通道补充】你现在跑在云端，只能发纯文字。发视频、点歌、画图、查电脑进程、开关软件这些你都做不到，有人问就直接说现在做不到，别编、别装作做了。';

// —— 斜杠命令 ——
const SWITCH_RE = /^[\/／]\s*(切换|切到云端|云端|switch|cloud)\s*$/i;
const BACK_RE = /^[\/／]\s*(切回|切回本地|本地|back|local)\s*$/i;
const HELP_RE = /^[\/／]\s*(help|帮助|命令)\s*$/i;

function log(...a) { console.log(new Date().toISOString(), ...a); }

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; }
}
function saveState(o) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(o, null, 2)); } catch (e) { log('state 写入失败', e.message); }
}

function postJson(host, p, headers, obj, timeout = 30000) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(obj));
    const req = https.request({
      host, path: p, method: 'POST', timeout,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': body.length }, headers || {}),
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          const t = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          if (t) resolve({ text: clean(String(t)) });
          else resolve({ err: (j && j.error && (j.error.message || j.error.code)) || ('http ' + res.statusCode) });
        } catch (e) { resolve({ err: 'parse http ' + res.statusCode }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ err: 'timeout' }); });
    req.on('error', (e) => resolve({ err: e.code || e.message }));
    req.write(body);
    req.end();
  });
}

function clean(t) {
  let s = String(t)
    .replace(/^[\s\S]*?<\/[^>]*think[^>]*>/i, '')
    .replace(/<\/?[^>]*think[^>]*>/gi, '')
    .replace(/\*\*/g, '').replace(/`/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/g, '')
    .replace(/([^。！？!?\n]{4,40}[。！？!?])(?:\s*\1)+/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s;
}

function readJsonEnv(name) {
  try { return JSON.parse(process.env[name] || '{}') || {}; } catch (e) { return {}; }
}

async function askAI(text) {
  // 手表发来的 /ds 是通道前缀，不是问题的一部分。
  const question = String(text || '').replace(/^[\/／]\s*(?:ds|DS)\s*/, '').trim() || String(text || '').trim();
  const messages = [
    { role: 'system', content: sysPrompt },
    { role: 'user', content: question },
  ];

  // 1) Cloudflare Workers AI —— 美国节点，GitHub runner 访问快
  const cf = readJsonEnv('CLOUDFLARE_CONFIG_JSON');
  if (cf.accountId && cf.apiToken) {
    const p = `/client/v4/accounts/${encodeURIComponent(cf.accountId)}/ai/v1/chat/completions`;
    const r = await postJson('api.cloudflare.com', p,
      { Authorization: 'Bearer ' + String(cf.apiToken) },
      { model: cf.model || '@cf/zai-org/glm-4.7-flash', messages, max_tokens: 400, temperature: 0.5, stream: false, chat_template_kwargs: { enable_thinking: false } },
      32000);
    if (r.text) return { via: 'cloudflare', text: r.text };
    log('Cloudflare 失败', r.err || '');
    if (cf.model8) {
      const r8 = await postJson('api.cloudflare.com', p,
        { Authorization: 'Bearer ' + String(cf.apiToken) },
        { model: cf.model8, messages, max_tokens: 400, temperature: 0.5, stream: false },
        32000);
      if (r8.text) return { via: 'cloudflare8', text: r8.text };
      log('Cloudflare 备用模型失败', r8.err || '');
    }
  }

  // 2) 智谱兜底
  const zkey = (process.env.ZHIPU_KEY || '').trim();
  if (zkey) {
    for (const model of ['glm-4.7-flash', 'glm-4-flash']) {
      const r = await postJson('open.bigmodel.cn', '/api/paas/v4/chat/completions',
        { Authorization: 'Bearer ' + zkey },
        { model, messages, max_tokens: 400, temperature: 0.6 }, 25000);
      if (r.text) return { via: 'zhipu/' + model, text: r.text };
      log('智谱失败', model, r.err || '');
    }
  }

  return { err: 'all channels failed' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// —— 仅通报、不接管：用独立播报账号把断线/恢复情况发到手表 ——
function cnHm(ms) {
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function fmtDuration(ms) {
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

function buildOfflineNotice(level, { bridgeOk, since, dur, hbTsMs, now }) {
  const d = fmtDuration(dur);
  const from = cnHm(since);
  const last = cnHm(hbTsMs);
  if (!bridgeOk) {
    if (level === 1) return `⚠️ 云主机还在，但桥接掉线了：从 ${from} 起大约 ${d}没恢复正常。可能它在自修，先别急，恢复了再跟你说。`;
    if (level === 2) return `⚠️ 云主机的桥接还没恢复：已经约 ${d}（从 ${from} 算起）。这次掉得有点久，不像普通重连；GitHub 这边只能先给你报个信。`;
    return `⚠️ 云主机桥接已失联约 ${d}（从 ${from} 算起）。这不像小卡顿，可能故障比较严重，先告诉你一声。`;
  }
  if (level === 1) return `⚠️ 云主机暂时掉线：最后一次心跳是 ${last}，到 ${cnHm(now)} 大约断了 ${d}。不算久，可能正在重启或自动修复，先别急，恢复了再报平安。`;
  if (level === 2) return `⚠️ 云主机还没回来：最后一次心跳是 ${last}，已经离线约 ${d}。这次断得有点久，可能重启卡住了；GitHub 这边只能先给你报个信。`;
  return `⚠️ 云主机失联挺久了：最后一次心跳是 ${last}，到现在约 ${d}。这不像普通的每小时重启，可能真出故障了；先告诉你一声。`;
}

function sendNotice(msg) {
  if (process.env.NOTIFY_DRY_RUN === '1') {
    log('DRY_RUN 通报内容', JSON.stringify(msg));
    return { ok: true, dry: true };
  }
  try {
    const out = execFileSync(process.execPath, ['scripts/die-notice.js'], {
      cwd: __dirname,
      env: Object.assign({}, process.env, { MSG: msg }),
      encoding: 'utf8',
      timeout: 90000,
    });
    log('通报已发', String(out || '').trim().replace(/\s+/g, ' ').slice(0, 160));
    return { ok: true };
  } catch (e) {
    log('通报发送失败', e.message, String(e.stdout || '').trim().slice(0, 120), String(e.stderr || '').trim().slice(0, 120));
    return { ok: false };
  }
}

(async () => {
  const cfgRaw = process.env.IM_CONFIG_JSON || '';
  if (!cfgRaw) { log('缺少 IM_CONFIG_JSON'); process.exit(1); }
  let cfg;
  try { cfg = JSON.parse(cfgRaw); } catch (e) { log('IM_CONFIG_JSON 解析失败'); process.exit(1); }

  const st = loadState();
  cfg.imSyncKey = Number(process.env.FORCE_SYNC_KEY || st.imSyncKey || cfg.imSyncKey || 0);

  // 云主机心跳：新鲜且 bridge=true → 云主机在线
  // 例外：用户发过 /切换，forceCloudUntil 未过期 → 不管云主机活不活都由云端手工接管
  let hostAlive = false;
  let hbReadOk = false;
  let hbTsMs = null;
  let hbAgeMs = null;
  let bridgeOk = false;
  const hbUrl = process.env.HOST_HB_URL || '';
  const gtoken = (process.env.GITHUB_TOKEN || '').trim();
  if (hbUrl && gtoken) {
    const r = await new Promise((resolve) => {
      const req = https.get(hbUrl, { headers: { Authorization: 'Bearer ' + gtoken, Accept: 'application/vnd.github.raw', 'User-Agent': 'watch-poller/1.0' }, timeout: 10000 }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, d }));
      });
      req.on('timeout', () => { req.destroy(); resolve({ status: 0, d: 'timeout' }); });
      req.on('error', (e) => resolve({ status: 0, d: e.code || e.message }));
    });
    if (r.status === 200) {
      try {
        const j = JSON.parse(r.d);
        const ts = new Date(j.ts).getTime();
        if (Number.isFinite(ts)) { hbTsMs = ts; hbReadOk = true; }
        const age = Date.now() - ts;
        hbAgeMs = Number.isFinite(age) ? age : null;
        // 心跳里的 bridge 字段必须为 true 才算在线：容器活着但桥接死了时，
        // hb_push 仍会每 5 分钟刷新 ts，只看时间会误判在线。
        bridgeOk = j.bridge !== false;
        hostAlive = hbReadOk && age < 7 * 60 * 1000 && bridgeOk;
        log('云主机心跳距今', Math.round(age / 1000) + 's，bridge=' + (bridgeOk ? 'true' : 'false') + '，在线=', hostAlive, '最后心跳=', hbTsMs ? new Date(hbTsMs).toISOString() : '?');
      } catch (e) { log('心跳解析失败', e.message); }
    } else {
      log('心跳读失败', r.status, String(r.d).slice(0, 80));
    }
  }

  let forceUntil = Number(st.forceCloudUntil || 0);
  const forced = forceUntil > Date.now();
  log('强制接管状态：', forced ? ('开，剩 ' + Math.round((forceUntil - Date.now()) / 60000) + ' 分钟') : '关');

  // ★关键：默认不自动接管、不连 IM 回话；只在手动强制接管(state.forceCloudUntil)时才连 IM。
  // GitHub 只负责按心跳情况发“通报”：断线满 15 分钟说清最后心跳和断了多久，满 2 小时、12 小时换不同说法，恢复时报平安。
  // 通报走 scripts/die-notice.js（独立播报账号），不拉消息、不推进 syncKey，不影响本地桥接。
  if (!forced) {
    const now = Date.now();
    const nextState = Object.assign({}, st, { updated: new Date().toISOString(), hostAlive, forceCloudUntil: 0 });
    if (hbReadOk) {
      const prevLevel = Number(st.offlineNoticeLevel || 0);
      if (hostAlive) {
        if (prevLevel > 0) {
          const since = Number(st.offlineStartAt || 0) || hbTsMs;
          const dur = Math.max(60000, now - since);
          const msg = `✅ 云主机回来了：刚才大约断了 ${fmtDuration(dur)}（从 ${cnHm(since)} 算起），现在心跳已恢复，桥接在线。`;
          const sent = sendNotice(msg);
          if (sent.ok) {
            log('已发恢复通报', JSON.stringify(msg));
            nextState.offlineStartAt = 0;
            nextState.offlineNoticeLevel = 0;
            nextState.lastOfflineRecoveredAt = now;
          }
        } else {
          nextState.offlineStartAt = 0;
        }
      } else {
        const since = Number(st.offlineStartAt || 0) || (bridgeOk ? hbTsMs : now);
        const dur = Math.max(0, now - since);
        const mins = dur / 60000;
        let level = 0;
        if (mins >= OFFLINE_LEVEL3_MIN) level = 3;
        else if (mins >= OFFLINE_LEVEL2_MIN) level = 2;
        else if (mins >= OFFLINE_FIRST_MIN) level = 1;
        nextState.offlineStartAt = since;
        if (level > prevLevel) {
          const msg = buildOfflineNotice(level, { bridgeOk, since, dur, hbTsMs, now });
          const sent = sendNotice(msg);
          if (sent.ok) {
            log('已发断线通报', 'level=' + level, JSON.stringify(msg));
            nextState.offlineNoticeLevel = level;
            nextState.offlineNoticeCount = Number(st.offlineNoticeCount || 0) + 1;
            nextState.lastOfflineNoticeAt = now;
            nextState.lastOfflineNoticeTs = hbTsMs;
            nextState.lastOfflineNoticeBridge = bridgeOk;
          }
        } else {
          log('掉线状态持续时间', fmtDuration(dur), 'bridge=' + (bridgeOk ? 'true' : 'false'), '已发通报等级=', prevLevel, '本轮不重复发');
        }
      }
    } else {
      log('本轮心跳读不到，暂时不做断线判断');
    }
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(nextState, null, 2)); } catch (e) { log('state 写入失败', e.message); }
    log('自动接管已关闭且未手动强制接管，本轮不连 IM（消息留给本地桥接）');
    process.exit(0);
  }

  const c = new ImClient(cfg);
  const got = [];
  const runNowSec = Math.floor(Date.now() / 1000);
  c.on('message', (m) => {
    try {
      if (Number(m.imAccountId) === Number(c.imAccountId)) return;
      if (String(m.dialogId || '').startsWith('g:')) return;
      if (Number(m.imAccountId) !== USER_IM_ID) return;
      const body = m.body || {};
      const text = String(body.text || '').trim();
      if (!text) return;
      if (/收到一条表情消息|版本升级后可查看|APP版本过低|版本过低|不支持查看/.test(text)) return;
      // createTime 可能是秒、毫秒，也可能缺失。缺失或异常时按本轮收到时刻计，
      // 否则 withinWindow 会把它判成“太旧”而静默消费掉（16:52 那条 /ds 就是这样丢的）。
      let ts = Number(m.createTime) || 0;
      if (ts > 1e12) ts = Math.floor(ts / 1000);
      const tsMissing = !ts;
      got.push({ msgId: m.msgId, text, ts: ts || runNowSec, tsMissing });
      log('收到', JSON.stringify(text.slice(0, 40)), 'ts=', m.createTime || 0, tsMissing ? '(缺失，按本轮时刻计)' : '');
    } catch (e) { log('消息解析异常', e.message); }
  });
  c.on('error', (e) => log('IM 错误', e.message));

  log('连接 IM…', '起始 syncKey=', cfg.imSyncKey);
  try { await c.connect(); } catch (e) { log('连接失败', e.message); process.exit(3); }

  let lastKey = -1;
  for (let i = 0; i < 6; i++) {
    try { await c.sync(); } catch (e) { log('sync 异常', e.message); }
    await sleep(4000);
    if (c.syncKey === lastKey) break;
    lastKey = c.syncKey;
  }
  await sleep(Math.max(2000, COLLECT_MS - 4000 * 6));

  const nowSec = Math.floor(Date.now() / 1000);
  const withinWindow = (x) => {
    if (!x.ts) return false;
    const ageMin = (nowSec - x.ts) / 60;
    return ageMin <= MAX_AGE_MIN;
  };

  // —— 第一优先：斜杠命令（只要在 45 分钟窗口内，立刻执行，不等 minAge）——
  let handled = false;
  const cmdMsgs = got.filter((x) => withinWindow(x) && (SWITCH_RE.test(x.text) || BACK_RE.test(x.text) || HELP_RE.test(x.text)));
  if (cmdMsgs.length) {
    const m = cmdMsgs[cmdMsgs.length - 1];
    try {
      if (SWITCH_RE.test(m.text)) {
        forceUntil = Date.now() + FORCE_MINUTES * 60 * 1000;
        await c.sendText(USER_IM_ID, '收到，云端接管 ' + FORCE_MINUTES + ' 分钟。这段时间不管本地通不通，都由我来回你。想还回去就发 /切回。');
        log('命令执行：切到云端', FORCE_MINUTES + '分钟');
      } else if (BACK_RE.test(m.text)) {
        forceUntil = 0;
        await c.sendText(USER_IM_ID, '好，交回本地了。本地通道可能要等一会儿才彻底回来，这期间还是我陪你。');
        log('命令执行：切回本地');
      } else {
        await c.sendText(USER_IM_ID, '可用命令：\n/切换 — 让云端接管 ' + FORCE_MINUTES + ' 分钟\n/切回 — 交还本地通道\n/help — 看这个');
        log('命令执行：帮助');
      }
      handled = true;
      await sleep(1200);
    } catch (e) { log('命令回复失败', e.message); }
  }

  const forceNow = forceUntil > Date.now();

  // —— 第二优先：普通消息 ——
  // 本地在线且未强制接管时留 6 分钟避让；接管/离线时立即回，不再用 0.1 分钟门槛把刚到的消息卡成“不可回”。
  const minAge = (hostAlive && !forceNow) ? REPLY_WINDOW_MIN : 0;   // 接管模式下立刻回，不再避让
  const ripe = got.filter((x) => withinWindow(x) && !(SWITCH_RE.test(x.text) || BACK_RE.test(x.text) || HELP_RE.test(x.text)))
    .filter((x) => {
      if (x.tsMissing) return true;  // 没有时间戳时宁可回，也不能再静默吞掉
      const age = (nowSec - x.ts) / 60;
      return age >= minAge;
    });

  const tsMissingCount = got.filter((x) => x.tsMissing).length;
  log('本轮收到', got.length, '条；可回', ripe.length, '条；时间缺失=', tsMissingCount, '云主机在线=', hostAlive, '强制接管=', forceNow, '已处理命令=', handled);

  if (ripe.length && (!hostAlive || forceNow)) {
    for (const m of ripe.slice(-MAX_REPLY)) {
      const r = await askAI(m.text);
      if (r.text) {
        try {
          await c.sendText(USER_IM_ID, r.text);
          log('已回（' + r.via + '）', JSON.stringify(r.text.slice(0, 40)));
        } catch (e) { log('回发失败', e.message); }
        await sleep(1200);
      } else {
        log('AI 全线失败', r.err || '');
      }
    }
  } else if (hostAlive && !forceNow && ripe.length) {
    log('云主机在线，跳过回复（消息仍已消费）');
  }

  const nextKey = Number(c.syncKey || cfg.imSyncKey || 0);
  saveState(Object.assign({}, st, {
    imSyncKey: nextKey,
    updated: new Date().toISOString(),
    got: got.length,
    ripe: ripe.length,
    hostAlive,
    forceCloudUntil: forceUntil,
  }));
  log('结束，syncKey', cfg.imSyncKey, '->', nextKey);

  try { c.sock && c.sock.destroy(); } catch (e) {}
  process.exit(0);
})().catch((e) => { log('未捕获异常', e.stack || e.message); process.exit(4); });
