const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function mergeIntoSentences(raw) {
  const merged = [];
  let buf = null;
  for (const item of raw) {
    const cleanText = String(item.text || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    if (!cleanText) continue;
    if (!buf) {
      buf = { start: item.start, end: item.end, en: cleanText };
      continue;
    }
    const gap = item.start - buf.end;
    const endsSentence = /[.?!]$/.test(buf.en);
    const tooLong = buf.en.length > 95 || item.end - buf.start > 7.5;
    if (endsSentence || gap > 1.2 || tooLong) {
      merged.push(buf);
      buf = { start: item.start, end: item.end, en: cleanText };
    } else {
      buf.en = `${buf.en} ${cleanText}`.trim();
      buf.end = Math.max(buf.end, item.end);
    }
  }
  if (buf) merged.push(buf);
  return merged;
}

function parseGoogleSingleResponse(data) {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return "";
  return data[0]
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : ""))
    .join("");
}

function parseClients5Response(data) {
  if (typeof data === "string") return data;
  if (!Array.isArray(data)) return "";
  return data
    .map((item) => {
      if (typeof item === "string") return item;
      if (Array.isArray(item) && typeof item[0] === "string") return item[0];
      return "";
    })
    .join("");
}

async function translateChunk(slice) {
  // Clean single-line sentences joined by plain newline -> 100% preserved 1-to-1 by Google Translate!
  const cleanSlice = slice.map((s) => String(s || "").replace(/[\r\n]+/g, " ").trim());
  const payload = cleanSlice.join("\n");

  // 1) Google Translate single endpoint (POST)
  try {
    const res = await fetch(
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=vi&dt=t",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "User-Agent": UA,
        },
        body: new URLSearchParams({ q: payload }).toString(),
      }
    );
    if (res.ok) {
      const data = await res.json();
      const full = parseGoogleSingleResponse(data);
      const lines = full.split(/\r?\n/).map((l) => l.trim());
      if (lines.length === cleanSlice.length && lines.some(Boolean)) {
        return lines;
      }
    }
  } catch (_) {}

  // 2) Fallback: clients5.google.com (POST, properly parsed for string[] and [string, lang][])
  try {
    const res = await fetch(
      "https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=vi",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "User-Agent": UA,
        },
        body: new URLSearchParams({ q: payload }).toString(),
      }
    );
    if (res.ok) {
      const data = await res.json();
      const full = parseClients5Response(data);
      const lines = full.split(/\r?\n/).map((l) => l.trim());
      if (lines.length === cleanSlice.length && lines.some(Boolean)) {
        return lines;
      }
    }
  } catch (_) {}

  // 3) Fallback: translate_a/single GET in smaller 5-line micro-chunks
  const out = new Array(cleanSlice.length).fill("");
  for (let i = 0; i < cleanSlice.length; i += 5) {
    const sub = cleanSlice.slice(i, i + 5);
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=vi&dt=t&q=${encodeURIComponent(sub.join("\n"))}`;
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (!res.ok) continue;
      const data = await res.json();
      const full = parseGoogleSingleResponse(data);
      const lines = full.split(/\r?\n/).map((l) => l.trim());
      for (let j = 0; j < sub.length; j++) {
        out[i + j] = lines[j] || "";
      }
    } catch (_) {}
  }
  return out;
}

async function translateBatchToVi(lines) {
  const CHUNK_SIZE = 35;
  const chunks = [];
  for (let i = 0; i < lines.length; i += CHUNK_SIZE) {
    chunks.push(lines.slice(i, i + CHUNK_SIZE));
  }
  const results = [];
  // Concurrency 3 translates full 45-90 min TOEIC videos cleanly within Vercel's 60s limit
  for (let i = 0; i < chunks.length; i += 3) {
    const batch = chunks.slice(i, i + 3);
    const translated = await Promise.all(batch.map((c) => translateChunk(c)));
    for (const arr of translated) results.push(...arr);
  }
  return results;
}

function normalizeSegments(list, inMs = false) {
  return list
    .map((seg) => {
      const text = String(seg.text || seg.utf8 || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
      let start = Number(seg.start ?? seg.offset ?? 0);
      let dur = Number(seg.duration ?? seg.dur ?? 3);
      if (inMs) {
        start = start / 1000;
        dur = dur / 1000;
      }
      const end =
        seg.end !== undefined
          ? inMs
            ? Number(seg.end) / 1000
            : Number(seg.end)
          : start + dur;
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
      languages: ["en", "en-GB", "en-US"],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Apify (${res.status}): ${errText.slice(0, 120)}`);
  }

  const items = await res.json();
  const row = Array.isArray(items) ? items[0] : items;
  if (!row) throw new Error("Apify không trả về dữ liệu.");

  const segs =
    (Array.isArray(row.transcript) && row.transcript) ||
    (Array.isArray(row.segments) && row.segments) ||
    (Array.isArray(row.transcript?.segments) && row.transcript.segments) ||
    (Array.isArray(row.data) && row.data) ||
    [];

  if (!segs.length) {
    throw new Error(row.errorMessage || "Apify không tìm thấy phụ đề gốc.");
  }

  const looksLikeMs = segs[0]?.offset !== undefined && segs[0]?.start === undefined;
  return {
    source: "apify",
    title: row.title || `YouTube: ${videoId}`,
    raw: normalizeSegments(segs, looksLikeMs),
  };
}

