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

async function translateLinesWithGemini(lines, geminiKey) {
  const CHUNK_SIZE = 45;
  const out = [];
  for (let i = 0; i < lines.length; i += CHUNK_SIZE) {
    const slice = lines.slice(i, i + CHUNK_SIZE).map((s) => String(s || "").replace(/[\r\n]+/g, " ").trim());
    const prompt = [
      "Translate each English subtitle line in this JSON array into natural, conversational Vietnamese.",
      `Return ONLY a valid JSON array of exactly ${slice.length} strings in the exact same order. No markdown fences.`,
      JSON.stringify(slice)
    ].join("\n");
    const gem = await callGeminiWithAutoModel(
      geminiKey,
      [{ role: "user", parts: [{ text: prompt }] }],
      { temperature: 0.15, responseMimeType: "application/json" }
    );
    const parsed = JSON.parse(gem.text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
    if (!Array.isArray(parsed) || parsed.length !== slice.length) {
      throw new Error("Gemini trả về sai số lượng dòng dịch.");
    }
    for (const item of parsed) out.push(String(item || "").trim());
  }
  return out;
}

async function translateLinesSmart(lines) {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey && lines.length <= 90) {
    try {
      const aiVi = await translateLinesWithGemini(lines, geminiKey);
      if (aiVi.some(Boolean)) return aiVi;
    } catch (_) {}
  }
  return translateBatchToVi(lines);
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


function getScrapeDoToken() {
  return (
    process.env.SCRAPEDO_API_KEY ||
    process.env.SCRAPE_DO_API_KEY ||
    process.env.SCRAPEDO_TOKEN ||
    process.env.SCRAPE_DO_TOKEN ||
    ""
  ).trim();
}

function decodeHtmlEntitiesBasic(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseYouTubeCaptionPayload(textBody) {
  const trimmed = String(textBody || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{")) {
    try {
      const capJson = JSON.parse(trimmed);
      const events = Array.isArray(capJson?.events) ? capJson.events : [];
      const raw = [];
      for (const ev of events) {
        if (!Array.isArray(ev?.segs)) continue;
        const text = ev.segs
          .map((s) => (typeof s?.utf8 === "string" ? s.utf8 : ""))
          .join("")
          .replace(/\s+/g, " ")
          .trim();
        if (!text) continue;
        const start = Number(ev.tStartMs || 0) / 1000;
        const dur = Math.max(0.4, Number(ev.dDurationMs || 2500) / 1000);
        raw.push({ start, end: start + dur, text });
      }
      if (raw.length) return raw;
    } catch (_) {}
  }

  // XML SRV3 format (YouTube ANDROID default): <p t="1230" d="2500"><s>Hello </s><s>world</s></p>
  const srv3 = [];
  const pRe = /<p\s+[^>]*t="([0-9]+)"[^>]*(?:d="([0-9]+)")?[^>]*>([\s\S]*?)<\/p>/gi;
  let m;
  while ((m = pRe.exec(trimmed)) !== null) {
    const start = Number(m[1] || 0) / 1000;
    const dur = Math.max(0.4, Number(m[2] || 2500) / 1000);
    const text = decodeHtmlEntitiesBasic(m[3].replace(/<[^>]+>/g, " "));
    if (text) srv3.push({ start, end: start + dur, text });
  }
  if (srv3.length) return srv3;

  // XML SRV1 format: <text start="1.23" dur="2.5">Hello</text>
  const srv1 = [];
  const tRe = /<text\s+[^>]*start="([0-9.]+)"[^>]*(?:dur="([0-9.]+)")?[^>]*>([\s\S]*?)<\/text>/gi;
  while ((m = tRe.exec(trimmed)) !== null) {
    const start = Number(m[1] || 0);
    const dur = Math.max(0.4, Number(m[2] || 2.5));
    const text = decodeHtmlEntitiesBasic(m[3].replace(/<[^>]+>/g, " "));
    if (text) srv1.push({ start, end: start + dur, text });
  }
  return srv1;
}

function extractBalancedJsonObject(html, marker) {
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf("{", idx + marker.length);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
    } else {
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(start, i + 1));
          } catch (_) {
            return null;
          }
        }
      }
    }
  }
  return null;
}

async function fetchFromScrapeDo(videoId, token) {
  const sessionId = Math.floor(Math.random() * 900000) + 10000;
  const androidUa = "com.google.android.youtube/20.10.38 (Linux; U; Android 14)";
  const playerTarget = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
  // Use Scrape.do residential proxy (super=true) + US geo + sticky sessionId to bypass YouTube datacenter LOGIN_REQUIRED block
  const playerProxyUrl = `https://api.scrape.do/?token=${encodeURIComponent(token)}&super=true&geoCode=us&sessionId=${sessionId}&extraHeaders=true&url=${encodeURIComponent(playerTarget)}`;

  const playerRes = await fetch(playerProxyUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "sd-content-type": "application/json",
      "sd-user-agent": androidUa,
    },
    body: JSON.stringify({
      videoId,
      context: {
        client: {
          clientName: "ANDROID",
          clientVersion: "20.10.38",
          androidSdkVersion: 34,
          hl: "en",
          gl: "US",
        },
      },
    }),
  });
  if (!playerRes.ok) {
    throw new Error(`Scrape.do player HTTP ${playerRes.status}`);
  }
  let player = null;
  try {
    player = await playerRes.json();
  } catch (_) {
    throw new Error("Scrape.do player: không phải JSON hợp lệ.");
  }

  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks) || tracks.length === 0) {
    const pStatus = player?.playabilityStatus?.status || "";
    const pReason = player?.playabilityStatus?.reason || "";
    throw new Error(`Scrape.do: không thấy captionTracks (${pStatus} ${pReason}).`.trim());
  }
  const manualEn = tracks.find((t) => /^en(-|$)/i.test(t.languageCode || "") && t.kind !== "asr");
  const asrEn = tracks.find((t) => /^en(-|$)/i.test(t.languageCode || ""));
  const chosen = manualEn || asrEn || tracks[0];
  if (!chosen?.baseUrl) {
    throw new Error("Scrape.do: thiếu baseUrl phụ đề.");
  }
  const capUrl = chosen.baseUrl.replace(/([?&])fmt=[^&]*/gi, "$1").replace(/[?&]+$/, "") + (chosen.baseUrl.includes("?") ? "&fmt=json3" : "?fmt=json3");

  // 1) Try direct caption fetch first (0 extra Scrape.do credits)
  let raw = [];
  try {
    const directRes = await fetch(capUrl, { headers: { "User-Agent": androidUa } });
    if (directRes.ok) {
      raw = parseYouTubeCaptionPayload(await directRes.text());
    }
  } catch (_) {}

  // 2) Fallback via Scrape.do residential sticky session (exact same IP)
  if (!raw.length) {
    const proxyCapUrl = `https://api.scrape.do/?token=${encodeURIComponent(token)}&super=true&geoCode=us&sessionId=${sessionId}&extraHeaders=true&url=${encodeURIComponent(capUrl)}`;
    const proxyCapRes = await fetch(proxyCapUrl, {
      headers: { "sd-user-agent": androidUa },
    });
    if (!proxyCapRes.ok) {
      throw new Error(`Scrape.do caption HTTP ${proxyCapRes.status}`);
    }
    raw = parseYouTubeCaptionPayload(await proxyCapRes.text());
  }

  if (!raw.length) {
    throw new Error("Scrape.do: phụ đề rỗng.");
  }
  return {
    source: "scrape.do",
    title: player?.videoDetails?.title || "",
    lang: chosen.languageCode || "en",
    raw,
  };
}

