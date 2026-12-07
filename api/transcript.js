const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function mergeIntoSentences(raw) {
  const merged = [];
  let buf = null;
  for (const item of raw) {
    if (!buf) {
      buf = { start: item.start, end: item.end, en: item.text };
      continue;
    }
    const gap = item.start - buf.end;
    const endsSentence = /[.?!]$/.test(buf.en);
    const tooLong = buf.en.length > 95 || item.end - buf.start > 7.5;
    if (endsSentence || gap > 1.2 || tooLong) {
      merged.push(buf);
      buf = { start: item.start, end: item.end, en: item.text };
    } else {
      buf.en = `${buf.en} ${item.text}`.trim();
      buf.end = Math.max(buf.end, item.end);
    }
  }
  if (buf) merged.push(buf);
  return merged;
}

async function translateChunk(slice) {
  const SEP = "\n[###]\n";
  const text = slice.join(SEP);

  try {
    const res = await fetch(
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=vi&dt=t",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "User-Agent": UA,
        },
        body: new URLSearchParams({ q: text }).toString(),
      }
    );
    if (res.ok) {
      const data = await res.json();
      const full = (data?.[0] || []).map((seg) => seg?.[0] || "").join("");
      const parts = full.split(/\s*\[\s*#{2,3}\s*\]\s*/);
      if (parts.length >= Math.floor(slice.length * 0.5)) {
        return slice.map((_, idx) => (parts[idx] || "").trim());
      }
    }
  } catch (_) {}

  try {
    const res = await fetch(
      "https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=vi",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "User-Agent": UA,
        },
        body: new URLSearchParams({ q: text }).toString(),
      }
    );
    if (res.ok) {
      const data = await res.json();
      const full = Array.isArray(data?.[0])
        ? data[0].map((s) => s?.[0] || s).join("")
        : String(data?.[0] || "");
      const parts = full.split(/\s*\[\s*#{2,3}\s*\]\s*/);
      return slice.map((_, idx) => (parts[idx] || "").trim());
    }
  } catch (_) {}

  return slice.map(() => "");
}

async function translateBatchToVi(lines) {
  const CHUNK_SIZE = 20;
  const chunks = [];
  for (let i = 0; i < lines.length; i += CHUNK_SIZE) {
    chunks.push(lines.slice(i, i + CHUNK_SIZE));
  }
  const results = [];
  for (let i = 0; i < chunks.length; i += 5) {
    const batch = chunks.slice(i, i + 5);
    const translated = await Promise.all(batch.map((c) => translateChunk(c)));
    for (const arr of translated) results.push(...arr);
  }
  return results;
}

function normalizeSegments(list, inMs = false) {
  return list
    .map((seg) => {
      const text = String(seg.text || seg.utf8 || "").replace(/\s+/g, " ").trim();
      let start = Number(seg.start ?? seg.offset ?? 0);
      let dur = Number(seg.duration ?? seg.dur ?? 3);
      if (inMs) {
        start = start / 1000;
        dur = dur / 1000;
      }
      const end = seg.end !== undefined ? (inMs ? Number(seg.end) / 1000 : Number(seg.end)) : start + dur;
      return { start, end: Math.max(start + 0.5, end), text };
    })
    .filter((s) => s.text);
}

async function fetchFromApify(videoId, token) {
  const actor = process.env.APIFY_ACTOR || "0xdevinci~youtube-transcript-scraper";
  const endpoint = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?timeout=45`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      url: `https://www.youtube.com/watch?v=${videoId}`,
      compact: true,
      includeSegments: true,
      languages: ["en"],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Apify báo lỗi (${res.status}): ${errText.slice(0, 140)}`);
  }

  const items = await res.json();
  const row = Array.isArray(items) ? items[0] : items;
  if (!row) throw new Error("Apify không trả về dữ liệu phụ đề.");

  const segs =
    (Array.isArray(row.transcript) && row.transcript) ||
    (Array.isArray(row.segments) && row.segments) ||
    (Array.isArray(row.transcript?.segments) && row.transcript.segments) ||
    (Array.isArray(row.data) && row.data) ||
    [];

  if (!segs.length) {
    throw new Error(row.errorMessage || "Video này không có phụ đề (CC) trên YouTube.");
  }

  // Detect if timestamps are in ms (e.g. offset > 500 for early cues) or seconds
  const looksLikeMs = segs[0]?.offset !== undefined && segs[0]?.start === undefined;
  return {
    title: row.title || `YouTube: ${videoId}`,
    raw: normalizeSegments(segs, looksLikeMs),
  };
}

async function fetchFromSupadata(videoId, apiKey) {
  const supaUrl = `https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(`https://youtu.be/${videoId}`)}&lang=en&mode=native`;
  const res = await fetch(supaUrl, { headers: { "x-api-key": apiKey } });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Supadata báo lỗi (${res.status}): ${errText.slice(0, 140)}`);
  }
  const data = await res.json();
  const content = Array.isArray(data.content) ? data.content : [];
  if (!content.length) throw new Error("Video này không có phụ đề (CC) trên YouTube.");
  return {
    title: `YouTube: ${videoId}`,
    raw: normalizeSegments(content, true),
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();

  const parsedUrl = new URL(req.url || "/", "https://localhost");
  const rawV = String(req.query?.v || parsedUrl.searchParams.get("v") || "0D-vG9oiOvg").trim();
  const match = rawV.match(/[a-zA-Z0-9_-]{11}/);
  const videoId = match ? match[0] : "";
  if (!videoId) {
    return res.status(400).json({ error: "Video ID không hợp lệ: " + rawV });
  }

  const apifyToken = process.env.APIFY_TOKEN;
  const supadataKey = process.env.SUPADATA_API_KEY;
  if (!apifyToken && !supadataKey) {
    return res.status(500).json({
      error: "Chưa cấu hình APIFY_TOKEN trong Vercel Environment Variables.",
    });
  }

  try {
    let result;
    if (apifyToken) {
      result = await fetchFromApify(videoId, apifyToken);
    } else {
      result = await fetchFromSupadata(videoId, supadataKey);
    }

    const merged = mergeIntoSentences(result.raw).slice(0, 350);
    const viLines = await translateBatchToVi(merged.map((c) => c.en));
    const cues = merged.map((c, idx) => ({
      start: Number(c.start.toFixed(2)),
      end: Number(c.end.toFixed(2)),
      en: c.en,
      vi: viLines[idx] || "",
    }));

    res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=604800");
    return res.status(200).json({ title: result.title, videoId, cues });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