async function fetchFromSupadata(videoId, apiKey, allowAi = false) {
  const mode = allowAi ? "auto" : "native";
  const supaUrl = `https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(`https://youtu.be/${videoId}`)}&mode=${mode}`;
  const res = await fetch(supaUrl, { headers: { "x-api-key": apiKey } });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Supadata (${res.status}): ${errText.slice(0, 120)}`);
  }
  const data = await res.json();

  if (data.jobId && !data.content) {
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const pollRes = await fetch(`https://api.supadata.ai/v1/transcript/${data.jobId}`, {
        headers: { "x-api-key": apiKey },
      });
      if (!pollRes.ok) continue;
      const pollData = await pollRes.json();
      if (Array.isArray(pollData.content) && pollData.content.length) {
        return {
          source: "supadata-ai",
          title: `YouTube: ${videoId}`,
          raw: normalizeSegments(pollData.content, true),
        };
      }
      if (pollData.status === "failed") {
        throw new Error("AI tạo phụ đề thất bại cho video này.");
      }
    }
    throw new Error("AI đang xử lý video quá dài, vui lòng thử lại sau 30 giây.");
  }

  const content = Array.isArray(data.content) ? data.content : [];
  if (!content.length) throw new Error("Video này không có phụ đề gốc (CC).");
  return {
    source: allowAi ? "supadata-auto" : "supadata",
    title: `YouTube: ${videoId}`,
    raw: normalizeSegments(content, true),
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  // Fast on-demand batch translation for long videos (2h-8h+): POST { lines: [...] }
  if (req.method === "POST") {
    try {
      let body = req.body;
      if (typeof body === "string") body = JSON.parse(body);
      const lines = Array.isArray(body?.lines) ? body.lines.slice(0, 60) : [];
      if (!lines.length) return res.status(400).json({ error: "Thiếu danh sách câu cần dịch." });
      const translated = await translateBatchToVi(lines);
      return res.status(200).json({ translated });
    } catch (e) {
      return res.status(500).json({ error: "Lỗi dịch đoạn phụ đề: " + String(e?.message || e) });
    }
  }

  const parsedUrl = new URL(req.url || "/", "https://localhost");

  // Fast single-word dictionary + Vietnamese translation lookup (?word=...)
  const rawWord = String(req.query?.word || parsedUrl.searchParams.get("word") || "").trim();
  if (rawWord) {
    const cleanW = rawWord.replace(/[^a-zA-Z'\- ]/g, "").slice(0, 60).trim();
    if (!cleanW) return res.status(400).json({ error: "Từ không hợp lệ" });
    try {
      const [viArr, dictRes] = await Promise.all([
        translateChunk([cleanW]),
        fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(cleanW.toLowerCase())}`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      const entry = Array.isArray(dictRes) ? dictRes[0] : null;
      const ipa = entry?.phonetic || entry?.phonetics?.find((p) => p.text)?.text || "";
      const pos = entry?.meanings?.[0]?.partOfSpeech || "";
      const vi = viArr[0] || "";
      res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=604800");
      return res.status(200).json({ word: cleanW, ipa, pos, vi });
    } catch (_) {
      return res.status(200).json({ word: cleanW, ipa: "", pos: "", vi: "" });
    }
  }

  const rawV = String(req.query?.v || parsedUrl.searchParams.get("v") || "0D-vG9oiOvg").trim();
  const allowAi = String(req.query?.ai || parsedUrl.searchParams.get("ai") || "") === "1";
  const match = rawV.match(/[a-zA-Z0-9_-]{11}/);
  const videoId = match ? match[0] : "";
  if (!videoId) {
    return res.status(400).json({ error: "Video ID không hợp lệ." });
  }

  const apifyToken = process.env.APIFY_TOKEN;
  const supadataKey = process.env.SUPADATA_API_KEY;
  if (!apifyToken && !supadataKey) {
    return res.status(500).json({
      error: "Chưa cấu hình APIFY_TOKEN hoặc SUPADATA_API_KEY trên Vercel.",
    });
  }

  const errors = [];
  let result = null;

  if (allowAi && supadataKey) {
    try {
      result = await fetchFromSupadata(videoId, supadataKey, true);
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (!result && apifyToken && !allowAi) {
    try {
      result = await fetchFromApify(videoId, apifyToken);
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (!result && supadataKey) {
    try {
      result = await fetchFromSupadata(videoId, supadataKey, allowAi);
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (!result) {
    return res.status(404).json({
      error: errors.join(" | ") || "Không lấy được phụ đề cho video này.",
      canUseAi: Boolean(supadataKey && !allowAi),
    });
  }

  // No sentence limit! Supports 2h, 3h, 8h+ videos cleanly.
  // Translate first 80 cues immediately (~1.5s) and let frontend translate further windows on demand!
  const merged = mergeIntoSentences(result.raw);
  const INITIAL_TRANSLATE = 80;
  const initialVi = await translateBatchToVi(merged.slice(0, INITIAL_TRANSLATE).map((c) => c.en));
  const cues = merged.map((c, idx) => ({
    start: Number(c.start.toFixed(2)),
    end: Number(c.end.toFixed(2)),
    en: c.en,
    vi: idx < INITIAL_TRANSLATE ? (initialVi[idx] || "") : "",
  }));

  res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=604800");
  return res.status(200).json({
    title: result.title,
    videoId,
    source: result.source,
    translatedCount: cues.filter((c) => c.vi).length,
    cues,
  });
}