async function fetchYouTubeTranscriptDirect(videoId) {
  const playerRes = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
    },
    body: JSON.stringify({
      videoId,
      context: {
        client: {
          clientName: "ANDROID",
          clientVersion: "20.10.38",
          androidSdkVersion: 34,
          hl: "en",
          gl: "US",
        },
      },
    }),
  });
  if (!playerRes.ok) {
    throw new Error(`YouTube direct HTTP ${playerRes.status}`);
  }
  const data = await playerRes.json();
  const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new Error("YouTube direct: không thấy captionTracks.");
  }
  const manualEn = tracks.find((t) => /^en(-|$)/i.test(t.languageCode || "") && t.kind !== "asr");
  const asrEn = tracks.find((t) => /^en(-|$)/i.test(t.languageCode || ""));
  const chosen = manualEn || asrEn || tracks[0];
  if (!chosen?.baseUrl) {
    throw new Error("YouTube direct: thiếu baseUrl phụ đề.");
  }
  const capUrl = chosen.baseUrl.replace(/([?&])fmt=[^&]*/gi, "$1").replace(/[?&]+$/, "") + (chosen.baseUrl.includes("?") ? "&fmt=json3" : "?fmt=json3");
  const capRes = await fetch(capUrl, {
    headers: { "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14)" },
  });
  if (!capRes.ok) {
    throw new Error(`YouTube direct caption HTTP ${capRes.status}`);
  }
  const raw = parseYouTubeCaptionPayload(await capRes.text());
  if (!raw.length) {
    throw new Error("YouTube direct: phụ đề rỗng.");
  }
  return {
    source: "youtube-direct",
    title: data?.videoDetails?.title || "",
    lang: chosen.languageCode || "en",
    raw,
  };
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

function isDirectMediaUrl(url) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  // Exclude raw social page links (not direct CDN media files)
  if (/^https?:\/\/(www\.|m\.)?(facebook\.com\/(reel|watch|share|plugins)|instagram\.com\/(reel|reels|p|tv)|tiktok\.com\/@|x\.com\/|twitter\.com\/)/i.test(url)) {
    return false;
  }
  return true;
}

function extractMediaUrlsFromApifyRow(row) {
  if (!row || typeof row !== "object") return { title: "", audioUrl: null, videoUrl: null, transcribeUrl: null };
  const root = row.result && typeof row.result === "object" ? row.result : row.data && typeof row.data === "object" ? row.data : row;
  const title = String(root.title || row.title || root.caption || root.description || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);

  const medias =
    (Array.isArray(root.medias) && root.medias) ||
    (Array.isArray(row.medias) && row.medias) ||
    (Array.isArray(root.formats) && root.formats) ||
    [];

  const audioCandidates = [];
  const videoCandidates = [];

  for (const m of medias) {
    const u = m?.url || m?.downloadUrl || m?.download_url;
    if (!isDirectMediaUrl(u)) continue;
    const type = String(m.type || m.mimeType || "").toLowerCase();
    const ext = String(m.extension || m.ext || "").toLowerCase();
    const quality = String(m.quality || m.format_note || "").toLowerCase();
    const isNoAudioVideo =
      m.audioAvailable === false ||
      /no[\s_-]*audio|muted|video[\s_-]*only/i.test(quality);
    const isAudio =
      !isNoAudioVideo &&
      (type.includes("audio") ||
        ["mp3", "m4a", "ogg", "wav", "opus"].includes(ext) ||
        m.is_audio === true ||
        /\baudio\b/i.test(quality));
    const isImage =
      type.includes("image") || ["jpg", "jpeg", "png", "webp", "gif"].includes(ext);

    if (isImage) continue;
    if (isAudio) {
      audioCandidates.push({ url: u, ext, quality, size: Number(m.data_size || m.size || 0) });
    } else if (!isNoAudioVideo) {
      const isSd = /\bsd\b|360|480|low|water/i.test(quality);
      const isHd = /\bhd\b|720|1080|high|no_watermark/i.test(quality);
      videoCandidates.push({ url: u, ext, quality, isSd, isHd, size: Number(m.data_size || m.size || 0) });
    }
  }

  // Fallback to flat fields if medias array wasn't populated
  const flatAudio = [root.audioUrl, root.audio_url, root.audio, row.audioUrl, row.audio_url].find(isDirectMediaUrl);
  if (flatAudio && !audioCandidates.length) {
    audioCandidates.push({ url: flatAudio, ext: "m4a", quality: "audio", size: 0 });
  }
  const flatVideos = [
    { url: root.hd || row.hd || root.hd_url || row.hd_url, isHd: true, isSd: false },
    { url: root.sd || row.sd || root.sd_url || row.sd_url, isHd: false, isSd: true },
    { url: root.videoUrl || root.video_url || root.video || root.mediaUrl || root.media_url || root.direct_url || root.downloadUrl || root.download_url || root.src, isHd: false, isSd: false },
    { url: row.videoUrl || row.video_url || row.video || row.mediaUrl || row.media_url || row.direct_url || row.downloadUrl || row.download_url || row.src, isHd: false, isSd: false },
  ].filter((v) => isDirectMediaUrl(v.url));

  for (const fv of flatVideos) {
    if (!videoCandidates.some((c) => c.url === fv.url)) {
      videoCandidates.push({ url: fv.url, ext: "mp4", quality: fv.isHd ? "hd" : fv.isSd ? "sd" : "", isHd: fv.isHd, isSd: fv.isSd, size: 0 });
    }
  }

  // Deep recursive scan across nested objects/arrays (handles video_versions, items, downloadUrl, KV store MP4s)
  if (!videoCandidates.length && !audioCandidates.length) {
    const deepUrls = [];
    const seenKeys = new Set();
    const walk = (node, depth = 0) => {
      if (!node || depth > 5 || deepUrls.length >= 8) return;
      if (typeof node === "string") {
        if (
          isDirectMediaUrl(node) &&
          !seenKeys.has(node) &&
          !/(thumb|avatar|profile|cover|poster|_s\.jpg|\.jpg|\.jpeg|\.png|\.webp)(\?|$)/i.test(node) &&
          /(mp4|m4a|mp3|webm|video|audio|cdninstagram|fbcdn|tiktokcdn|scontent|key-value-stores)/i.test(node)
        ) {
          seenKeys.add(node);
          deepUrls.push(node);
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
      } else if (typeof node === "object") {
        for (const k of Object.keys(node)) {
          if (/thumb|cover|image|avatar|profile|caption|comment/i.test(k)) continue;
          walk(node[k], depth + 1);
        }
      }
    };
    walk(row, 0);
    for (const du of deepUrls) {
      if (/\.(m4a|mp3|ogg|wav)(\?|$)/i.test(du)) {
        audioCandidates.push({ url: du, ext: "m4a", quality: "audio", size: 0 });
      } else {
        videoCandidates.push({ url: du, ext: "mp4", quality: "deep", isHd: false, isSd: false, size: 0 });
      }
    }
  }

  // Best video for browser playback: prefer HD or first MP4 with sound
  const bestPlayVideo =
    videoCandidates.find((v) => v.isHd) ||
    videoCandidates[0] ||
    null;

  // Best media for Groq Whisper: prefer lightweight audio-only stream, else SD MP4 (smaller -> fast & under 25MB)
  const bestAudio = audioCandidates[0] || null;
  const smallestVideo =
    videoCandidates.find((v) => v.isSd) ||
    videoCandidates[videoCandidates.length - 1] ||
    bestPlayVideo;

  const uniqueVideoUrls = [];
  if (bestPlayVideo) uniqueVideoUrls.push(bestPlayVideo.url);
  for (const v of videoCandidates) {
    if (!uniqueVideoUrls.includes(v.url) && uniqueVideoUrls.length < 3) uniqueVideoUrls.push(v.url);
  }

  return {
    title,
    audioUrl: bestAudio ? bestAudio.url : null,
    videoUrl: bestPlayVideo ? bestPlayVideo.url : null,
    videoUrls: uniqueVideoUrls,
    transcribeUrl: (bestAudio && bestAudio.url) || (smallestVideo && smallestVideo.url) || null,
  };
}

async function runApifyActor(actor, payload, token) {
  const endpoint = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?timeout=35`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Apify ${actor} (${res.status}): ${errText.slice(0, 100)}`);
  }
  const items = await res.json();
  const row = Array.isArray(items) ? items[0] : items;
  if (!row) throw new Error("Apify không trả về dữ liệu.");
  const extracted = extractMediaUrlsFromApifyRow(row);
  if (!extracted.transcribeUrl && !extracted.videoUrl) {
    throw new Error(row.error ? String(row.error).slice(0, 100) : "Không tìm thấy luồng media.");
  }
  return extracted;
}

