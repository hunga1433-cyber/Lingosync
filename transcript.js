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

  // 1) Google Translate via POST (avoids URL length 414 error)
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

  // 2) Fallback: translate line-by-line or smaller batches via clients5
  try {
    const res = await fetch(
      `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=vi`,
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
      const full = Array.isArray(data?.[0]) ? data[0].map((s) => s?.[0] || s).join("") : String(data?.[0] || "");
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
  // Run chunks in parallel (max 5 at a time) so it finishes in ~1-2 seconds
  const results = [];
  for (let i = 0; i < chunks.length; i += 5) {
    const batch = chunks.slice(i, i + 5);
    const translated = await Promise.all(batch.map((c) => translateChunk(c)));
    for (const arr of translated) results.push(...arr);
  }
  return results;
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

  const apiKey = process.env.SUPADATA_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "Chưa cấu hình SUPADATA_API_KEY trên Vercel.",
    });
  }

  try {
    const supaUrl = `https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(`https://youtu.be/${videoId}`)}&lang=en&mode=native`;
    const supaRes = await fetch(supaUrl, {
      headers: { "x-api-key": apiKey },
    });

    if (!supaRes.ok) {
      const errText = await supaRes.text().catch(() => "");
      return res.status(supaRes.status).json({
        error: `Supadata báo lỗi (${supaRes.status}): ${errText.slice(0, 150)}`,
      });
    }

    const supaData = await supaRes.json();
    const content = Array.isArray(supaData.content) ? supaData.content : [];
    if (!content.length) {
      return res.status(404).json({ error: "Video này không có phụ đề (CC) trên YouTube." });
    }

    const raw = content
      .map((seg) => ({
        start: (Number(seg.offset) || 0) / 1000,
        end: ((Number(seg.offset) || 0) + (Number(seg.duration) || 3000)) / 1000,
        text: String(seg.text || "").replace(/\s+/g, " ").trim(),
      }))
      .filter((s) => s.text);

    const merged = mergeIntoSentences(raw).slice(0, 350);
    const viLines = await translateBatchToVi(merged.map((c) => c.en));
    const cues = merged.map((c, idx) => ({
      start: Number(c.start.toFixed(2)),
      end: Number(c.end.toFixed(2)),
      en: c.en,
      vi: viLines[idx] || "",
    }));

    res.setHeader("Cache-Control", "s-maxage=3600, stale-while-revalidate=86400");
    return res.status(200).json({ title: `YouTube: ${videoId}`, videoId, cues });
  } catch (err) {
    return res.status(500).json({ error: "Lỗi máy chủ: " + String(err?.message || err) });
  }
}
