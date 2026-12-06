#!/usr/bin/env node
// Navigateur TikTok local : ouvre le vrai site dans Edge/Chrome avec un profil isole, puis lit
// uniquement le DOM de l'onglet TikTok via le protocole DevTools local. Cookies et mots de passe
// restent dans le profil du navigateur sur ce PC ; seul le JSON final est telecharge par l'utilisateur.
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const crypto = require("crypto");

const HOST = "127.0.0.1";
const DEBUG_PORT = 19227;
const PROFILE_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".rooky"), "RookyTikTokBrowser");

function browserCandidates() {
  if (process.platform === "win32") return [
    process.env.PROGRAMFILES_X86 && path.join(process.env.PROGRAMFILES_X86, "Microsoft", "Edge", "Application", "msedge.exe"),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean);
  if (process.platform === "darwin") return [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return ["/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
}

function findBrowser() {
  return browserCandidates().find((candidate) => fs.existsSync(candidate));
}

function html(body) {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rooky · Export TikTok</title><style>
  :root{color-scheme:dark;--bg:#0b0d12;--card:#161922;--line:#2a3040;--ink:#f2f4f8;--muted:#9ba3b7;--accent:#7867ff;--ok:#47d990}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at top left,#242044 0,transparent 38%),var(--bg);color:var(--ink);font:15px/1.55 system-ui,sans-serif}.shell{width:min(760px,calc(100% - 32px));margin:40px auto}.brand{display:flex;align-items:center;gap:12px;margin-bottom:24px}.logo{display:grid;place-items:center;width:44px;height:44px;border-radius:14px;background:linear-gradient(135deg,#7867ff,#4d3bc5);font-size:23px}.card{padding:22px;margin:16px 0;border:1px solid var(--line);border-radius:18px;background:rgba(22,25,34,.96);box-shadow:0 18px 50px #0005}h1,h2{margin:0 0 8px}p{margin:8px 0;color:var(--muted)}ol{padding-left:22px;color:var(--muted)}b{color:var(--ink)}label{display:grid;gap:6px;margin:18px 0 12px;color:var(--muted);font-weight:650}input{width:180px;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:#0e1118;color:var(--ink)}button,a.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 16px;border:0;border-radius:11px;background:var(--accent);color:white;font-weight:750;text-decoration:none;cursor:pointer}.secondary{background:#242938!important}.state{padding:11px 13px;border-radius:11px;background:#0f131b;color:var(--muted)}.ok{color:var(--ok)}code{color:#c9c1ff}</style></head><body><main class="shell"><div class="brand"><div class="logo">🎬</div><div><b>Rooky TikTok Browser</b><p style="margin:0">Outil local — rien n'est envoyé au site</p></div></div>${body}</main></body></html>`;
}

async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`DevTools HTTP ${response.status}`);
  return response.json();
}

async function tiktokTarget() {
  const targets = await json(`http://${HOST}:${DEBUG_PORT}/json/list`);
  return targets.find((target) => target.type === "page" && /^https:\/\/(?:www\.)?tiktok\.com\//i.test(target.url));
}

function cdpEvaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const id = 1;
    const timer = setTimeout(() => { socket.close(); reject(new Error("TikTok met trop de temps à répondre.")); }, 4 * 60_000);
    socket.addEventListener("open", () => socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } })));
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== id) return;
      clearTimeout(timer);
      socket.close();
      if (message.error || message.result?.exceptionDetails) reject(new Error(message.error?.message || message.result?.exceptionDetails?.text || "Extraction impossible."));
      else resolve(message.result?.result?.value);
    });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Connexion locale au navigateur impossible.")); });
  });
}

function extractorExpression(maxScrolls) {
  return `(async () => {
    const found = new Map();
    const clean = (s) => String(s || "").replace(/\\s+/g, " ").trim();
    const scan = () => {
      for (const a of document.querySelectorAll('a[href*="/video/"],a[href*="/photo/"]')) {
        const href = new URL(a.href, location.href);
        const match = href.pathname.match(/\\/(?:video|photo)\\/(\\d+)/);
        if (!match) continue;
        const id = match[1];
        const card = a.closest('[data-e2e*="user-post-item"],article,li') || a.parentElement?.parentElement || a;
        const description = clean(a.getAttribute('aria-label') || a.getAttribute('title') || card?.querySelector('[data-e2e*="desc"]')?.textContent || card?.innerText || '');
        found.set(id, { videoKey:id, id, url:'https://www.tiktok.com' + href.pathname.replace(/\\/+$/, ''), description:description.slice(0,2200) });
      }
    };
    let stable = 0, previous = 0;
    for (let i=0; i<${maxScrolls}; i++) {
      scan();
      stable = found.size === previous ? stable + 1 : 0;
      previous = found.size;
      if (stable >= 5) break;
      window.scrollTo(0, document.documentElement.scrollHeight);
      await new Promise(r => setTimeout(r, 1200));
    }
    scan();
    window.scrollTo(0, 0);
    return { pageUrl:location.href, pageTitle:document.title, videos:[...found.values()] };
  })()`;
}

