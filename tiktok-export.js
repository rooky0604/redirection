const { spawn } = require("child_process");
const crypto = require("crypto");

const YTDLP_PATH = process.env.YTDLP_PATH || "yt-dlp";
const MAX_ITEMS = 500;
const MAX_OUTPUT_BYTES = 24 * 1024 * 1024;
const TIMEOUT_MS = 5 * 60_000;

function normalizeAccount(input) {
  const raw = String(input || "").trim();
  const fromUrl = raw.match(/tiktok\.com\/@([^/?#]+)/i)?.[1];
  const account = decodeURIComponent(fromUrl || raw).replace(/^@/, "").trim();
  if (!/^[\w.]{2,30}$/u.test(account)) throw new Error("Compte TikTok invalide (exemple : @moncompte)." );
  return account;
}

function cleanTikTokUrl(value, account, id) {
  try {
    const parsed = new URL(String(value || ""));
    if (/(^|\.)tiktok\.com$/i.test(parsed.hostname) && /\/(?:video|photo)\/\d+/.test(parsed.pathname)) {
      return `https://www.tiktok.com${parsed.pathname.replace(/\/+$/, "")}`;
    }
  } catch {}
  return id ? `https://www.tiktok.com/@${account}/video/${id}` : "";
}

function timestampOf(item) {
  if (Number(item.timestamp) > 0) return Math.floor(Number(item.timestamp));
  const raw = String(item.upload_date || "");
  if (/^\d{8}$/.test(raw)) {
    return Math.floor(Date.UTC(Number(raw.slice(0, 4)), Number(raw.slice(4, 6)) - 1, Number(raw.slice(6, 8))) / 1000);
  }
  return null;
}

function normalizeItem(item, fallbackAccount) {
  const id = String(item.id || "").match(/^\d+$/)?.[0]
    || String(item.webpage_url || item.url || "").match(/\/(?:video|photo)\/(\d+)/)?.[1]
    || "";
  if (!id) return null;
  const account = String(item.uploader_id || item.channel_id || fallbackAccount || "").replace(/^@/, "");
  const url = cleanTikTokUrl(item.webpage_url || item.original_url || item.url, account || fallbackAccount, id);
  if (!url) return null;
  const description = String(item.description || item.title || "").trim();
  const timestamp = timestampOf(item);
  return {
    videoKey: id,
    id,
    url,
    description,
    author: account || fallbackAccount,
    publishedAt: timestamp ? new Date(timestamp * 1000).toISOString() : null,
    durationSeconds: Number.isFinite(Number(item.duration)) ? Number(item.duration) : null,
    visibility: item.availability || null,
    stats: {
      views: Number.isFinite(Number(item.view_count)) ? Number(item.view_count) : null,
      likes: Number.isFinite(Number(item.like_count)) ? Number(item.like_count) : null,
      comments: Number.isFinite(Number(item.comment_count)) ? Number(item.comment_count) : null,
      shares: Number.isFinite(Number(item.repost_count)) ? Number(item.repost_count) : null,
    },
  };
}

function runYtDlp(account, limit) {
  return new Promise((resolve, reject) => {
    const args = [
      "--dump-json", "--skip-download", "--no-warnings", "--ignore-errors",
      "--socket-timeout", "20", "--retries", "2", "--playlist-end", String(limit),
      `https://www.tiktok.com/@${account}`,
    ];
    const child = spawn(YTDLP_PATH, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let tooLarge = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_BYTES) {
        tooLarge = true;
        child.kill("SIGKILL");
      } else stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => { if (stderr.length < 12_000) stderr += chunk.toString("utf8"); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (tooLarge) return reject(new Error("TikTok a renvoyé trop de données. Réduis le nombre de vidéos."));
      const rows = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
      if (!rows.length) {
        const detail = stderr.trim().split(/\r?\n/).slice(-2).join(" ");
        return reject(new Error(detail || `Aucune vidéo trouvée (yt-dlp ${code}).`));
      }
      resolve(rows);
    });
  });
}

async function buildTikTokExport(input, requestedLimit) {
  const account = normalizeAccount(input);
  const limit = Math.max(1, Math.min(MAX_ITEMS, Number(requestedLimit) || 200));
  const raw = await runYtDlp(account, limit);
  const unique = new Map();
  for (const item of raw) {
    const normalized = normalizeItem(item, account);
    if (normalized) unique.set(normalized.videoKey, normalized);
  }
  const videos = [...unique.values()].sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")));
  if (!videos.length) throw new Error("Aucune URL TikTok exploitable n'a été trouvée." );
  const exportedAt = new Date().toISOString();
  const digest = crypto.createHash("sha256").update(videos.map((video) => `${video.videoKey}\n${video.description}`).join("\n")).digest("hex");
  return {
    schema: "rooky.tiktok-publications",
    version: 1,
    exportedAt,
    source: { platform: "tiktok", account: `@${account}`, profileUrl: `https://www.tiktok.com/@${account}` },
    comparison: { keyField: "videoKey", urlField: "url", descriptionField: "description" },
    count: videos.length,
    sha256: digest,
    videos,
  };
}

function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  // Empêche Google Sheets/Excel d'interpréter une description comme une formule.
  if (/^[=+@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Identifiants TikTok (19 chiffres) : sans ="…", Sheets/Excel les arrondissent en notation scientifique.
function csvTextId(value) {
  return value ? `="${String(value).replace(/"/g, "")}"` : "";
}

function tikTokExportToCsv(doc) {
  const header = ["videoKey", "url", "description", "publishedAt", "durationSeconds", "views", "likes", "comments", "shares", "author"];
  const rows = doc.videos.map((video) => {
    const stats = video.stats || {};
    return [csvTextId(video.videoKey), video.url, video.description, video.publishedAt, video.durationSeconds,
      stats.views, stats.likes, stats.comments, stats.shares, csvTextId(video.author)];
  });
  // BOM UTF-8 pour que les accents et emojis soient bien lus à l'import.
  const line = (row) => row.map((cell, index) => (index === 0 || index === 9) && cell ? `"${cell.replace(/"/g, '""')}"` : csvCell(cell)).join(",");
  return "\ufeff" + [header.map(csvCell).join(","), ...rows.map(line)].join("\r\n") + "\r\n";
}

module.exports = { buildTikTokExport, tikTokExportToCsv, normalizeAccount };
