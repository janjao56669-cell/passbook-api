// Vercel serverless function: api/feedback.js
// Receives a feedback message from the app and forwards it to the owner's Telegram chat.
// The bot token and chat id live ONLY in Vercel environment variables:
//   TELEGRAM_BOT_TOKEN  – token from @BotFather
//   TELEGRAM_CHAT_ID    – the owner's chat id
// Nothing is stored here: the message is forwarded and forgotten.
// Optional (both set = on): GITHUB_TOKEN + GITHUB_REPO ("owner/repo", private) — each message is also filed as an
// issue there so it can be tracked; closing the issue lets that repo's workflow tick the Telegram message (👌 + reply).

const ALLOWED_ORIGIN = 'https://janjao56669-cell.github.io';
const MAX_TEXT = 1000;
const MAX_NAME = 40;
const MAX_IMAGES = 3, MAX_IMAGE_BYTES = 1500 * 1024;   // the app sends JPEGs shrunk to 1280 px (~100-400 KB each)
const TYPES = ['💡 อยากได้ระบบเพิ่ม', '🐞 พบปัญหา', '💬 อื่นๆ', '🧪 ทดสอบ'];
const PLATFORMS = { ios: 'iPhone/iPad', android: 'Android', desktop: 'คอมพิวเตอร์', other: 'ไม่ทราบ' };
const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

// Best-effort rate limit (memory is per server instance, resets on cold start).
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_PER_IP = 5;
const hits = new Map();

function tooMany(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX_PER_IP) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 500) {                       // keep the map small
    for (const [k, v] of hits) if (!v.some(t => now - t < RATE_WINDOW_MS)) hits.delete(k);
  }
  return false;
}

const clean = (s, max) =>
  String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

function thaiNow() {
  const d = new Date(Date.now() + 7 * 3600 * 1000);   // UTC+7 (Thailand)
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${THAI_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear() + 543} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} น.`;
}

// pictures from the app: base64 JPEG/PNG only (checked by their first bytes), at most 3, none too big; anything else is dropped
function readImages(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_IMAGES).map(s => {
    if (typeof s !== 'string' || s.length > MAX_IMAGE_BYTES * 1.4) return null;
    const b = Buffer.from(s, 'base64');
    const jpg = b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF, png = b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG';
    return b.length > 100 && b.length <= MAX_IMAGE_BYTES && (jpg || png) ? { b, type: jpg ? 'image/jpeg' : 'image/png' } : null;
  }).filter(Boolean);
}
// each picture as a photo under the text message; best-effort, returns how many arrived
async function sendPhotos(token, chatId, mid, images) {
  let n = 0;
  for (const [i, img] of images.entries()) {
    try {
      const f = new FormData();
      f.append('chat_id', String(chatId));
      if (mid) f.append('reply_to_message_id', String(mid));
      f.append('caption', `📎 รูปที่ ${i + 1}/${images.length}`);
      f.append('photo', new Blob([img.b], { type: img.type }), `feedback-${i + 1}.${img.type === 'image/png' ? 'png' : 'jpg'}`);
      const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: f, signal: AbortSignal.timeout(15000) });
      if (r.ok) n++; else console.error('Telegram photo error:', r.status);
    } catch (e) { console.error('Telegram photo error:', e && e.message); }
  }
  return n;
}

// Best-effort: never fails or delays the feedback by more than a few seconds.
async function fileIssue({ type, name, platform, appVersion, text, chat, mid, photos }) {
  const gh = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPO;
  if (!gh || !repo || type === '🧪 ทดสอบ') return;
  const first = text.split('\n')[0].slice(0, 70);
  const body =
    `**ประเภท:** ${type}\n**จาก:** ${name}\n**เครื่อง:** ${platform}\n**รุ่นแอป:** ${appVersion}\n**เวลา:** ${thaiNow()}\n\n` +
    text.split('\n').map(l => '> ' + l).join('\n') +
    (photos ? `\n\n📎 แนบรูป ${photos} รูป (ดูใน Telegram)` : '') +
    (chat && mid ? `\n\n<!-- tg:${chat}:${mid} -->` : '');   // read by the close workflow to react/reply in Telegram
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gh}`, Accept: 'application/vnd.github+json', 'User-Agent': 'passbook-api', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: `${type.split(' ')[0]} ${first}`, body }),
      signal: AbortSignal.timeout(5000)
    });
    if (!r.ok) console.error('GitHub issue error:', r.status);
  } catch (e) { console.error('GitHub issue error:', e && e.message); }
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  // Health check: tells whether the two settings exist, never reveals them.
  if (req.method === 'GET') {
    res.status(200).json({ ok: true, configured: Boolean(token && chatId) });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed.' }); return; }

  // Only accept calls that come from the app's own web page.
  if (origin !== ALLOWED_ORIGIN) { res.status(403).json({ error: 'forbidden' }); return; }

  if (!token || !chatId) {
    res.status(500).json({ error: 'not_configured', hint: 'ยังไม่ได้ตั้งค่า TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID ใน Vercel' });
    return;
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // Honeypot: real users never fill this hidden field; bots often do.
    if (body.website) { res.status(200).json({ ok: true }); return; }

    const text = clean(body.text, MAX_TEXT);
    if (text.length < 3) { res.status(400).json({ error: 'too_short', hint: 'ข้อความสั้นเกินไป' }); return; }

    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    if (tooMany(ip)) { res.status(429).json({ error: 'rate_limited', hint: 'ส่งบ่อยเกินไป รอสักครู่แล้วลองใหม่' }); return; }

    const type = TYPES.includes(body.type) ? body.type : '💬 อื่นๆ';
    const name = clean(body.name, MAX_NAME) || '(ไม่ระบุชื่อ)';
    const platform = PLATFORMS[body.platform] || PLATFORMS.other;
    const appVersion = clean(body.appVersion, 12) || '?';

    const images = readImages(body.images);
    const message =
      `📬 ความคิดเห็นใหม่ — บัญชีต้อการช่าง ${appVersion}\n` +
      `ประเภท: ${type}\n` +
      `จาก: ${name}\n` +
      `เครื่อง: ${platform}\n` +
      `เวลา: ${thaiNow()}\n\n` +
      text +
      (images.length ? `\n\n📎 แนบรูปมาด้วย ${images.length} รูป (ดูข้อความถัดไป)` : '');

    const tg = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message, disable_web_page_preview: true })
    });
    const data = await tg.json().catch(() => ({}));

    if (!tg.ok || !data.ok) {
      console.error('Telegram error:', tg.status, data.description || '');
      res.status(502).json({ error: 'telegram_error', hint: data.description || 'ส่งเข้า Telegram ไม่สำเร็จ' });
      return;
    }
    const mid = data.result && data.result.message_id;
    const photos = await sendPhotos(token, chatId, mid, images);
    await fileIssue({ type, name, platform, appVersion, text, chat: data.result && data.result.chat && data.result.chat.id, mid, photos });
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('feedback error:', err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
}