async function exportCurrentProfile(maxScrolls) {
  const target = await tiktokTarget();
  if (!target) throw new Error("Ouvre d'abord TikTok dans l'autre onglet et connecte-toi." );
  if (!/tiktok\.com\/@[^/]+\/?(?:\?.*)?$/i.test(target.url)) throw new Error("Affiche la page du profil TikTok à exporter, puis réessaie." );
  const result = await cdpEvaluate(target.webSocketDebuggerUrl, extractorExpression(maxScrolls));
  const videos = Array.isArray(result?.videos) ? result.videos : [];
  if (!videos.length) throw new Error("Aucune publication visible. Vérifie le profil, puis fais défiler quelques vidéos." );
  const account = decodeURIComponent(new URL(result.pageUrl).pathname.match(/^\/@([^/]+)/)?.[1] || "tiktok");
  const exportedAt = new Date().toISOString();
  return {
    schema: "rooky.tiktok-publications", version: 1, exportedAt,
    source: { platform:"tiktok", account:`@${account}`, profileUrl:`https://www.tiktok.com/@${account}`, method:"local-browser" },
    comparison: { keyField:"videoKey", urlField:"url", descriptionField:"description" },
    count: videos.length,
    sha256: crypto.createHash("sha256").update(videos.map(v => `${v.videoKey}\n${v.description}`).join("\n")).digest("hex"),
    videos,
  };
}

function start() {
  const browser = findBrowser();
  if (!browser) throw new Error("Microsoft Edge ou Google Chrome est requis." );
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${HOST}`);
    if (url.pathname === "/export") {
      try {
        const maxScrolls = Math.max(5, Math.min(300, Number(url.searchParams.get("scrolls")) || 80));
        const doc = await exportCurrentProfile(maxScrolls);
        const body = JSON.stringify(doc, null, 2) + "\n";
        const account = doc.source.account.slice(1).replace(/[^\w.-]/g, "-");
        res.writeHead(200, { "Content-Type":"application/json; charset=utf-8", "Content-Disposition":`attachment; filename="tiktok-${account}-${doc.exportedAt.slice(0,10)}.json"`, "Content-Length":Buffer.byteLength(body), "Cache-Control":"no-store" });
        return res.end(body);
      } catch (error) {
        res.writeHead(400, { "Content-Type":"text/html; charset=utf-8", "Cache-Control":"no-store" });
        return res.end(html(`<section class="card"><h1>Export impossible</h1><p>${String(error.message).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}</p><a class="btn secondary" href="/">Retour</a></section>`));
      }
    }
    const connected = await tiktokTarget().catch(() => null);
    res.writeHead(200, { "Content-Type":"text/html; charset=utf-8", "Cache-Control":"no-store" });
    res.end(html(`<section class="card"><h1>Exporter mes TikTok</h1><p class="state ${connected ? "ok" : ""}">${connected ? "✓ Onglet TikTok détecté" : "○ TikTok va s'ouvrir dans un second onglet"}</p><ol><li>Dans l'onglet TikTok, connecte-toi normalement sur <b>tiktok.com</b>.</li><li>Ouvre ton profil et laisse sa grille de vidéos affichée.</li><li>Reviens ici et lance l'export. L'outil fera défiler la page pour collecter les publications visibles.</li></ol><form action="/export" method="get"><label>Profondeur de lecture <input type="number" name="scrolls" min="5" max="300" value="80"></label><button type="submit">Récupérer et télécharger le JSON</button></form><p>Profil local : <code>${PROFILE_DIR}</code>. Tu resteras connecté au prochain lancement.</p></section><section class="card"><h2>Confidentialité</h2><p>La connexion se fait sur le vrai site TikTok. Cet outil écoute seulement sur <code>127.0.0.1</code> et n'envoie ni cookies, ni mot de passe, ni historique au serveur Redirection.</p></section>`));
  });
  server.listen(0, HOST, () => {
    const port = server.address().port;
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    const args = [`--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${PROFILE_DIR}`, "--no-first-run", "--no-default-browser-check", `http://${HOST}:${port}/`, "https://www.tiktok.com/"];
    const child = spawn(browser, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    console.log(`Rooky TikTok Browser ouvert. Page locale : http://${HOST}:${port}/`);
  });
}

try { start(); } catch (error) { console.error(`Erreur : ${error.message}`); process.exitCode = 1; }