async function fetchSocialMediaFromApify(resolvedUrl, token) {
  const attempts = [];
  const primaryActor = process.env.APIFY_SOCIAL_ACTOR || "easyapi~all-in-one-media-downloader";
  attempts.push({ actor: primaryActor, payload: { link: resolvedUrl } });

  if (/instagram\.com/i.test(resolvedUrl)) {
    attempts.push({ actor: "easyapi~instagram-reels-downloader", payload: { links: [resolvedUrl] } });
    attempts.push({ actor: "logiover~instagram-media-downloader", payload: { startUrls: [{ url: resolvedUrl }] } });
  } else if (/facebook\.com|fb\.watch/i.test(resolvedUrl)) {
    attempts.push({ actor: "deepmine~facebook-video-downloader", payload: { videoUrls: [resolvedUrl] } });
  }

  const errs = [];
  for (const att of attempts) {
    try {
      return await runApifyActor(att.actor, att.payload, token);
    } catch (e) {
      errs.push(String(e?.message || e));
    }
  }
  throw new Error(errs.join(" ; ") || "Không tìm thấy luồng âm thanh/video công khai từ link này.");
}

function guessAudioMeta(mediaUrl, contentType) {
  const ct = String(contentType || "").toLowerCase();
  const lowUrl = String(mediaUrl || "").toLowerCase();
  if (ct.includes("mpeg") || lowUrl.includes(".mp3")) return { mime: "audio/mpeg", filename: "audio.mp3" };
  if (ct.includes("m4a") || ct.includes("mp4a") || lowUrl.includes(".m4a")) return { mime: "audio/mp4", filename: "audio.m4a" };
  if (ct.includes("webm") || lowUrl.includes(".webm")) return { mime: "audio/webm", filename: "audio.webm" };
  if (ct.includes("ogg") || lowUrl.includes(".ogg")) return { mime: "audio/ogg", filename: "audio.ogg" };
  if (ct.includes("wav") || lowUrl.includes(".wav")) return { mime: "audio/wav", filename: "audio.wav" };
  return { mime: "video/mp4", filename: "video.mp4" };
}

