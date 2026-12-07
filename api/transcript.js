const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function decodeEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchInnertube(videoId, client, userAgent) {
  try {
    const res = await fetch(
      "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": userAgent,
          "Accept-Language": "en-US,en;q=0.9",
        },
        body: JSON.stringify({ context: { client }, videoId }),
      }
    );
    if (!res.ok) return null;
    const json = await res.json();
    const tracks =
      json?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (Array.isArray(tracks) && tracks.length) {
      return {
        title: json?.videoDetails?.title || `YouTube: ${videoId}`,
        tracks,
      };
    }
    return { reason: json?.playabilityStatus?.reason || json?.playabilityStatus?.status || "" };
  } catch (_) {
    return null;
  }
}

async function getPlayerData(videoId) {
  const clients = [
    [
      { hl: "en", gl: "US", clientName: "IOS", clientVersion: "19.29.1", deviceMake: "Apple", deviceModel: "iPhone16,2" },
      "com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)",
    ],
    [
      { hl: "en", gl: "US", clientName: "WEB_EMBEDDED_PLAYER", clientVersion: "1.20240723.01.00" },
      UA,
    ],
    [
      { hl: "en", gl: "US", clientName: "ANDROID", clientVersion: "19.09.37", androidSdkVersion: 30 },
      "com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip",
    ],
  ];

  let lastReason = "";
  for (const [client, ua] of clients) {
    const data = await fetchInnertube(videoId, client, ua);
    if (data?.tracks?.length) return data;
    if (data?.reason) lastReason = data.reason;
  }

  try {
    const pageRes = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    });
    const html = await pageRes.text();
    const match = html.match(
      /ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;\s*(?:var\s+meta|<\/script>)/s
    );
    if (match) {
      const player = JSON.parse(match[1]);
      const tracks =
        player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      if (tracks.length) {
        return { title: player?.videoDetails?.title || `YouTube: ${videoId}`, tracks };
      }
    }
  } catch (_) {}

  return { title: `YouTube: ${videoId}`, tracks: [], reason: lastReason };
}

function pickTrack(tracks, langPrefix) {
  const manual = tracks.find(
    (t) => t.languageCode?.startsWith(langPrefix) && t.kind !== "asr"
  );
  if (manual) return manual;
  return tracks.find((t) => t.languageCode?.startsWith(langPrefix)) || null;
}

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

async function fetchTrackCues(baseUrl) {
  const url = baseUrl.includes("fmt=") ? baseUrl : `${baseUrl}&fmt=json3`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  const text = await res.text();

  if (text.trim().startsWith("{")) {
    const data = JSON.parse(text);
    const raw = [];
    for (const ev of data.events || []) {
      if (!ev.segs || typeof ev.tStartMs !== "number") continue;
      const line = decodeEntities(ev.segs.map((s) => s.utf8 || "").join(""));
      if (!line) continue;
      const start = ev.tStartMs / 1000;
      const dur = (ev.dDurationMs || 3000) / 1000;
      raw.push({ start, end: start + dur, text: line });
    }
    return mergeIntoSentences(raw);
  }

  const raw = [];
  const regex = /<text\s+start="([\d.]+)"(?:\s+dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const start = parseFloat(m[1]);
    const dur = parseFloat(m[2] || "3");
    const line = decodeEntities(m[3]);
    if (line) raw.push({ start, end: start + dur, text: line });
  }
  return mergeIntoSentences(raw);
}

async function translateBatchToVi(lines) {
  const results = new Array(lines.length).fill("");
  const CHUNK_SIZE = 25;
  const SEP = "\n@@\n";

  for (let i = 0; i < lines.length; i += CHUNK_SIZE) {
    const slice = lines.slice(i, i + CHUNK_SIZE);
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t&q=${encodeURIComponent(slice.join(SEP))}`;
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (!res.ok) continue;
      const data = await res.json();
      const translatedFull = (data?.[0] || []).map((seg) => seg?.[0] || "").join("");
      const parts = translatedFull.split(/\s*@@\s*/);
      for (let j = 0; j < slice.length; j++) {
        results[i + j] = (parts[j] || "").trim();
      }
    } catch (_) {}
  }
  return results;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();

  const parsedUrl = new URL(req.url || "/", "https://localhost");
  const videoId = String(req.query?.v || parsedUrl.searchParams.get("v") || "").trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: "Video ID không hợp lệ." });
  }

  try {
    const { title, tracks, reason } = await getPlayerData(videoId);
    if (!tracks.length) {
      return res.status(404).json({
        error: reason
          ? `YouTube chặn IP máy chủ Vercel (${reason}).`
          : "Video này không có phụ đề (CC) trên YouTube.",
      });
    }

    const enTrack = pickTrack(tracks, "en") || tracks[0];
    const enCues = await fetchTrackCues(enTrack.baseUrl);
    if (!enCues.length) {
      return res.status(404).json({ error: "Không đọc được nội dung phụ đề." });
    }

    const capped = enCues.slice(0, 350);
    const viLines = await translateBatchToVi(capped.map((c) => c.en));
    const cues = capped.map((c, idx) => ({
      start: Number(c.start.toFixed(2)),
      end: Number(c.end.toFixed(2)),
      en: c.en,
      vi: viLines[idx] || "",
    }));

    res.setHeader("Cache-Control", "s-maxage=3600, stale-while-revalidate=86400");
    return res.status(200).json({ title, videoId, cues });
  } catch (err) {
    return res.status(500).json({ error: "Lỗi máy chủ: " + String(err?.message || err) });
  }
}
