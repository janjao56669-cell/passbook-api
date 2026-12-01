// Vercel serverless function.
// Receives a base64 image + category lists from the frontend, calls Google Gemini
// server-side (API key stays hidden here, never sent to the browser), and returns
// structured JSON describing the transaction.

export const config = { maxDuration: 20 };   // room for one retry when Gemini is briefly busy

const MODEL = 'gemini-2.5-flash';

// One Gemini call. Returns { ok, status, parsed?, error? }. A transient result (ok=false, retry=true) is worth another try.
async function askGemini(apiKey, body) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`;
  let r;
  try {
    r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(9000) });
  } catch (e) {
    return { ok: false, retry: true, status: 504, error: { error: 'Gemini request timed out or failed.', detail: String((e && e.message) || e) } };
  }
  if (!r.ok) {
    const detail = (await r.text().catch(() => '')).slice(0, 500);
    const retry = r.status >= 500 || r.status === 429;   // server busy / rate limited -> try again; a 4xx is our fault, don't
    return { ok: false, retry, status: 502, error: { error: 'Gemini API returned an error.', status: r.status, detail } };
  }
  let data; try { data = await r.json(); } catch (e) { return { ok: false, retry: true, status: 502, error: { error: 'Gemini sent a response we could not read.' } }; }
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n');
  if (!text) return { ok: false, retry: true, status: 502, error: { error: 'Gemini returned an empty response (possibly blocked by safety filters).' } };
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return { ok: false, retry: true, status: 502, error: { error: 'Could not find JSON in the AI response.', raw: text.slice(0, 300) } };
  let parsed; try { parsed = JSON.parse(match[0]); } catch (e) { return { ok: false, retry: true, status: 502, error: { error: 'Failed to parse JSON from AI response.', raw: match[0].slice(0, 300) } }; }
  return { ok: true, parsed };
}

export default async function handler(req, res) {
  // Allow the GitHub Pages frontend to call this endpoint.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  try {
    const { image, mediaType, categoriesIn, categoriesOut } = req.body || {};

    if (!image) {
      res.status(400).json({ error: 'Missing "image" (base64) in request body.' });
      return;
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      res.status(500).json({ error: 'Server is missing GEMINI_API_KEY environment variable.' });
      return;
    }

    const catIn = Array.isArray(categoriesIn) && categoriesIn.length ? categoriesIn : ['อื่นๆ'];
    const catOut = Array.isArray(categoriesOut) && categoriesOut.length ? categoriesOut : ['อื่นๆ'];
    const catList = `รายรับ: ${catIn.join(', ')} | รายจ่าย: ${catOut.join(', ')}`;

    const prompt = `นี่คือรูปภาพสลิปการโอนเงินหรือใบเสร็จ ช่วยดูข้อมูลแล้วตอบกลับเป็น JSON เท่านั้น ไม่ต้องมีคำอธิบายอื่น ไม่ต้องใส่ code fence รูปแบบ JSON ที่ต้องการ:
{"type": "in หรือ out (in ถ้าเป็นเงินเข้า/ได้รับ, out ถ้าเป็นเงินออก/จ่ายไป)", "amount": ตัวเลขจำนวนเงินเท่านั้น ไม่มีคอมม่า, "date": "YYYY-MM-DD หรือ null ถ้าไม่เห็นวันที่", "time": "HH:MM แบบ 24 ชั่วโมงตามที่เขียนบนสลิป หรือ null ถ้าไม่เห็นเวลา", "note": "ชื่อผู้รับหรือผู้โอน หรือรายละเอียดสั้นๆ", "category": "เลือกหมวดหมู่ที่ใกล้เคียงที่สุดจากรายการนี้เท่านั้น: ${catList}"}`;

    const geminiBody = {
      contents: [{
        parts: [
          { inline_data: { mime_type: mediaType || 'image/jpeg', data: image } },
          { text: prompt }
        ]
      }],
      // force pure JSON out (no code fence, no prose) and make the read deterministic -> far fewer "could not parse" misses
      generationConfig: { responseMimeType: 'application/json', temperature: 0 }
    };

    // Try up to 3 times: Gemini-flash is sometimes briefly overloaded (503) or rate-limited (429),
    // which is the usual cause of "reads sometimes, fails sometimes". A short backoff clears most of it.
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 500 * attempt));
      last = await askGemini(apiKey, geminiBody);
      if (last.ok || !last.retry) break;
    }

    if (!last.ok) {
      res.status(last.status || 502).json(last.error || { error: 'Gemini failed.' });
      return;
    }

    const parsed = last.parsed;
    if (typeof parsed.amount === 'string') {
      parsed.amount = parseFloat(parsed.amount.replace(/[^\d.]/g, ''));
    }

    // time on the slip -> "HH:MM" (24h), anything else -> null so the app keeps its own default
    const tm = /^(\d{1,2})[:.](\d{2})/.exec(String(parsed.time || '').trim());
    parsed.time = tm && +tm[1] < 24 && +tm[2] < 60 ? tm[1].padStart(2, '0') + ':' + tm[2] : null;

    res.status(200).json(parsed);
  } catch (err) {
    res.status(500).json({ error: err && err.message ? err.message : 'Unknown server error.' });
  }
}
