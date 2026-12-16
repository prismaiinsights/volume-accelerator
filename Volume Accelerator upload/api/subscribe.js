// Vercel serverless function: adds quiz takers to Flodesk.
// Settings it reads (Vercel > Settings > Environment Variables):
//   FLODESK_API_KEY         required. Your Flodesk API key.
//   FLODESK_SEGMENT_ALL     optional. Segment ID every quiz taker joins.
//   FLODESK_SEGMENT_READY   optional. Segment ID for "Ready" results.
//   FLODESK_SEGMENT_ALMOST  optional. Segment ID for "Close" results.
//   FLODESK_SEGMENT_NOTYET  optional. Segment ID for "Not yet" results.

const API = "https://api.flodesk.com/v1";
const RESULT_LABELS = { ready: "Ready", almost: "Close", notyet: "Not yet" };
const ANSWER_KEYS = ["tools", "team", "problem", "ads", "website", "timing"];

function clean(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false });
  }

  let body = req.body || {};
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }

  // Hidden field only bots fill in.
  if (body.company) return res.status(200).json({ ok: true });

  const email = clean(body.email, 254).toLowerCase();
  const firstName = clean(body.first_name, 60);
  const result = RESULT_LABELS[body.result] ? body.result : "almost";

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: "invalid_email" });
  }

  const key = process.env.FLODESK_API_KEY;
  if (!key) {
    console.error("FLODESK_API_KEY is not set");
    return res.status(500).json({ ok: false, error: "not_configured" });
  }

  const headers = {
    Authorization: "Basic " + Buffer.from(key + ":").toString("base64"),
    "Content-Type": "application/json",
    "User-Agent": "Volume Accelerator Quiz"
  };

  // 1. Create or update the subscriber.
  const sub = { email };
  if (firstName) sub.first_name = firstName;
  const r1 = await fetch(API + "/subscribers", { method: "POST", headers, body: JSON.stringify(sub) });
  if (!r1.ok) {
    console.error("Flodesk subscriber error", r1.status, await r1.text().catch(() => ""));
    return res.status(502).json({ ok: false, error: "flodesk_subscriber" });
  }

  // 2. Add them to the segments.
  const segs = {
    ready: process.env.FLODESK_SEGMENT_READY,
    almost: process.env.FLODESK_SEGMENT_ALMOST,
    notyet: process.env.FLODESK_SEGMENT_NOTYET
  };
  const segmentIds = [process.env.FLODESK_SEGMENT_ALL, segs[result]]
    .map(s => (s || "").trim())
    .filter((s, i, a) => s && a.indexOf(s) === i);
  if (segmentIds.length) {
    const r2 = await fetch(API + "/subscribers/" + encodeURIComponent(email) + "/segments", {
      method: "POST", headers, body: JSON.stringify({ segment_ids: segmentIds })
    });
    if (!r2.ok) console.error("Flodesk segment error", r2.status, await r2.text().catch(() => ""));
  }

  // 3. Save quiz answers as custom fields. Best effort: skipped quietly if Flodesk refuses.
  const answers = body.answers && typeof body.answers === "object" ? body.answers : {};
  const fields = { quiz_result: RESULT_LABELS[result] };
  ANSWER_KEYS.forEach(k => { const v = clean(answers[k], 100); if (v) fields["quiz_" + k] = v; });
  try {
    const r3 = await fetch(API + "/subscribers", {
      method: "POST", headers, body: JSON.stringify({ email, custom_fields: fields })
    });
    if (!r3.ok) console.warn("Flodesk custom fields skipped", r3.status, await r3.text().catch(() => ""));
  } catch (e) {
    console.warn("Flodesk custom fields skipped", e && e.message);
  }

  return res.status(200).json({ ok: true });
};