async function transcribeMediaWithGroq(mediaUrl, groqKey) {
  const endpoint = "https://api.groq.com/openai/v1/audio/transcriptions";

  const parseGroqJson = (data) => {
    const segs = Array.isArray(data?.segments) && data.segments.length
      ? data.segments
      : data?.text
        ? [{ start: 0, end: 15, text: data.text }]
        : [];
    if (!segs.length) throw new Error("Groq Whisper không nghe thấy lời thoại trong video.");
    return {
      source: "apify+groq-whisper",
      raw: normalizeSegments(segs, false),
    };
  };

  // Attempt 1: Pass direct media URL to Groq (fast, zero Vercel bandwidth/size limit)
  try {
    const formUrl = new FormData();
    formUrl.append("model", "whisper-large-v3-turbo");
    formUrl.append("url", mediaUrl);
    formUrl.append("response_format", "verbose_json");
    formUrl.append("timestamp_granularities[]", "segment");

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${groqKey}` },
      body: formUrl,
    });
    if (res.ok) {
      const data = await res.json();
      return parseGroqJson(data);
    }
    // If rate-limited or invalid API key, surface immediately instead of retrying
    if (res.status === 401 || res.status === 429) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Groq (${res.status}): ${errText.slice(0, 140)}`);
    }
  } catch (e) {
    if (/Groq \((401|429)\)/.test(String(e?.message || ""))) throw e;
  }

  // Attempt 2: Download media on Vercel server with browser headers, then upload to Groq
  const mediaRes = await fetch(mediaUrl, {
    method: "GET",
    redirect: "follow",
    headers: {
      "User-Agent": UA,
      Accept: "*/*",
    },
  });
  if (!mediaRes.ok) {
    throw new Error(`Không tải được file media từ CDN (${mediaRes.status}).`);
  }

  const MAX_BYTES = 24.5 * 1024 * 1024;
  const contentLen = Number(mediaRes.headers.get("content-length") || 0);
  if (contentLen > MAX_BYTES) {
    throw new Error("Video quá nặng (>24MB) cho gói Groq miễn phí.");
  }

  const buf = await mediaRes.arrayBuffer();
  if (!buf.byteLength) {
    throw new Error("File media tải về bị rỗng.");
  }
  if (buf.byteLength > MAX_BYTES) {
    throw new Error("Video quá nặng (>24MB) cho gói Groq miễn phí.");
  }

  const { mime, filename } = guessAudioMeta(mediaUrl, mediaRes.headers.get("content-type"));
  const formFile = new FormData();
  formFile.append("model", "whisper-large-v3-turbo");
  formFile.append("response_format", "verbose_json");
  formFile.append("timestamp_granularities[]", "segment");
  formFile.append("file", new Blob([buf], { type: mime }), filename);

  const groqRes = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${groqKey}` },
    body: formFile,
  });
  if (!groqRes.ok) {
    const errText = await groqRes.text().catch(() => "");
    throw new Error(`Groq (${groqRes.status}): ${errText.slice(0, 140)}`);
  }

  const data = await groqRes.json();
  return parseGroqJson(data);
}

async function fetchFromSupadata(targetUrlOrId, apiKey, allowAi = false) {
  const mode = allowAi ? "auto" : "native";
  const fullUrl = /^https?:\/\//i.test(targetUrlOrId)
    ? targetUrlOrId
    : `https://youtu.be/${targetUrlOrId}`;
  const supaUrl = `https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(fullUrl)}&mode=${mode}`;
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
          title: /^https?:\/\//i.test(targetUrlOrId) ? targetUrlOrId : `YouTube: ${targetUrlOrId}`,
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
    title: /^https?:\/\//i.test(targetUrlOrId) ? targetUrlOrId : `YouTube: ${targetUrlOrId}`,
    raw: normalizeSegments(content, true),
  };
}

function extractVideosFromContents(obj, out = [], seen = new Set()) {
  if (!obj || typeof obj !== "object" || out.length >= 16) return out;
  if (obj.videoRenderer && obj.videoRenderer.videoId) {
    const v = obj.videoRenderer;
    const id = v.videoId;
    if (!seen.has(id)) {
      seen.add(id);
      const title = v.title?.runs?.map((r) => r.text).join("") || v.title?.simpleText || "";
      const channel = v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || "";
      const duration = v.lengthText?.simpleText || v.lengthText?.runs?.[0]?.text || "";
      const views = v.shortViewCountText?.simpleText || "";
      if (title) {
        out.push({
          videoId: id,
          title,
          channel,
          duration,
          views,
          thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        });
      }
    }
    return out;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      extractVideosFromContents(item, out, seen);
      if (out.length >= 16) break;
    }
  } else {
    for (const k of Object.keys(obj)) {
      if (k === "thumbnail" || k === "trackingParams") continue;
      extractVideosFromContents(obj[k], out, seen);
      if (out.length >= 16) break;
    }
  }
  return out;
}

async function searchYouTubeVideos(query) {
  // 1) Try YouTube Innertube WEB search API
  try {
    const res = await fetch("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        "Accept-Language": "en-US,en;q=0.9",
      },
      body: JSON.stringify({
        context: {
          client: { hl: "en", gl: "US", clientName: "WEB", clientVersion: "2.20240726.00.00" },
        },
        query,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      const vids = extractVideosFromContents(data);
      if (vids.length) return vids;
    }
  } catch (_) {}

  // 2) Fallback: scrape youtube.com/results HTML ytInitialData
  try {
    const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    });
    if (res.ok) {
      const html = await res.text();
      const m = html.match(/var ytInitialData\s*=\s*(\{.+?\})\s*;\s*<\/script>/s);
      if (m) {
        const data = JSON.parse(m[1]);
        const vids = extractVideosFromContents(data);
        if (vids.length) return vids;
      }
    }
  } catch (_) {}

  return [];
}

async function resolveSocialUrl(rawUrl) {
  // Strip noisy tracking params (?igsh=, ?utm_source=, etc.) on Instagram
  let cleanedUrl = rawUrl;
  try {
    const cu = new URL(rawUrl);
    if (cu.hostname.includes("instagram.com") && !cu.pathname.includes("/share/")) {
      return `${cu.origin}${cu.pathname}`;
    }
  } catch (_) {}

  const needsUnwrap = /(facebook\.com\/share\/|instagram\.com\/share\/|fb\.watch|vt\.tiktok\.com|vm\.tiktok\.com|t\.co\/)/i.test(cleanedUrl);
  if (!needsUnwrap) return cleanedUrl;
  try {
    const res = await fetch(rawUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    let finalUrl = res.url || rawUrl;
    let u = new URL(finalUrl);

    // If Facebook bounced to /login/?next=..., unwrap the real reel/video URL from ?next=
    if (u.hostname.includes("facebook.com") && u.pathname.includes("/login") && u.searchParams.get("next")) {
      finalUrl = u.searchParams.get("next");
      u = new URL(finalUrl);
    }

    if (u.hostname.includes("facebook.com")) {
      const vid = u.searchParams.get("v");
      if (vid) return `https://www.facebook.com/watch/?v=${vid}`;
      // Normalize m.facebook.com -> www.facebook.com for embed plugin
      return `https://www.facebook.com${u.pathname}`;
    }
    return `${u.origin}${u.pathname}`;
  } catch (_) {
    return rawUrl;
  }
}

function buildSocialEmbedUrl(finalUrl) {
  try {
    const u = new URL(finalUrl);
    const host = u.hostname.replace(/^(www\.|m\.)/, "").toLowerCase();
    if (host.includes("tiktok.com")) {
      const m = u.pathname.match(/\/video\/(\d+)/);
      return m ? `https://www.tiktok.com/embed/v2/${m[1]}` : null;
    }
    if (host.includes("instagram.com")) {
      const m = u.pathname.match(/\/(reel|reels|p|tv)\/([a-zA-Z0-9_-]+)/);
      return m ? `https://www.instagram.com/${m[1] === "reels" ? "reel" : m[1]}/${m[2]}/embed/` : null;
    }
    if (host.includes("facebook.com")) {
      const reelMatch = u.pathname.match(/\/reel\/(\d+)/);
      const embedTarget = reelMatch
        ? `https://www.facebook.com/watch/?v=${reelMatch[1]}`
        : finalUrl;
      return `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(embedTarget)}&show_text=false`;
    }
  } catch (_) {}
  return null;
}

function isAllowedMediaProxyHost(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return (
      h.endsWith(".fbcdn.net") ||
      h.endsWith(".cdninstagram.com") ||
      h.endsWith(".tiktokcdn.com") ||
      h.endsWith(".tiktokcdn-us.com") ||
      h.endsWith(".tiktokv.com") ||
      h.endsWith(".twimg.com") ||
      h.endsWith(".akamaized.net") ||
      h.endsWith(".cloudfront.net") ||
      h.endsWith(".apify.com") ||
      h === "drive.google.com" ||
      h === "drive.usercontent.google.com" ||
      h.endsWith(".googleusercontent.com")
    );
  } catch (_) {
    return false;
  }
}

