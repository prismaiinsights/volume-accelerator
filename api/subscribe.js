// Vercel serverless function: adds quiz takers to Flodesk.
// Settings it reads (Vercel > Settings > Environment Variables):
//   FLODESK_API_KEY         required. Your Flodesk API key.
//   FLODESK_SEGMENT_ALL     optional. Segment ID every quiz taker joins.
//   FLODESK_SEGMENT_READY   optional. Segment ID for "Ready" results.
//   FLODESK_SEGMENT_ALMOST  optional. Segment ID for "Close" results.
//   FLODESK_SEGMENT_NOTYET  optional. Segment ID for "Not yet" results.

const API = "https://api.flodesk.com/v1";
const RESULT_LABELS = { ready: "Ready", almost: "Close", notyet: "Not yet" };
// Quiz answer id -> name shown in Flodesk. "result" is the overall quiz result.
const FIELD_LABELS = {
  result: "Quiz result",
  problem: "Quiz pain points",
  chair: "Quiz time behind chair",
  onbiz: "Quiz time on business",
  util: "Quiz utilization",
  visits: "Quiz rebooking",
  leads: "Quiz lead source",
  challenge: "Quiz biggest challenge",
  ai: "Quiz uses AI",
  owner: "Quiz who runs it",
  time: "Quiz time to give",
  invest: "Quiz start timing",
  booking: "Quiz booking system"
};
let fieldKeys = null; // Flodesk's own key for each field, remembered between visits.

function clean(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

const same = v => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Finds each quiz field in Flodesk and creates any that don't exist yet.
async function getFieldKeys(headers) {
  if (fieldKeys) return fieldKeys;
  const r = await fetch(API + "/custom-fields/all", { headers });
  if (!r.ok) throw new Error("list custom fields " + r.status);
  const body = await r.json();
  const list = Array.isArray(body) ? body : (body && body.data) || [];
  const keys = {};
  let complete = true;
  for (const id of Object.keys(FIELD_LABELS)) {
    const label = FIELD_LABELS[id];
    const found = list.find(f => same(f.label) === same(label) || same(f.key) === same(label));
    if (found && found.key) { keys[id] = found.key; continue; }
    const c = await fetch(API + "/custom-fields", { method: "POST", headers, body: JSON.stringify({ label }) });
    const made = c.ok ? await c.json().catch(() => ({})) : {};
    if (made.key) keys[id] = made.key;
    else { complete = false; console.error("Flodesk could not create field", label, c.status); }
  }
  if (complete) fieldKeys = keys;
  return keys;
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

  // Segment IDs. Tolerates values pasted with extra URL bits like "?backTo=...".
  const segId = v => {
    const t = String(v || "").split("?")[0].split("/").pop().trim();
    const m = t.match(/[a-f0-9]{24}/i);
    return m ? m[0] : t;
  };
  const segs = {
    ready: segId(process.env.FLODESK_SEGMENT_READY),
    almost: segId(process.env.FLODESK_SEGMENT_ALMOST),
    notyet: segId(process.env.FLODESK_SEGMENT_NOTYET)
  };
  const segmentIds = [segId(process.env.FLODESK_SEGMENT_ALL), segs[result]]
    .filter((s, i, a) => s && a.indexOf(s) === i);

  // 1. Create or update the subscriber, adding segments in the same call.
  const sub = { email };
  if (firstName) sub.first_name = firstName;
  if (segmentIds.length) sub.segment_ids = segmentIds;
  let r1 = await fetch(API + "/subscribers", { method: "POST", headers, body: JSON.stringify(sub) });
  let segStatus = segmentIds.length ? r1.status : "none";
  if (!r1.ok && segmentIds.length) {
    // Segments may be the problem. Save the person anyway, then report it.
    console.error("Flodesk subscriber+segments error", r1.status, await r1.text().catch(() => ""));
    delete sub.segment_ids;
    r1 = await fetch(API + "/subscribers", { method: "POST", headers, body: JSON.stringify(sub) });
  }
  if (!r1.ok) {
    console.error("Flodesk subscriber error", r1.status, await r1.text().catch(() => ""));
    return res.status(502).json({ ok: false, error: "flodesk_subscriber" });
  }
  const saved = await r1.json().catch(() => ({}));

  // 2. Make sure an existing subscriber is in the segments too (by subscriber id).
  if (segmentIds.length && saved && saved.id) {
    const r2 = await fetch(API + "/subscribers/" + encodeURIComponent(saved.id) + "/segments", {
      method: "POST", headers, body: JSON.stringify({ segment_ids: segmentIds })
    });
    segStatus = segStatus + "/" + r2.status;
    if (!r2.ok) console.error("Flodesk segment error", r2.status, segmentIds.join(","), await r2.text().catch(() => ""));
  }

  // 3. Save quiz answers as custom fields. The person is already saved, so a problem here never blocks them.
  let fieldStatus = "none";
  try {
    const answers = body.answers && typeof body.answers === "object" ? body.answers : {};
    const keys = await getFieldKeys(headers);
    const fields = {};
    Object.keys(keys).forEach(id => {
      const v = id === "result" ? RESULT_LABELS[result] : clean(answers[id], 150);
      if (v) fields[keys[id]] = v;
    });
    const r3 = await fetch(API + "/subscribers", {
      method: "POST", headers, body: JSON.stringify({ email, custom_fields: fields })
    });
    fieldStatus = r3.status + "/" + Object.keys(fields).length;
    if (!r3.ok) {
      fieldKeys = null;
      console.error("Flodesk custom fields error", r3.status, await r3.text().catch(() => ""));
    }
  } catch (e) {
    fieldStatus = "error";
    console.error("Flodesk custom fields error", e && e.message);
  }

  return res.status(200).json({ ok: true, segments: segStatus, fields: fieldStatus });
};