const driveUrlCache = new Map();
async function resolveGoogleDriveDirectUrl(fileId) {
  const cached = driveUrlCache.get(fileId);
  if (cached && Date.now() - cached.ts < 20 * 60 * 1000) return cached.url;

  const baseUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
  try {
    const probe = await fetch(baseUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": UA, Range: "bytes=0-1023" },
    });
    const ct = String(probe.headers.get("content-type") || "").toLowerCase();
    if (probe.ok && !ct.includes("text/html")) {
      const resolved = probe.url || baseUrl;
      driveUrlCache.set(fileId, { url: resolved, ts: Date.now() });
      return resolved;
    }
    if (ct.includes("text/html")) {
      const html = await probe.text();
      const confirmMatch = html.match(/confirm=([0-9A-Za-z_-]+)/) || html.match(/name="confirm"\s+value="([^"]+)"/);
      const uuidMatch = html.match(/name="uuid"\s+value="([^"]+)"/);
      if (confirmMatch) {
        let nextUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=${encodeURIComponent(confirmMatch[1])}`;
        if (uuidMatch) nextUrl += `&uuid=${encodeURIComponent(uuidMatch[1])}`;
        driveUrlCache.set(fileId, { url: nextUrl, ts: Date.now() });
        return nextUrl;
      }
    }
  } catch (_) {}
  return baseUrl;
}

// ==================== GEMINI AUTO-MODEL SCANNER & CLIENT ====================
let cachedGeminiModels = { models: [], ts: 0 };

function scoreGeminiModelName(name) {
  const id = String(name || "").toLowerCase();
  if (!id.includes("gemini")) return -1;
  if (/(embedding|imagen|veo|tts|image|aqa|robotics|computer-use|deep-research)/.test(id)) return -1;
  let score = 0;
  // Prefer Flash models (fast, high free-tier quota, multimodal audio/video)
  if (id.includes("flash-lite")) score += 450;
  else if (id.includes("flash")) score += 600;
  else if (id.includes("pro")) score += 300;
  // Prefer higher version numbers (e.g. 3.8 > 3.5 > 2.5 > 2.0 > 1.5)
  const verMatch = id.match(/gemini-(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = parseInt(verMatch[1], 10) || 0;
    const minor = parseInt(verMatch[2] || "0", 10) || 0;
    score += major * 100 + minor * 10;
  }
  // Prefer stable over preview/exp/latest-alias slightly, unless preview is newer major version
  if (id.includes("latest")) score += 15;
  if (id.includes("exp") || id.includes("preview")) score -= 25;
  if (id.includes("001") || id.includes("002")) score += 5;
  return score;
}

async function listAvailableGeminiModels(geminiKey) {
  if (cachedGeminiModels.models.length && Date.now() - cachedGeminiModels.ts < 30 * 60 * 1000) {
    return cachedGeminiModels.models;
  }
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini Models (${res.status}): ${errText.slice(0, 120)}`);
  }
  const data = await res.json();
  const rawList = Array.isArray(data?.models) ? data.models : [];
  const ranked = rawList
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => ({
      name: m.name, // e.g. "models/gemini-2.5-flash"
      shortName: String(m.name || "").replace(/^models\//, ""),
      score: scoreGeminiModelName(m.name),
    }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) {
    throw new Error("Không tìm thấy phiên bản Gemini generateContent khả dụng cho API key này.");
  }
  cachedGeminiModels = { models: ranked, ts: Date.now() };
  return ranked;
}

async function callGeminiWithAutoModel(geminiKey, contents, generationConfig = {}) {
  const models = await listAvailableGeminiModels(geminiKey);
  const errors = [];
  // Try top 3 highest-ranked available models automatically if one hits 429/404
  for (const m of models.slice(0, 3)) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/${m.name}:generateContent?key=${encodeURIComponent(geminiKey)}`;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents, generationConfig }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        errors.push(`${m.shortName}(${res.status}): ${errText.slice(0, 90)}`);
        if (res.status === 400 || res.status === 401 || res.status === 403) break;
        continue;
      }
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      if (text.trim()) {
        return { model: m.shortName, text: text.trim() };
      }
    } catch (e) {
      errors.push(`${m.shortName}: ${String(e?.message || e)}`);
    }
  }
  throw new Error(errors.join(" | ") || "Gemini không trả về kết quả.");
}

async function transcribeMediaWithGemini(mediaUrl, geminiKey) {
  const mediaRes = await fetch(mediaUrl, {
    method: "GET",
    redirect: "follow",
    headers: { "User-Agent": UA, Accept: "*/*" },
  });
  if (!mediaRes.ok) {
    throw new Error(`Không tải được media cho Gemini (${mediaRes.status}).`);
  }
  const MAX_GEMINI_BYTES = 45 * 1024 * 1024;
  const contentLen = Number(mediaRes.headers.get("content-length") || 0);
  if (contentLen > MAX_GEMINI_BYTES) {
    throw new Error("Video quá nặng (>45MB) để xử lý trong giới hạn 60s của Vercel.");
  }
  const buf = await mediaRes.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > MAX_GEMINI_BYTES) {
    throw new Error("File media rỗng hoặc quá nặng (>45MB) cho Vercel 60s.");
  }
  const ct = String(mediaRes.headers.get("content-type") || "video/mp4").split(";")[0].trim();
  const mimeType = ct.startsWith("audio/") || ct.startsWith("video/") ? ct : "video/mp4";

  // Upload to Gemini Files API (supports up to 2GB, fast and clean)
  const startRes = await fetch(
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(geminiKey)}`,
    {
      method: "POST",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(buf.byteLength),
        "X-Goog-Upload-Header-Content-Type": mimeType,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: "practisefly_media" } }),
    }
  );
  if (!startRes.ok) {
    throw new Error(`Gemini Files init (${startRes.status})`);
  }
  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("Không nhận được URL upload của Gemini Files.");

  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": String(buf.byteLength),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: buf,
  });
  if (!uploadRes.ok) throw new Error(`Gemini upload (${uploadRes.status})`);
  const uploadJson = await uploadRes.json();
  let fileObj = uploadJson?.file;
  if (!fileObj?.uri) throw new Error("Gemini Files không trả về URI.");

  // Poll until ACTIVE
  for (let i = 0; i < 12 && fileObj.state === "PROCESSING"; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const stRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileObj.name}?key=${encodeURIComponent(geminiKey)}`);
    if (stRes.ok) fileObj = await stRes.json();
  }
  if (fileObj.state === "FAILED") throw new Error("Gemini không đọc được định dạng media này.");

  const prompt = [
    "Transcribe all spoken English dialogue from this media into timestamped subtitle segments.",
    "Return ONLY a valid JSON array of objects with keys: start (number in seconds), end (number in seconds), text (string, English).",
    "No markdown code fences, no commentary."
  ].join(" ");

  const gem = await callGeminiWithAutoModel(
    geminiKey,
    [{ role: "user", parts: [{ fileData: { mimeType: fileObj.mimeType || mimeType, fileUri: fileObj.uri } }, { text: prompt }] }],
    { temperature: 0.1, responseMimeType: "application/json" }
  );

  let parsed = [];
  try {
    const cleanJson = gem.text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    parsed = JSON.parse(cleanJson);
  } catch (_) {
    throw new Error("Gemini trả về định dạng phụ đề không hợp lệ.");
  }
  if (!Array.isArray(parsed) || !parsed.length) {
    throw new Error("Gemini không nghe thấy lời thoại tiếng Anh trong video.");
  }
  return {
    source: `gemini:${gem.model}`,
    raw: normalizeSegments(parsed, false),
  };
}

async function handleMediaProxy(req, res, targetUrl) {
  if (!isAllowedMediaProxyHost(targetUrl)) {
    return res.status(403).json({ error: "Nguồn media không được hỗ trợ proxy." });
  }
  const MAX_CHUNK = 2 * 1024 * 1024; // 2MB per chunk -> always under Vercel 4.5MB limit, supports full seeking
  const rawRange = String(req.headers?.range || "");
  let start = 0;
  let requestedEnd = null;
  const m = rawRange.match(/bytes=(\d+)-(\d*)/i);
  if (m) {
    start = parseInt(m[1], 10) || 0;
    if (m[2]) requestedEnd = parseInt(m[2], 10);
  }
  const end = requestedEnd !== null ? Math.min(requestedEnd, start + MAX_CHUNK - 1) : start + MAX_CHUNK - 1;

  try {
    const upstream = await fetch(targetUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": UA,
        Range: `bytes=${start}-${end}`,
        Accept: "*/*",
      },
    });
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).end();
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    const contentType = upstream.headers.get("content-type") || "video/mp4";
    const contentRange = upstream.headers.get("content-range");
    res.setHeader("Content-Type", contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "public, max-age=1800");
    if (contentRange) {
      res.setHeader("Content-Range", contentRange);
      res.setHeader("Content-Length", String(buf.length));
      return res.status(206).send(buf);
    }
    res.setHeader("Content-Length", String(buf.length));
    return res.status(200).send(buf);
  } catch (e) {
    return res.status(502).json({ error: "Không thể phát luồng video qua proxy." });
  }
}


async function transcribeAudioBuffer(audioBuf, mimeType, fileName) {
  const groqKey = (process.env.GROQ_API_KEY || "").trim();
  const deepgramKey = (process.env.DEEPGRAM_API_KEY || "").trim();
  const geminiKey = (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_KEY ||
    ""
  ).trim();

  const errs = [];

  // 1) Groq Whisper (Free 8 hours/day, resets daily, ultra fast for <=4MB chunks)
  if (groqKey) {
    try {
      const form = new FormData();
      form.append("file", new Blob([audioBuf], { type: mimeType || "audio/wav" }), fileName || "audio.wav");
      form.append("model", "whisper-large-v3-turbo");
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "segment");
      const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${groqKey}` },
        body: form,
      });
      if (!r.ok) throw new Error(`Groq HTTP ${r.status}`);
      const data = await r.json();
      const segs = Array.isArray(data?.segments) ? data.segments : [];
      const raw = segs
        .map((s) => ({
          start: Number(s.start || 0),
          end: Math.max(Number(s.start || 0) + 0.5, Number(s.end || Number(s.start || 0) + 2)),
          text: String(s.text || "").replace(/\s+/g, " ").trim(),
        }))
        .filter((s) => s.text);
      if (raw.length) return { source: "groq-local", raw };
      if (data?.text && String(data.text).trim()) {
        return { source: "groq-local", raw: [{ start: 0, end: 10, text: String(data.text).trim() }] };
      }
      throw new Error("Groq trả về phụ đề rỗng.");
    } catch (e) {
      errs.push(e.message);
    }
  }

  // 2) Deepgram Nova-3 backup
  if (deepgramKey) {
    try {
      const r = await fetch("https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&utterances=true&detect_language=true", {
        method: "POST",
        headers: {
          Authorization: `Token ${deepgramKey}`,
          "Content-Type": mimeType || "audio/wav",
        },
        body: audioBuf,
      });
      if (!r.ok) throw new Error(`Deepgram HTTP ${r.status}`);
      const data = await r.json();
      const utts = data?.results?.utterances;
      let raw = [];
      if (Array.isArray(utts) && utts.length) {
        raw = utts
          .map((u) => ({
            start: Number(u.start || 0),
            end: Math.max(Number(u.start || 0) + 0.5, Number(u.end || 0)),
            text: String(u.transcript || "").replace(/\s+/g, " ").trim(),
          }))
          .filter((s) => s.text);
      } else {
        const alt = data?.results?.channels?.[0]?.alternatives?.[0];
        if (alt?.transcript && String(alt.transcript).trim()) {
          raw = [{ start: 0, end: 10, text: String(alt.transcript).trim() }];
        }
      }
      if (raw.length) return { source: "deepgram-local", raw };
      throw new Error("Deepgram trả về phụ đề rỗng.");
    } catch (e) {
      errs.push(e.message);
    }
  }

  // 3) Gemini inline audio backup
  if (geminiKey) {
    try {
      const b64 = audioBuf.toString("base64");
      const out = await callGeminiWithAutoModel(
        geminiKey,
        [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: mimeType || "audio/wav", data: b64 } },
              {
                text: 'Transcribe the spoken audio with accurate timestamps. Return ONLY a JSON array of objects: [{"start": 0.0, "end": 3.5, "text": "exact spoken sentence"}]. No markdown fences.',
              },
            ],
          },
        ],
        { temperature: 0.1, responseMimeType: "application/json" }
      );
      const parsed = JSON.parse(String(out.text || "[]").replace(/^\s*```json\s*/i, "").replace(/```\s*$/, "").trim());
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.segments) ? parsed.segments : [];
      const raw = list
        .map((s) => ({
          start: Number(s.start || 0),
          end: Math.max(Number(s.start || 0) + 0.5, Number(s.end || Number(s.start || 0) + 2)),
          text: String(s.text || "").replace(/\s+/g, " ").trim(),
        }))
        .filter((s) => s.text);
      if (raw.length) return { source: `gemini-local (${out.model})`, raw };
    } catch (e) {
      errs.push(e.message);
    }
  }

  throw new Error(errs.join(" | ") || "Chưa cấu hình GROQ_API_KEY, DEEPGRAM_API_KEY hoặc GEMINI_API_KEY trên Vercel.");
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  // On-demand translation OR AI Sentence Explanation via auto-selected Gemini model
  if (req.method === "POST") {
    try {
      let body = req.body;
      if (typeof body === "string") body = JSON.parse(body);

      if (body?.action === "transcribe_chunk") {
        const audioBase64 = String(body.audioBase64 || "").trim();
        if (!audioBase64) return res.status(400).json({ error: "Thiếu dữ liệu âm thanh." });
        const mimeType = String(body.mimeType || "audio/wav").trim();
        const fileName = String(body.fileName || "chunk.wav").trim();
        const offsetSec = Number(body.offsetSec || 0);
        const audioBuf = Buffer.from(audioBase64, "base64");
        if (!audioBuf.length) return res.status(400).json({ error: "Dữ liệu âm thanh rỗng." });
        const stt = await transcribeAudioBuffer(audioBuf, mimeType, fileName);
        const merged = mergeIntoSentences(stt.raw).map((c) => ({
          start: Number((c.start + offsetSec).toFixed(2)),
          end: Number((c.end + offsetSec).toFixed(2)),
          en: c.en,
        }));
        const viList = await translateLinesSmart(merged.map((c) => c.en));
        const cues = merged.map((c, i) => ({ ...c, vi: viList[i] || "" }));
        return res.status(200).json({ source: stt.source, cues });
      }

      if (body?.action === "explain") {
        const en = String(body.en || "").trim().slice(0, 600);
        const vi = String(body.vi || "").trim().slice(0, 600);
        if (!en) return res.status(400).json({ error: "Thiếu câu tiếng Anh cần giải thích." });
        const geminiKey = process.env.GEMINI_API_KEY;
        if (!geminiKey) {
          return res.status(200).json({ needKey: true });
        }
        const prompt = [
          "Bạn là gia sư tiếng Anh giao tiếp & TOEIC. Hãy giải thích ngắn gọn, dễ hiểu bằng tiếng Việt cho câu sau:",
          `Câu tiếng Anh: "${en}"`,
          vi ? `Nghĩa tham khảo: "${vi}"` : "",
          "Trình bày gọn 3 mục ngắn: 1) Nghĩa tự nhiên, 2) Cụm từ / từ vựng đáng chú ý (kèm loại từ), 3) Điểm ngữ pháp hoặc mẹo nghe nối âm (nếu có)."
        ].filter(Boolean).join("\n");
        const gem = await callGeminiWithAutoModel(geminiKey, [{ role: "user", parts: [{ text: prompt }] }], { temperature: 0.3 });
        return res.status(200).json({ model: gem.model, explanation: gem.text });
      }

      const lines = Array.isArray(body?.lines) ? body.lines.slice(0, 60) : [];
      if (!lines.length) return res.status(400).json({ error: "Thiếu danh sách câu cần dịch." });
      const translated = await translateLinesSmart(lines);
      return res.status(200).json({ translated });
    } catch (e) {
      return res.status(500).json({ error: "Lỗi xử lý phụ đề: " + String(e?.message || e) });
    }
  }

  const parsedUrl = new URL(req.url || "/", "https://localhost");

  // Range-capped Google Drive streaming proxy (?driveProxy=FILE_ID)
  const rawDriveProxy = String(req.query?.driveProxy || parsedUrl.searchParams.get("driveProxy") || "").trim();
  if (rawDriveProxy && /^[a-zA-Z0-9_-]{10,80}$/.test(rawDriveProxy)) {
    const directDriveUrl = await resolveGoogleDriveDirectUrl(rawDriveProxy);
    return handleMediaProxy(req, res, directDriveUrl);
  }

  // Range-capped media proxy (?mediaProxy=...) so Facebook/Instagram MP4s play natively in <video> with seeking & speed!
  const rawProxy = String(req.query?.mediaProxy || parsedUrl.searchParams.get("mediaProxy") || "").trim();
  if (rawProxy) {
    return handleMediaProxy(req, res, rawProxy);
  }

  // Diagnostic: auto-scan available Gemini models (?geminiModels=1)
  if (String(req.query?.geminiModels || parsedUrl.searchParams.get("geminiModels") || "") === "1") {
    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) return res.status(400).json({ error: "Chưa cấu hình GEMINI_API_KEY trên Vercel." });
    try {
      const models = await listAvailableGeminiModels(geminiKey);
      return res.status(200).json({ selected: models[0]?.shortName || null, available: models.map((m) => m.shortName) });
    } catch (e) {
      return res.status(500).json({ error: String(e?.message || e) });
    }
  }

  // Built-in YouTube Search (?search=...) so users browse & play YouTube directly inside Practisefly!
  const rawSearch = String(req.query?.search || parsedUrl.searchParams.get("search") || "").trim();
  if (rawSearch) {
    try {
      const videos = await searchYouTubeVideos(rawSearch.slice(0, 120));
      res.setHeader("Cache-Control", "s-maxage=1800, stale-while-revalidate=3600");
      return res.status(200).json({ query: rawSearch, videos });
    } catch (e) {
      return res.status(500).json({ error: "Không tìm được video YouTube." });
    }
  }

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

  // Multi-platform support (Facebook, Instagram, TikTok, X):
  // Priority 1: Apify (auto-extract direct MP4/audio) + Groq Whisper (free 8h/day!)
  // Priority 2: Supadata fallback
  const rawSocial = String(req.query?.socialUrl || parsedUrl.searchParams.get("socialUrl") || "").trim();
  if (rawSocial && /^https?:\/\//i.test(rawSocial)) {
    const apifyToken = process.env.APIFY_TOKEN;
    const groqKey = process.env.GROQ_API_KEY;
    const supadataKey = process.env.SUPADATA_API_KEY;

    if (!((apifyToken && groqKey) || supadataKey)) {
      return res.status(500).json({
        error: "Cần cấu hình APIFY_TOKEN + GROQ_API_KEY (hoặc SUPADATA_API_KEY) trên Vercel để lấy phụ đề Facebook/Instagram/TikTok.",
      });
    }

    const resolvedUrl = await resolveSocialUrl(rawSocial);
    const embedUrl = buildSocialEmbedUrl(resolvedUrl);
    const errors = [];
    let result = null;
    let directVideoUrl = null;
    let directVideoUrls = [];
    let extractedTitle = "";

    if (apifyToken && groqKey) {
      try {
        const media = await fetchSocialMediaFromApify(resolvedUrl, apifyToken);
        directVideoUrl = media.videoUrl || null;
        directVideoUrls = Array.isArray(media.videoUrls) ? media.videoUrls : (directVideoUrl ? [directVideoUrl] : []);
        extractedTitle = media.title || "";
        try {
          result = await transcribeMediaWithGroq(media.transcribeUrl, groqKey);
        } catch (groqErr) {
          // If audio-only URL failed, retry with videoUrl if different
          if (media.videoUrl && media.videoUrl !== media.transcribeUrl) {
            result = await transcribeMediaWithGroq(media.videoUrl, groqKey);
          } else {
            throw groqErr;
          }
        }
        result.title = extractedTitle || resolvedUrl;
      } catch (e) {
        errors.push(String(e?.message || e));
      }
    }

    const geminiKey = process.env.GEMINI_API_KEY;
    if (!result && geminiKey && directVideoUrl) {
      try {
        result = await transcribeMediaWithGemini(directVideoUrl, geminiKey);
        result.title = extractedTitle || resolvedUrl;
      } catch (e) {
        errors.push(String(e?.message || e));
      }
    }

    if (!result && supadataKey) {
      try {
        result = await fetchFromSupadata(resolvedUrl, supadataKey, true);
      } catch (e) {
        errors.push(String(e?.message || e));
      }
    }

    if (!result) {
      return res.status(404).json({
        error: errors.join(" | ") || "Không lấy được phụ đề từ video này.",
        resolvedUrl,
        embedUrl,
        directVideoUrl,
      });
    }

    try {
      const merged = mergeIntoSentences(result.raw);
      const INITIAL_TRANSLATE = 25;
      const initialVi = await translateLinesSmart(merged.slice(0, INITIAL_TRANSLATE).map((c) => c.en));
      const cues = merged.map((c, idx) => ({
        start: Number(c.start.toFixed(2)),
        end: Number(c.end.toFixed(2)),
        en: c.en,
        vi: idx < INITIAL_TRANSLATE ? (initialVi[idx] || "") : "",
      }));
      // Shorter cache when directVideoUrl is present (CDN links expire in ~1-2h)
      res.setHeader(
        "Cache-Control",
        directVideoUrl ? "s-maxage=1800, stale-while-revalidate=3600" : "s-maxage=86400, stale-while-revalidate=604800"
      );
      return res.status(200).json({
        title: result.title || extractedTitle || resolvedUrl,
        resolvedUrl,
        embedUrl,
        directVideoUrl,
        directVideoUrls,
        source: result.source,
        cues,
      });
    } catch (e) {
      return res.status(500).json({ error: String(e?.message || e) });
    }
  }

  const rawDriveAi = String(req.query?.driveAi || parsedUrl.searchParams.get("driveAi") || "").trim();
  if (rawDriveAi && /^[a-zA-Z0-9_-]{10,80}$/.test(rawDriveAi)) {
    const groqKey = process.env.GROQ_API_KEY;
    const geminiKey = process.env.GEMINI_API_KEY;
    if (!groqKey && !geminiKey) {
      return res.status(400).json({ error: "Cần cấu hình GROQ_API_KEY hoặc GEMINI_API_KEY trên Vercel để tự nghe tạo phụ đề." });
    }
    const directDriveUrl = await resolveGoogleDriveDirectUrl(rawDriveAi);
    const errors = [];
    let result = null;
    if (groqKey) {
      try { result = await transcribeMediaWithGroq(directDriveUrl, groqKey); } catch (e) { errors.push(String(e?.message || e)); }
    }
    if (!result && geminiKey) {
      try { result = await transcribeMediaWithGemini(directDriveUrl, geminiKey); } catch (e) { errors.push(String(e?.message || e)); }
    }
    if (!result) return res.status(404).json({ error: errors.join(" | ") || "Không tách được lời thoại từ Google Drive." });
    const merged = mergeIntoSentences(result.raw);
    const INITIAL_TRANSLATE = 25;
    const initialVi = await translateLinesSmart(merged.slice(0, INITIAL_TRANSLATE).map((c) => c.en));
    const cues = merged.map((c, idx) => ({
      start: Number(c.start.toFixed(2)),
      end: Number(c.end.toFixed(2)),
      en: c.en,
      vi: idx < INITIAL_TRANSLATE ? (initialVi[idx] || "") : "",
    }));
    return res.status(200).json({ source: result.source, cues });
  }

  const rawV = String(req.query?.v || parsedUrl.searchParams.get("v") || "0D-vG9oiOvg").trim();
  const allowAi = String(req.query?.ai || parsedUrl.searchParams.get("ai") || "") === "1";
  const match = rawV.match(/[a-zA-Z0-9_-]{11}/);
  const videoId = match ? match[0] : "";
  if (!videoId) {
    return res.status(400).json({ error: "Video ID không hợp lệ." });
  }

  const scrapeDoToken = getScrapeDoToken();
  const apifyToken = process.env.APIFY_TOKEN;
  const supadataKey = process.env.SUPADATA_API_KEY;

  const errors = [];
  let result = null;

  if (!allowAi && scrapeDoToken) {
    try {
      result = await fetchFromScrapeDo(videoId, scrapeDoToken);
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (!result && !allowAi) {
    try {
      result = await fetchYouTubeTranscriptDirect(videoId);
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (!result && allowAi && supadataKey) {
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
  const INITIAL_TRANSLATE = 25;
  const initialVi = await translateLinesSmart(merged.slice(0, INITIAL_TRANSLATE).map((c) => c.en));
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
