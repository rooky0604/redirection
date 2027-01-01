const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");
const { buildTikTokExport, tikTokExportToCsv } = require("./tiktok-export");

const ROOT_DIR = __dirname;
const STORAGE_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT_DIR, "data");
// ESPACES : un meme site heberge plusieurs espaces, chacun sur son propre domaine (ex. lien.rooky.fr
// = espace principal, streamerb.fr = espace d'un autre streamer). L'espace est choisi a chaque requete
// d'apres le domaine (spaces.json) et garde pour toute la suite de la requete (AsyncLocalStorage).
// Chaque espace a ses propres fichiers : liens, apparence, planning, equipe modo, monitoring, dans
// data/spaces/<id>/. L'espace principal (aucun domaine d'espace) garde les fichiers de data/.
// Restent communs : demandes de site (site-requests.json) et la liste des espaces (spaces.json).
const { AsyncLocalStorage } = require("async_hooks");
const spaceContext = new AsyncLocalStorage();
const SPACES_FILE = path.join(STORAGE_DIR, "spaces.json");
const SITE_REQUESTS_FILE = path.join(STORAGE_DIR, "site-requests.json");

// Espace de la requete en cours (null = espace principal).
function currentSpace() {
  return spaceContext.getStore() || null;
}
function spaceDir() {
  const space = currentSpace();
  return space ? path.join(STORAGE_DIR, "spaces", space.id) : STORAGE_DIR;
}
const REDIRECTS_FILE = () => path.join(spaceDir(), "redirects.json");
const SITE_CONFIG_FILE = () => path.join(spaceDir(), "site-config.json");
const MONITORS_FILE = () => path.join(spaceDir(), "monitors.json");
const PLANNING_DIR = () => path.join(spaceDir(), "planning");
// Anciens groupes locaux des tickets et dernieres visites, tenus ici avant que les tickets passent sur
// rooky-tv (page /tickets) : gardes en copie, envoyes une fois a rooky-tv (sendModoGroups).
const MODO_USERS_FILE = () => path.join(spaceDir(), "modo-users.json");
const MODO_GROUPS_FILE = () => path.join(spaceDir(), "modo-groups.json");
const MODO_GROUPS_SENT_FILE = () => path.join(spaceDir(), "modo-groups-sent.json");
// Mon setup : texte colle depuis le script PowerShell (setup/Mon-Setup-Twitch.ps1), affiche sur /setup.
const SETUP_FILE = () => path.join(spaceDir(), "setup.json");
const SETUP_SCRIPT_FILE = path.join(ROOT_DIR, "setup", "Mon-Setup-Twitch.ps1");

// Liste des espaces : [{ id, domains: ["streamerb.fr"], guildId, guildName, ownerId, ownerName, siteUrl, createdAt }]
let spacesCache = { mtime: -1, list: [] };
function readSpaces() {
  let mtime = 0;
  try { mtime = fs.statSync(SPACES_FILE).mtimeMs; } catch { return []; }
  if (mtime !== spacesCache.mtime) {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(SPACES_FILE, "utf8")); } catch { list = []; }
    spacesCache = { mtime, list: (Array.isArray(list) ? list : []).filter((sp) => /^[a-z0-9-]{3,40}$/.test(String(sp?.id || ""))) };
  }
  return spacesCache.list;
}
function writeSpaces(list) {
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  fs.writeFileSync(SPACES_FILE, JSON.stringify(list, null, 2) + "\n", "utf8");
  spacesCache = { mtime: -1, list: [] };
}
const bareHost = (host) => String(host || "").toLowerCase().replace(/:\d+$/, "").replace(/^www\./, "");
// Domaines de l'espace principal (MAIN_SITE_HOSTS, defaut lien.rooky.fr) : jamais attribues a un
// autre espace, meme si spaces.json le disait. Ses pages publiques restent les siennes.
const MAIN_SITE_HOSTS = String(process.env.MAIN_SITE_HOSTS || "lien.rooky.fr")
  .split(",").map((h) => bareHost(h.trim())).filter(Boolean);
function spaceForHost(host) {
  const wanted = bareHost(host);
  if (!wanted || MAIN_SITE_HOSTS.includes(wanted)) return null;
  return readSpaces().find((sp) => (sp.domains || []).some((d) => bareHost(d) === wanted)) || null;
}
// Execute fn dans chaque espace (principal compris) : taches de fond (monitoring, image du planning).
function forEachSpace(fn) {
  fn();
  for (const space of readSpaces()) spaceContext.run(space, fn);
}

loadEnv(path.join(ROOT_DIR, ".env"));

const PORT = Number(process.env.PORT || 3000);
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "change-moi";
const SESSION_SECRET = process.env.SESSION_SECRET || "change-moi-aussi";
const MONITOR_INTERVAL_MS = 60 * 1000;
const sessions = new Map();
let useSecureCookies = false;

ensureDataFile();

// Chaque requete s'execute dans l'espace de son domaine (voir ESPACES en haut du fichier).
const requestListener = (req, res) => {
  const space = spaceForHost(req.headers.host || "");
  return space ? spaceContext.run(space, () => handleRequest(req, res)) : handleRequest(req, res);
};

const handleRequest = async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = normalizePath(url.pathname);
    const requestHost = normalizeHost(req.headers.host || "");
    const method = req.method || "GET";

    // Servir les fichiers de découverte avant les redirections génériques.
    if (method === "GET" || method === "HEAD") {
      if (pathname === "/robots.txt") return renderRobots(res, siteOrigin(req));
      if (pathname === "/sitemap.xml") return renderSitemap(res, siteOrigin(req));
      if (pathname === "/llms.txt") return renderLlms(res, siteOrigin(req));
    }

    if (pathname === "/login" && method === "GET") {
      return renderLogin(res, getFlashMessage(url));
    }

    if (pathname === "/login" && method === "POST") {
      const form = await parseForm(req);
      if (
        form.username === ADMIN_USERNAME &&
        form.password === ADMIN_PASSWORD
      ) {
        const token = createSessionToken();
        sessions.set(token, { createdAt: Date.now() });
        setCookie(res, "session", signToken(token), {
          httpOnly: true,
          secure: useSecureCookies
        });
        redirect(res, "/admin");
        return;
      }

      redirect(res, "/login?error=Identifiants%20invalides");
      return;
    }

    if (pathname === "/logout") {
      clearCookie(res, "session");
      clearCookie(res, "modo");
      clearCookie(res, "site_register");
      redirect(res, "/login");
      return;
    }

    // Domaine heberge comme espace ? (bot.rooky.fr verifie avant d'y envoyer un code de connexion.)
    if (pathname === "/api/spaces/check" && method === "GET") {
      const host = bareHost(url.searchParams.get("host") || "");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ hosted: Boolean(spaceForHost(host)) }));
      return;
    }

    // Espace d'un autre domaine : son proprietaire se connecte par Discord via bot.rooky.fr, qui le
    // renvoie sur /register?code=... de CE domaine (code lie au domaine, inutilisable ailleurs).
    if (pathname === "/admin/discord" && method === "GET") {
      if (!currentSpace()) return redirect(res, "/login");
      return redirect(res, `${BOT_SITE_URL}/liens?site=${encodeURIComponent(bareHost(requestHost))}`);
    }

    if (pathname === "/register" && method === "GET") {
      const code = String(url.searchParams.get("code") || "");
      if (code) {
        const verifyUrl = process.env.BOT_REGISTER_VERIFY_URL || `${BOT_SITE_URL}/api/site-registration/verify`;
        const response = await fetch(verifyUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, site: bareHost(requestHost) }), signal: AbortSignal.timeout(10000) }).catch(() => null);
        const identity = response ? await response.json().catch(() => ({})) : {};
        if (!response?.ok || !identity.userId || !identity.guildId) return renderRegister(res, null, null, { error: identity.error || "Liaison avec bot.rooky.fr impossible." });
        const payload = Buffer.from(JSON.stringify({ ...identity, e: Date.now() + 30 * 24 * 60 * 60_000 })).toString("base64url");
        setCookie(res, "site_register", signToken(payload), { httpOnly: true, secure: useSecureCookies, maxAge: 30 * 24 * 60 * 60 });
        redirect(res, currentSpace() ? "/register?retour=1" : "/register");
        return;
      }
      if (currentSpace()) {
        if (isAuthenticated(req)) return redirect(res, "/admin");
        return renderSpaceLogin(res, readRegisterIdentity(req) ? { error: "Ce compte Discord n'est pas propriétaire du serveur Discord de cet espace." } : getFlashMessage(url));
      }
      const identity = readRegisterIdentity(req);
      return renderRegister(res, identity, identity ? findSiteRequest(identity.guildId) : null, getFlashMessage(url));
    }

    if (pathname === "/register" && method === "POST") {
      if (currentSpace()) return redirect(res, "/register");
      const identity = readRegisterIdentity(req);
      if (!identity) return redirect(res, "/register?error=" + encodeURIComponent("Relie d'abord ton compte avec bot.rooky.fr."));
      if (identity.role !== "owner") return redirect(res, "/register?error=" + encodeURIComponent("Seul le propriétaire Discord peut envoyer ou modifier la demande."));
      const form = await parseForm(req);
      const siteUrl = String(form.siteUrl || "").trim().replace(/\/+$/, "");
      if (!parseAbsoluteTarget(siteUrl)) return redirect(res, "/register?error=" + encodeURIComponent("URL du site invalide."));
      upsertSiteRequest(identity, siteUrl);
      redirect(res, "/register?success=" + encodeURIComponent("Demande envoyée. Elle est maintenant en attente."));
      return;
    }

    if (pathname === "/admin/requests" && method === "GET") {
      if (currentSpace()) return redirect(res, "/admin");
      if (!isSuperAdmin(req)) return redirect(res, "/login");
      return renderSiteRequests(res, readSiteRequests(), getFlashMessage(url));
    }

    if (pathname === "/admin/requests" && method === "POST") {
      if (currentSpace()) return redirect(res, "/admin");
      if (!isSuperAdmin(req)) return redirect(res, "/login");
      const form = await parseForm(req);
      const requests = readSiteRequests();
      const action = String(form.action || "");
      if (action === "create") {
        const guildId = String(form.guildId || "").trim();
        const ownerId = String(form.ownerId || "").trim();
        const guildName = String(form.guildName || "").trim().slice(0, 100);
        const ownerName = String(form.ownerName || "").trim().slice(0, 80);
        const siteUrl = String(form.siteUrl || "").trim().replace(/\/+$/, "");
        if (!/^\d{5,25}$/.test(guildId) || !/^\d{5,25}$/.test(ownerId)) return redirect(res, "/admin/requests?error=" + encodeURIComponent("Les identifiants Discord sont invalides."));
        if (!parseAbsoluteTarget(siteUrl)) return redirect(res, "/admin/requests?error=" + encodeURIComponent("L'URL du site est invalide."));
        if (requests.some((entry) => String(entry.guildId) === guildId)) return redirect(res, "/admin/requests?error=" + encodeURIComponent("Une demande existe déjà pour ce serveur Discord."));
        requests.push({ id: crypto.randomBytes(10).toString("hex"), guildId, guildName: guildName || guildId, ownerId, ownerName: ownerName || ownerId, siteUrl, status: "pending", linkCode: "", createdAt: Date.now(), updatedAt: Date.now(), createdByAdmin: true });
        writeSiteRequests(requests);
        return redirect(res, "/admin/requests?success=" + encodeURIComponent("Demande créée en attente. Tu peux maintenant tester son traitement."));
      }
      const item = requests.find((entry) => entry.id === String(form.id || ""));
      if (!item) return redirect(res, "/admin/requests?error=" + encodeURIComponent("Demande introuvable."));
      if (action === "host") {
        const result = createHostedSpace(item, String(form.channel || ""));
        if (result.error) return redirect(res, "/admin/requests?error=" + encodeURIComponent(result.error));
        item.status = "accepted";
        item.hosted = true;
        item.spaceId = result.space.id;
        item.linkCode = result.linkCode || "";
        item.decidedAt = Date.now();
        writeSiteRequests(requests);
        return redirect(res, "/admin/requests?success=" + encodeURIComponent(`Espace créé pour ${result.space.domains[0]}. Ajoute ce domaine dans Dokploy (onglet Domains) ; le propriétaire règle son DNS vers ce serveur.`));
      }
      if (action === "unhost") {
        const spaces = readSpaces().filter((sp) => sp.id !== item.spaceId);
        writeSpaces(spaces);
        item.status = "refused";
        item.hosted = false;
        item.linkCode = "";
        item.decidedAt = Date.now();
        writeSiteRequests(requests);
        return redirect(res, "/admin/requests?success=" + encodeURIComponent("Espace retiré : son domaine affiche de nouveau l'espace principal. Ses fichiers sont gardés dans data/spaces/."));
      }
      const linkCode = String(form.linkCode || "").trim();
      if (action === "accept" && !/^https?:\/\/.+#.{20,}$/.test(linkCode)) return redirect(res, "/admin/requests?error=" + encodeURIComponent("Colle le code de liaison complet du site déployé."));
      item.status = action === "accept" ? "accepted" : "refused";
      item.linkCode = action === "accept" ? linkCode : "";
      item.decidedAt = Date.now();
      writeSiteRequests(requests);
      redirect(res, "/admin/requests?success=" + encodeURIComponent(action === "accept" ? "Demande acceptée." : "Demande refusée."));
      return;
    }

    if (pathname === "/planning" && (method === "GET" || method === "HEAD")) {
      return renderPublicPlanning(res, readPlanning(planningSiteChannel()), siteOrigin(req));
    }

    // Documentation : ce que la personne connectee peut faire (admin, streamer ou modo).
    if (pathname === "/documentation" && method === "GET") {
      const doc = readPlanning(planningSiteChannel());
      const session = readModoSession(req, doc.channel);
      const who = isAuthenticated(req) ? "admin" : session?.r === "streamer" || session?.st ? "streamer" : session ? "modo" : "";
      if (!who) {
        redirect(res, "/login");
        return;
      }
      return renderDocumentation(res, who, who === "admin" ? "/logout" : "/modo/logout");
    }

    // Espace modo : connexion par rooky-tv (bot relie), le mot de passe admin reste possible.
    if (pathname === "/modo/login" && method === "GET") {
      const doc = readPlanning(planningSiteChannel());
      if (!doc.channel || !doc.syncKey || !doc.program?.modoUrl) {
        redirect(res, "/login?error=" + encodeURIComponent("Acces modo indisponible : ce site n'est pas encore relie a rooky-tv."));
        return;
      }
      const state = crypto.randomBytes(18).toString("base64url");
      setCookie(res, "modo_state", state, { httpOnly: true, secure: useSecureCookies, maxAge: 600 });
      const target = new URL(doc.program.modoUrl);
      target.searchParams.set("channel", doc.channel);
      target.searchParams.set("site", modoSiteId(doc.syncKey));
      target.searchParams.set("state", state);
      redirect(res, target.toString());
      return;
    }

    if (pathname === "/modo/callback" && method === "GET") {
      const doc = readPlanning(planningSiteChannel());
      const state = parseCookies(req.headers.cookie || "").modo_state || "";
      const claims = verifyModoToken(doc, url.searchParams.get("token") || "", state);
      if (!claims) {
        redirect(res, "/login?error=" + encodeURIComponent("Connexion modo refusee ou expiree : reclique sur Acces modo."));
        return;
      }
      setCookie(res, "modo", signModoSession({ u: claims.u, n: claims.n, r: claims.r, a: claims.a === true, o: claims.o === true, st: claims.st === true, k: claims.k, c: doc.channel, e: Date.now() + MODO_SESSION_MS }), {
        httpOnly: true,
        secure: useSecureCookies,
        maxAge: Math.round(MODO_SESSION_MS / 1000)
      });
      redirect(res, "/modo");
      return;
    }

    if (pathname === "/modo/logout") {
      clearCookie(res, "modo");
      redirect(res, "/planning");
      return;
    }

    // Tickets, equipe et groupes locaux : sur rooky-tv. Les anciennes adresses y renvoient.
    const oldTicket = /^\/modo\/tickets(?:\/(\d{1,12}))?$/.exec(pathname);
    if (oldTicket || pathname === "/admin/tickets" || pathname === "/admin/equipe") {
      const target = rookyTicketsUrl(readPlanning(planningSiteChannel()), oldTicket ? { ticket: oldTicket[1] || "" } : { vue: pathname === "/admin/equipe" ? "equipe" : "groupes" });
      redirect(res, target || "/planning");
      return;
    }

    if (pathname === "/modo" || pathname.startsWith("/modo/")) {
      const doc = readPlanning(planningSiteChannel());
      const session = readModoSession(req, doc.channel);
      const fullRights = { stream: "edit", montage: "edit", post: "edit", autre: "edit" };
      const viewer = session?.a === true
        ? { ...session, admin: true, k: fullRights }
        : isAuthenticated(req)
          ? { n: "Admin", r: "admin", admin: true, password: true, k: fullRights }
          : session;
      if (!viewer) {
        redirect(res, "/login");
        return;
      }
      const flash = getFlashMessage(url);
      const overview = () => modoApi(doc, viewer, "overview").catch((error) => ({ error: error.message }));

      if (pathname === "/modo" && method === "GET") {
        const live = await overview();
        return renderModoPlanning(res, doc, viewer, live, flash);
      }

      // Ajout d'une tache (droit "Modifie" sur l'activite) ou suggestion au streamer.
      if (pathname === "/modo/action" && method === "POST") {
        const form = await parseForm(req);
        const action = form.action === "suggest" ? "suggest" : "task.create";
        try {
          await modoApi(doc, viewer, action, { kind: form.kind, title: form.title, date: form.date, time: form.time, notes: form.notes });
          redirect(res, `/modo?success=${encodeURIComponent(action === "suggest" ? "Suggestion envoyee au streamer en MP" : "Ajoute au planning")}`);
        } catch (error) {
          redirect(res, `/modo?error=${encodeURIComponent(error.message)}`);
        }
        return;
      }

      const suggestionMatch = /^\/modo\/suggestions\/(\d{1,12})$/.exec(pathname);
      if (suggestionMatch && method === "POST") {
        const form = await parseForm(req);
        try {
          const result = form.decision === "delete"
            ? await modoApi(doc, viewer, "suggestion.delete", { id: Number(suggestionMatch[1]) })
            : await modoApi(doc, viewer, "suggestion.decide", { id: Number(suggestionMatch[1]), decision: form.decision === "accept" ? "accept" : "refuse" });
          redirect(res, `/modo?success=${encodeURIComponent(result.text || "Decision enregistree")}`);
        } catch (error) {
          redirect(res, `/modo?error=${encodeURIComponent(error.message)}`);
        }
        return;
      }

      renderNotFound(res, requestHost, pathname);
      return;
    }

    if (pathname === "/api/planning/sync" && method === "POST") {
      return handlePlanningSync(req, res);
    }

    if (pathname === "/go" && method === "GET") {
      const redirects = readRedirects();
      const source = normalizeSource(url.searchParams.get("to") || "");
      const item = redirects.find((entry) => entry.source === source && entry.public);

      if (!item) {
        renderNotFound(res, requestHost, pathname);
        return;
      }

      const resolvedTarget = resolveRedirectTarget(item.target, redirects, new Set([item.source]));
      if (!resolvedTarget) {
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(
          renderPage(
            "Erreur",
            `<p>La redirection pour <code>${escapeHtml(item.source)}</code> forme une boucle ou pointe vers une cible inexistante.</p>`
          )
        );
        return;
      }

      res.writeHead(301, {
        Location: resolvedTarget,
        "Cache-Control": "no-store",
        ...(!isReferenced(item) ? { "X-Robots-Tag": "noindex, nofollow" } : {})
      });
      res.end();
      if (!isPrefetchRequest(req)) {
        registerClick(item.source);
      }
      return;
    }

    if (pathname === "/admin" && method === "GET") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const redirects = readRedirects();
      const editSource = normalizeSource(url.searchParams.get("edit") || "");
      const editingRedirect = editSource
        ? redirects.find((item) => item.source === editSource) || null
        : null;
      const activeTab = url.searchParams.get("tab") || "";
      return renderAdmin(res, redirects, getFlashMessage(url), editingRedirect, activeTab);
    }

    if (pathname === "/admin/tiktok-export" && method === "GET") {
      if (!isAuthenticated(req)) return redirect(res, "/login");
      return renderTikTokExport(res, getFlashMessage(url));
    }

    if (pathname === "/admin/tiktok-export" && method === "POST") {
      if (!isAuthenticated(req)) return redirect(res, "/login");
      const form = await parseForm(req);
      try {
        const doc = await buildTikTokExport(form.account, form.limit);
        const account = doc.source.account.replace(/^@/, "").replace(/[^\w.-]+/g, "-");
        const date = doc.exportedAt.slice(0, 10);
        const asCsv = form.format === "csv";
        const body = asCsv ? tikTokExportToCsv(doc) : JSON.stringify(doc, null, 2) + "\n";
        res.writeHead(200, {
          "Content-Type": asCsv ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="tiktok-${account}-${date}.${asCsv ? "csv" : "json"}"`,
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
        });
        res.end(body);
      } catch (error) {
        console.error("[tiktok-export]", error.message);
        redirect(res, `/admin/tiktok-export?error=${encodeURIComponent(error.message || "Export TikTok impossible.")}`);
      }
      return;
    }

    if (pathname === "/admin/site" && method === "GET") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      return renderSiteSettings(res, getFlashMessage(url), getSiteConfig(), readRedirects(), siteOrigin(req));
    }

    if (pathname === "/admin/site" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const logoUrl = (form.logoUrl || "").trim();
      if (logoUrl && !parseAbsoluteTarget(logoUrl)) {
        redirect(res, "/admin/site?error=URL%20du%20logo%20invalide");
        return;
      }

      const faviconUrl = (form.faviconUrl || "").trim();
      if (faviconUrl && !parseAbsoluteTarget(faviconUrl)) {
        redirect(res, "/admin/site?error=URL%20du%20favicon%20invalide");
        return;
      }

      // Email de contact (optionnel) : bouton « Me contacter » sur la page publique.
      const contactEmail = (form.contactEmail || "").trim();
      if (contactEmail && !isValidContactEmail(contactEmail)) {
        redirect(res, "/admin/site?error=Adresse%20email%20invalide");
        return;
      }

      writeSiteConfig({
        title: (form.title || "").trim(),
        badge: (form.badge || "").trim(),
        tagline: (form.tagline || "").trim(),
        logoUrl,
        faviconUrl,
        contactEmail
      });
      redirect(res, "/admin/site?success=Personnalisation%20enregistree");
      return;
    }

    // Description de l'activite : encart a part, enregistre sans toucher aux autres reglages.
    if (pathname === "/admin/site/about" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const about = ((await parseForm(req)).about || "").replace(/\r\n?/g, "\n").trim().slice(0, ABOUT_MAX_LENGTH);
      writeSiteConfig({ about });
      redirect(res, `/admin/site?success=${encodeURIComponent(about ? "Description publiée" : "Description retirée")}`);
      return;
    }

    // Chaines mises en avant sur l'accueil : seules les cases decochees sont retenues.
    if (pathname === "/admin/site/channels" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const shown = (await parseFormParams(req)).getAll("channel");
      const hiddenChannels = detectedChannels(readRedirects())
        .map((link) => link.source)
        .filter((source) => !shown.includes(source));
      writeSiteConfig({ hiddenChannels });
      redirect(res, "/admin/site?success=Chaines%20enregistrees");
      return;
    }

    if (pathname === "/admin/site/groups/move" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const name = (form.name || "").trim();
      const direction = form.direction === "up" ? -1 : 1;
      const redirects = readRedirects();
      const allNames = Array.from(new Set(redirects.map((item) => (item.group || "").trim()).filter(Boolean)));
      const currentOrder = applyGroupOrder(allNames, getSiteConfig().groupOrder);
      const index = currentOrder.indexOf(name);
      const targetIndex = index + direction;

      if (index !== -1 && targetIndex >= 0 && targetIndex < currentOrder.length) {
        [currentOrder[index], currentOrder[targetIndex]] = [currentOrder[targetIndex], currentOrder[index]];
        writeSiteConfig({ groupOrder: currentOrder });
      }

      redirect(res, "/admin/site?success=Ordre%20des%20groupes%20mis%20a%20jour");
      return;
    }

    if (pathname === "/admin/site/groups/reorder" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const order = (form.order || "")
        .split("||")
        .map((value) => value.trim())
        .filter(Boolean);
      writeSiteConfig({ groupOrder: order });
      redirect(res, "/admin/site?success=Ordre%20des%20groupes%20mis%20a%20jour");
      return;
    }

    if (pathname === "/admin/site/groups/rename" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const oldName = (form.oldName || "").trim();
      const newName = (form.newName || "").trim();

      if (!oldName || !newName) {
        redirect(res, "/admin/site?error=Nom%20de%20groupe%20invalide");
        return;
      }

      if (oldName !== newName) {
        const redirects = readRedirects();
        let changed = false;
        for (const item of redirects) {
          if ((item.group || "").trim() === oldName) {
            item.group = newName;
            changed = true;
          }
        }
        if (changed) {
          writeRedirects(redirects);
        }

        const groupOrder = getSiteConfig().groupOrder.map((name) => (name === oldName ? newName : name));
        const seoGroups = [...new Set(getSiteConfig().seoGroups.map((name) => (name === oldName ? newName : name)))];
        writeSiteConfig({ groupOrder, seoGroups });
      }

      redirect(res, "/admin/site?success=Groupe%20renomme");
      return;
    }

    if (pathname === "/admin/monitoring" && method === "GET") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      return renderMonitoring(res, readMonitorConfig(), getFlashMessage(url));
    }

    if (pathname === "/admin/monitoring/webhooks" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const name = (form.name || "").trim();
      const url = (form.url || "").trim();

      if (!url || !parseAbsoluteTarget(url)) {
        redirect(res, "/admin/monitoring?error=URL%20de%20webhook%20invalide");
        return;
      }

      const threadId = parseThreadInput(form.thread);
      if (threadId === null) {
        redirect(res, "/admin/monitoring?error=" + encodeURIComponent("Post du forum invalide : colle le lien du post (clic droit sur le post > Copier le lien) ou son ID."));
        return;
      }
      const threadName = String(form.threadName || "").replace(/\s+/g, " ").trim().slice(0, 100);
      const draft = { url, threadId, threadName, name };
      const testResult = await sendMonitorEmbed(draft, {
        title: "Test de notification",
        description: "Si vous voyez ce message, ce webhook est correctement configure.",
        color: 0x6d5ef7,
        timestamp: new Date().toISOString()
      });

      if (!testResult.ok) {
        console.error(`[monitoring] echec du message de test: ${testResult.status || ""} ${testResult.error || ""}`);
        redirect(
          res,
          `/admin/monitoring?error=${encodeURIComponent(
            `Le message de test a echoue (${testResult.status || testResult.error || "erreur inconnue"}), webhook non enregistre.`
          )}`
        );
        return;
      }

      const config = readMonitorConfig();
      config.webhooks.push({
        id: crypto.randomBytes(4).toString("hex"),
        name: name || "Sans nom",
        url,
        ...(draft.threadId ? { threadId: draft.threadId } : {}),
        ...(threadName ? { threadName } : {}),
        isPrimary: config.webhooks.length === 0
      });
      writeMonitorConfig(config);
      redirect(res, "/admin/monitoring?success=Webhook%20enregistre%20et%20message%20de%20test%20envoye");
      return;
    }

    if (pathname === "/admin/monitoring/webhooks/delete" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const id = (form.id || "").trim();
      const config = readMonitorConfig();
      const wasPrimary = config.webhooks.find((w) => w.id === id)?.isPrimary;
      config.webhooks = config.webhooks.filter((w) => w.id !== id);
      if (wasPrimary && config.webhooks.length) {
        config.webhooks[0].isPrimary = true;
      }
      for (const bot of config.bots) {
        if (bot.webhookId === id) {
          bot.webhookId = "";
        }
      }
      writeMonitorConfig(config);
      redirect(res, "/admin/monitoring?success=Webhook%20retire");
      return;
    }

    if (pathname === "/admin/monitoring/webhooks/primary" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const id = (form.id || "").trim();
      const config = readMonitorConfig();
      for (const webhook of config.webhooks) {
        webhook.isPrimary = webhook.id === id;
      }
      writeMonitorConfig(config);
      redirect(res, "/admin/monitoring?success=Webhook%20principal%20mis%20a%20jour");
      return;
    }

    if (pathname === "/admin/monitoring/maintenance" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const done = form.state === "done";
      const config = readMonitorConfig();
      const webhook = getPrimaryWebhook(config);
      if (!webhook) {
        redirect(res, "/admin/monitoring?error=Aucun%20webhook%20principal%20configure");
        return;
      }

      const sendResult = await sendMonitorEmbed(webhook, done
        ? {
            title: "✅ Maintenance terminée",
            description: "La maintenance est terminée, le serveur est de nouveau disponible.",
            color: 0x3ddc84,
            timestamp: new Date().toISOString()
          }
        : {
            title: "Maintenance en cours",
            description: "Le serveur est actuellement en maintenance.",
            color: 0xfee75c,
            timestamp: new Date().toISOString()
          });

      redirect(
        res,
        sendResult.ok
          ? `/admin/monitoring?success=${encodeURIComponent(done ? "Fin de maintenance annoncee" : "Annonce de maintenance envoyee")}`
          : `/admin/monitoring?error=${encodeURIComponent(`Echec de l'envoi (${sendResult.status || sendResult.error || "erreur"})`)}`
      );
      return;
    }

    if (pathname === "/admin/monitoring/bots" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const name = (form.name || "").trim();
      const guildId = (form.guildId || "").trim();
      const botId = (form.botId || "").trim();
      const botUsername = (form.botUsername || "").trim();
      const webhookId = (form.webhookId || "").trim();

      if (!guildId || (!botId && !botUsername)) {
        redirect(res, "/admin/monitoring?error=ID%20de%20serveur%20et%20ID%20ou%20nom%20du%20bot%20requis");
        return;
      }

      const config = readMonitorConfig();
      config.bots.push({
        id: crypto.randomBytes(4).toString("hex"),
        name,
        guildId,
        botId,
        botUsername,
        webhookId,
        status: "inconnu",
        lastCheckedAt: "",
        lastError: ""
      });
      writeMonitorConfig(config);
      redirect(res, "/admin/monitoring?success=Bot%20ajoute");
      return;
    }

    if (pathname === "/admin/monitoring/bots/delete" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const id = (form.id || "").trim();
      const config = readMonitorConfig();
      config.bots = config.bots.filter((bot) => bot.id !== id);
      writeMonitorConfig(config);
      redirect(res, "/admin/monitoring?success=Bot%20retire");
      return;
    }

    if (pathname === "/admin/monitoring/bots/webhook" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const id = (form.id || "").trim();
      const webhookId = (form.webhookId || "").trim();
      const config = readMonitorConfig();
      const bot = config.bots.find((entry) => entry.id === id);
      if (bot) {
        bot.webhookId = webhookId;
        writeMonitorConfig(config);
      }
      redirect(res, "/admin/monitoring?success=Webhook%20du%20bot%20mis%20a%20jour");
      return;
    }

    if (pathname === "/admin/monitoring/bots/check" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const id = (form.id || "").trim();
      const config = readMonitorConfig();
      const bot = config.bots.find((entry) => entry.id === id);

      if (bot) {
        await checkAndNotifyBot(bot, config);
        writeMonitorConfig(config);
      }

      redirect(res, "/admin/monitoring?success=Verification%20effectuee");
      return;
    }

    if (pathname === "/admin/monitoring/bots/maintenance" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const id = (form.id || "").trim();
      const config = readMonitorConfig();
      const bot = config.bots.find((entry) => entry.id === id);

      if (!bot) {
        redirect(res, "/admin/monitoring?error=Bot%20introuvable");
        return;
      }

      const webhook = getBotWebhook(config, bot);
      if (!webhook) {
        redirect(res, "/admin/monitoring?error=Aucun%20webhook%20configure%20pour%20ce%20bot");
        return;
      }

      const label = bot.name || bot.botUsername || bot.botId;
      const sendResult = await sendMonitorEmbed(webhook, {
        title: label,
        description: "Ce bot est actuellement en maintenance.",
        color: 0xfee75c,
        timestamp: new Date().toISOString()
      });

      redirect(
        res,
        sendResult.ok
          ? "/admin/monitoring?success=Annonce%20de%20maintenance%20envoyee"
          : `/admin/monitoring?error=${encodeURIComponent(`Echec de l'envoi (${sendResult.status || sendResult.error || "erreur"})`)}`
      );
      return;
    }

    if (pathname === "/admin/stats" && method === "GET") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const statsTab = url.searchParams.get("tab") || "";
      return renderStats(res, readRedirects().filter(isPubliclyVisible), getFlashMessage(url), statsTab);
    }

    if (pathname === "/admin/stats/reset" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const source = normalizeSource(form.source || "");
      const tab = (form.tab || "").trim();
      const redirects = readRedirects();
      const item = redirects.find((entry) => entry.source === source);
      if (item) {
        item.clicks = 0;
        writeRedirects(redirects);
      }
      const query = new URLSearchParams({ success: "Compteur remis a zero" });
      if (tab) {
        query.set("tab", tab);
      }
      redirect(res, `/admin/stats?${query.toString()}`);
      return;
    }

    if (pathname === "/admin/redirects" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const rawOriginalSource = (form.originalSource || "").trim();
      const originalSource = rawOriginalSource ? normalizeSource(rawOriginalSource) : "";
      const useFinalLink = form.useFinalLink === "on";
      const rawSource = (form.source || "").trim();
      const tab = (form.tab || "").trim();

      if (!rawSource && !useFinalLink) {
        redirect(res, buildAdminRedirectUrl({ error: "La source est requise.", tab }));
        return;
      }

      const source = rawSource ? normalizeSource(rawSource) : generatePlaceholderSource();
      const allRedirects = readRedirects();
      const target = completeTargetScheme((form.target || "").trim(), allRedirects);
      const editIndex = originalSource ? allRedirects.findIndex((item) => item.source === originalSource) : -1;
      const existingRedirects = allRedirects.filter((item) => item.source !== originalSource);

      const error = validateRedirectInput(source, target, existingRedirects);
      if (error) {
        redirect(res, buildAdminRedirectUrl({ error, tab }));
        return;
      }

      const customImageUrl = (form.customImageUrl || "").trim();
      if (customImageUrl && !parseAbsoluteTarget(customImageUrl)) {
        redirect(res, buildAdminRedirectUrl({ error: "URL d'image invalide.", tab }));
        return;
      }

      const spotifyMeta = isSpotifyUrl(target) ? await fetchSpotifyOEmbed(target) : null;
      const steamMeta = isSteamUrl(target) ? await fetchSteamAppDetails(target) : null;

      const savedRedirect = {
        source,
        target,
        code: 301,
        updatedAt: new Date().toISOString(),
        adminLabel: (form.adminLabel || "").trim(),
        public: form.public === "on",
        // Vide : le lien suit le reglage de sa categorie.
        seo: ["on", "off"].includes(form.seo) ? form.seo : "",
        publicLabel: (form.publicLabel || "").trim(),
        group: (form.groupNew || "").trim() || (form.groupSelect || "").trim(),
        useFinalLink,
        customImageUrl,
        spotifyTitle: spotifyMeta ? spotifyMeta.title : "",
        spotifyImage: spotifyMeta ? spotifyMeta.thumbnailUrl : "",
        steamTitle: steamMeta ? steamMeta.title : "",
        steamImage: steamMeta ? steamMeta.imageUrl : ""
      };

      if (editIndex === -1) {
        existingRedirects.push(savedRedirect);
      } else {
        existingRedirects.splice(Math.min(editIndex, existingRedirects.length), 0, savedRedirect);
      }
      writeRedirects(existingRedirects);
      redirect(
        res,
        buildAdminRedirectUrl({
          success: originalSource ? "Redirection modifiee" : "Redirection enregistree",
          tab
        })
      );
      return;
    }

    // Referencement d'une categorie entiere : tous ses liens, y compris les futurs, suivent ce choix.
    if (pathname === "/admin/redirects/group-seo" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const group = (form.group || "").trim();
      const enabled = form.seo === "on";
      const seoGroups = getSiteConfig().seoGroups.filter((name) => name !== group);
      if (enabled) {
        seoGroups.push(group);
      }
      writeSiteConfig({ seoGroups });
      writeRedirects(readRedirects().map((item) => ((item.group || "").trim() === group ? { ...item, seo: "" } : item)));
      redirect(
        res,
        buildAdminRedirectUrl({
          success: enabled ? "Categorie referencee (Google et IA)" : "Categorie non referencee (Google et IA)",
          tab: (form.tab || "").trim()
        })
      );
      return;
    }

    if (pathname === "/admin/redirects/delete" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const source = normalizeSource(form.source || "");
      const tab = (form.tab || "").trim();
      const redirects = readRedirects().filter((item) => item.source !== source);
      writeRedirects(redirects);
      redirect(res, buildAdminRedirectUrl({ success: "Redirection supprimee", tab }));
      return;
    }

    if (pathname === "/admin/redirects/move" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const source = normalizeSource(form.source || "");
      const direction = form.direction === "up" ? -1 : 1;
      const tab = (form.tab || "").trim();
      const redirects = readRedirects();
      const index = redirects.findIndex((item) => item.source === source);
      const targetIndex = index + direction;

      if (index !== -1 && targetIndex >= 0 && targetIndex < redirects.length) {
        [redirects[index], redirects[targetIndex]] = [redirects[targetIndex], redirects[index]];
        writeRedirects(redirects);
      }

      redirect(res, buildAdminRedirectUrl({ success: "Ordre mis a jour", tab }));
      return;
    }

    if (pathname === "/admin/redirects/reorder" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const tab = (form.tab || "").trim();
      const order = (form.order || "")
        .split("||")
        .map((value) => normalizeSource(value))
        .filter(Boolean);
      const orderSet = new Set(order);
      const redirects = readRedirects();
      const itemsBySource = new Map(redirects.map((item) => [item.source, item]));

      const reordered = [];
      let inserted = false;
      for (const item of redirects) {
        if (!orderSet.has(item.source)) {
          reordered.push(item);
          continue;
        }
        if (!inserted) {
          for (const source of order) {
            const orderedItem = itemsBySource.get(source);
            if (orderedItem) {
              reordered.push(orderedItem);
            }
          }
          inserted = true;
        }
      }

      writeRedirects(reordered);
      redirect(res, buildAdminRedirectUrl({ success: "Ordre mis a jour", tab }));
      return;
    }

    const redirects = readRedirects();
    const sourceCandidates = buildSourceCandidates(requestHost, pathname);
    const match =
      redirects.find((item) => sourceCandidates.includes(item.source)) ||
      redirects.find((item) => matchesWildcardSource(item.source, requestHost, pathname));

    if (match) {
      const resolvedTarget = resolveRedirectTarget(match.target, redirects, new Set([match.source]));
      if (!resolvedTarget) {
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(
          renderPage(
            "Erreur",
            `<p>La redirection pour <code>${escapeHtml(match.source)}</code> forme une boucle ou pointe vers une cible inexistante.</p>`
          )
        );
        return;
      }

      res.writeHead(301, { Location: resolvedTarget, "Cache-Control": "no-store" });
      res.end();
      if (!isPrefetchRequest(req)) {
        registerClick(match.source);
      }
      return;
    }

    // Copie des anciens groupes locaux des tickets, a importer a la main sur rooky-tv si le site n'est
    // plus relie (sinon ils y sont envoyes tout seuls).
    if (pathname === "/admin/groupes-tickets.json" && method === "GET") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="groupes-tickets.json"',
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify(readModoGroups(), null, 2));
      return;
    }

    if (pathname === "/admin/planning" && method === "GET") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      return renderPlanning(res, readPlanning(planningSiteChannel()), getFlashMessage(url), requestOrigin(req));
    }

    if (pathname === "/admin/planning/image.png" && method === "GET") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      try {
        const png = await renderPlanningImage({ ...readPlanning(planningSiteChannel()), siteUrl: requestOrigin(req) });
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        res.end(png);
      } catch (error) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end(error.message);
      }
      return;
    }

    if (pathname === "/admin/planning/image" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const back = (key, message) => `/admin/planning?${key}=${encodeURIComponent(message)}`;
      const channel = planningSiteChannel();
      if (!channel) {
        redirect(res, back("error", "Indique d'abord la chaine Twitch de ce site."));
        return;
      }
      const doc = readPlanning(channel);
      const next = { ...doc, siteUrl: requestOrigin(req) };
      if (form.action === "remove") {
        await planningDeleteMessages(doc);
        writePlanning({ ...next, imageWebhookUrl: "", imageMessageId: "", imageDayIds: [], imageThreadId: "", imageKey: "", imageError: "" });
        redirect(res, back("success", "Webhook retire, image effacee"));
        return;
      }
      const url = String(form.webhookUrl || "").trim();
      if (url && !PLANNING_WEBHOOK.test(url)) {
        redirect(res, back("error", "Ce n'est pas une adresse de webhook Discord (https://discord.com/api/webhooks/...)."));
        return;
      }
      const name = String(form.webhookName || "").replace(/\s+/g, " ").trim().slice(0, 80);
      if (/discord|clyde/i.test(name)) {
        redirect(res, back("error", "Discord refuse les noms de webhook qui contiennent « discord » ou « clyde »."));
        return;
      }
      const changedUrl = url && url !== doc.imageWebhookUrl;
      if (changedUrl) {
        // Nouveau salon : la photo et les messages des streams de l'ancien salon sont effaces.
        await planningDeleteMessages(doc);
      }
      writePlanning({
        ...next,
        imageWebhookUrl: changedUrl ? url : doc.imageWebhookUrl,
        imageWebhookName: name,
        ...(changedUrl ? { imageMessageId: "", imageDayIds: [], imageThreadId: "", imageKey: "" } : {})
      });
      try {
        // Premier webhook ou "Republier" : nouveau message (avec la mention choisie) ; sinon mise a jour.
        const fresh = changedUrl || form.action === "publish";
        await queuePlanningImage(fresh ? "new" : "update", { ping: form.ping || "" });
        redirect(res, back("success", fresh ? "Image publiee sur Discord : elle suivra le planning toute seule" : "Enregistre, image mise a jour"));
      } catch (error) {
        redirect(res, back("error", error.message));
      }
      return;
    }

    if (pathname === "/admin/planning" && method === "POST") {
      if (!isAuthenticated(req)) {
        redirect(res, "/login");
        return;
      }

      const form = await parseForm(req);
      const back = (key, message) => `/admin/planning?${key}=${encodeURIComponent(message)}`;
      const channel = normalizePlanningChannel(form.channel || "") || planningSiteChannel();
      if (!channel) {
        redirect(res, back("error", "Indique la chaine Twitch de ce site."));
        return;
      }
      if (channel !== planningSiteChannel()) {
        writeSiteConfig({ planningChannel: channel });
      }
      const doc = readPlanning(channel);
      const newKey = form.action === "newkey" || !doc.syncKey;
      writePlanning({ ...doc, syncKey: newKey ? crypto.randomBytes(24).toString("base64url") : doc.syncKey });
      redirect(
        res,
        back("success", form.action === "newkey" ? "Nouveau code cree : colle-le dans rooky-tv (l'ancien ne marche plus)" : "Enregistre")
      );
      return;
    }

    // Mon setup : page publique, script a telecharger (adresse du site remplie a la volee), admin.
    // /config : adresse courte de la page setup, a mettre telle quelle dans une commande !config.
    if ((pathname === "/setup" || pathname === "/config") && (method === "GET" || method === "HEAD")) {
      return renderPublicSetup(res, readSetup(), siteOrigin(req));
    }

    // Commande Twitch !config : la config sur une ligne de chat, a jour avec le setup enregistre.
    // Pour les bots qui lisent une adresse : Nightbot $(urlfetch ...), StreamElements ${customapi....}.
    if (pathname === "/setup/config" && method === "GET") {
      const max = Math.min(500, Math.max(100, Number(url.searchParams.get("max")) || 450));
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
      res.end(setupChatLine(readSetup(), requestOrigin(req), max));
      return;
    }

    if (pathname === "/setup/verification" && method === "GET") {
      return renderSetupVerification(res, requestOrigin(req), await setupGithubHash());
    }

    if (pathname === "/setup/Mon-Setup-Twitch.ps1" && method === "GET") {
      const body = setupScriptBody();
      if (!body) return renderNotFound(res, requestHost, pathname);
      // ?run (commande irm | iex) : texte brut ; sinon fichier a telecharger.
      res.writeHead(200, url.searchParams.has("run")
        ? { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
        : { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="Mon-Setup-Twitch.ps1"', "Cache-Control": "no-store" });
      res.end(body);
      return;
    }

    if (pathname === "/admin/setup" && method === "GET") {
      if (!isAuthenticated(req)) return redirect(res, "/login");
      return renderAdminSetup(res, readSetup(), getFlashMessage(url), requestOrigin(req), await setupGithubHash());
    }

    if (pathname === "/admin/setup" && method === "POST") {
      if (!isAuthenticated(req)) return redirect(res, "/login");
      const form = await parseForm(req);
      const back = (key, message) => redirect(res, `/admin/setup?${key}=${encodeURIComponent(message)}`);
      if (form.action === "clear") {
        writeSetup({ text: "", title: "", intro: "", updatedAt: Date.now() });
        return back("success", "Setup efface : la page /setup est vide.");
      }
      const text = String(form.text || "").replace(/\r\n/g, "\n").trim().slice(0, 30000);
      const parsed = parseSetupText(text);
      if (text && !parsed.count) return back("error", "Aucun composant reconnu : colle le texte donne par le bouton « Copier le resultat » du script.");
      writeSetup({
        text,
        title: String(form.title || "").replace(/\s+/g, " ").trim().slice(0, 80),
        intro: String(form.intro || "").trim().slice(0, 500),
        updatedAt: Date.now()
      });
      return back("success", text ? `Setup enregistre : ${parsed.count} composant${parsed.count > 1 ? "s" : ""} sur /setup.` : "Enregistre.");
    }

    if (pathname === "/") {
      return renderHome(res, redirects, siteOrigin(req));
    }

    renderNotFound(res, requestHost, pathname);
  } catch (error) {
    res.writeHead(500, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderPage("Erreur", `<p>Erreur interne: ${escapeHtml(error.message)}</p>`));
  }
};

startServer().catch((error) => {
  console.error(`[startup] ${error.message}`);
  process.exit(1);
});

function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function ensureDataFile() {
  if (!fs.existsSync(STORAGE_DIR)) {
    fs.mkdirSync(STORAGE_DIR, { recursive: true });
  }
  if (!fs.existsSync(spaceDir())) {
    fs.mkdirSync(spaceDir(), { recursive: true });
  }

  if (!fs.existsSync(REDIRECTS_FILE())) {
    fs.writeFileSync(REDIRECTS_FILE(), "[]\n", "utf8");
  }

  if (!fs.existsSync(SITE_CONFIG_FILE())) {
    fs.writeFileSync(SITE_CONFIG_FILE(), "{}\n", "utf8");
  }

  if (!fs.existsSync(MONITORS_FILE())) {
    fs.writeFileSync(MONITORS_FILE(), JSON.stringify({ webhooks: [], bots: [] }, null, 2) + "\n", "utf8");
  }
  if (!fs.existsSync(SITE_REQUESTS_FILE)) fs.writeFileSync(SITE_REQUESTS_FILE, "[]\n", "utf8");
}

function readSiteRequests() {
  ensureDataFile();
  try { const value = JSON.parse(fs.readFileSync(SITE_REQUESTS_FILE, "utf8")); return Array.isArray(value) ? value : []; } catch { return []; }
}

function writeSiteRequests(requests) { fs.writeFileSync(SITE_REQUESTS_FILE, `${JSON.stringify(requests, null, 2)}\n`, "utf8"); }
function findSiteRequest(guildId) { return readSiteRequests().find((entry) => String(entry.guildId) === String(guildId)) || null; }

function upsertSiteRequest(identity, siteUrl) {
  if (identity.role !== "owner") return;
  const requests = readSiteRequests();
  let item = requests.find((entry) => String(entry.guildId) === String(identity.guildId));
  if (!item) { item = { id: crypto.randomBytes(10).toString("hex"), guildId: String(identity.guildId), createdAt: Date.now() }; requests.push(item); }
  Object.assign(item, { guildName: String(identity.guildName || identity.guildId).slice(0, 100), ownerId: String(identity.userId), ownerName: String(identity.displayName || "Propriétaire Discord").slice(0, 80), siteUrl, status: item.status === "accepted" ? "accepted" : "pending", updatedAt: Date.now() });
  writeSiteRequests(requests);
}

const BOT_SITE_URL = (process.env.BOT_SITE_URL || "https://bot.rooky.fr").replace(/\/+$/, "");

// Demande acceptee « Héberger ici » : nouvel espace pour le domaine de la demande. Chaine Twitch
// donnee : planning relie tout de suite, le code de liaison est deverrouille pour le proprietaire
// sur /register (sinon il la regle lui-meme dans Admin > Planning de son espace).
function createHostedSpace(request, channelInput) {
  let host = "";
  try { host = bareHost(new URL(request.siteUrl).host); } catch { host = ""; }
  if (!host || !isDnsHostname(host)) return { error: "Le domaine de la demande est invalide." };
  // Jamais un domaine de l'espace principal, ni un domaine deja utilise par ses redirections
  // (source « domaine/chemin » ou « *.domaine ») : ses liens publics resteraient sinon introuvables.
  if (MAIN_SITE_HOSTS.includes(host)) return { error: `${host} est le domaine de l'espace principal : il ne peut pas devenir un autre espace.` };
  const mainHosts = readRedirects().map((r) => String(r.source || "")).filter((src) => !src.startsWith("/"))
    .map((src) => bareHost(src.split("/")[0]));
  const usedByMain = mainHosts.find((h) => h === host || (h.startsWith("*.") && host.endsWith(h.slice(1))));
  if (usedByMain) return { error: `${host} est déjà utilisé par les redirections de l'espace principal (${usedByMain}).` };
  const spaces = readSpaces();
  const taken = spaces.find((sp) => (sp.domains || []).some((d) => bareHost(d) === host) && sp.id !== request.spaceId);
  if (taken) return { error: `Le domaine ${host} est déjà utilisé par un autre espace.` };
  const id = request.spaceId || `${host.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28)}-${crypto.randomBytes(3).toString("hex")}`;
  const space = {
    id,
    domains: [host],
    guildId: String(request.guildId),
    guildName: String(request.guildName || ""),
    ownerId: String(request.ownerId),
    ownerName: String(request.ownerName || ""),
    siteUrl: `https://${host}`,
    createdAt: Date.now()
  };
  writeSpaces([...spaces.filter((sp) => sp.id !== id), space]);
  const channel = normalizePlanningChannel(channelInput);
  let linkCode = "";
  if (channel) {
    spaceContext.run(space, () => {
      ensureDataFile();
      writeSiteConfig({ planningChannel: channel, title: String(request.guildName || "").slice(0, 60) || undefined });
      const doc = readPlanning(channel);
      const syncKey = doc.syncKey || crypto.randomBytes(24).toString("base64url");
      writePlanning({ ...doc, syncKey });
      linkCode = `https://${host}/api/planning/sync#${syncKey}`;
    });
  } else {
    spaceContext.run(space, () => {
      ensureDataFile();
      if (request.guildName) writeSiteConfig({ title: String(request.guildName).slice(0, 60) });
    });
  }
  return { space, linkCode };
}

// Connexion a l'administration d'un espace (autre domaine) : Discord via bot.rooky.fr.
function renderSpaceLogin(res, flash = {}) {
  const space = currentSpace();
  const content = `<section class="card auth-card">
    <h1>Administration</h1>
    <p>Espace de <strong>${escapeHtml(space?.guildName || space?.domains?.[0] || "")}</strong>. Réservé au propriétaire du serveur Discord de l'espace.</p>
    ${renderMessages(flash)}
    <a href="/admin/discord" class="link-button" style="display:flex;justify-content:center;">Se connecter avec Discord (bot.rooky.fr)</a>
    ${readPlanning(planningSiteChannel()).program?.modoUrl ? `<a href="/modo/login" class="link-button secondary" style="display:flex;justify-content:center;margin-top:12px;">\ud83d\udee1\ufe0f Accès modo</a>` : ""}
    <a href="/" class="link-button secondary back-home-link">Retour à l'accueil</a>
  </section>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Connexion", content));
}

function readRegisterIdentity(req) {
  const signed = parseCookies(req.headers.cookie || "").site_register || "";
  const payload = signed ? verifyToken(signed) : "";
  if (!payload) return null;
  try { const identity = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); return identity?.userId && identity?.guildId && Number(identity.e) > Date.now() ? identity : null; } catch { return null; }
}

const ABOUT_MAX_LENGTH = 1500;
// Modele montre dans l'encart de la description (jamais publie tel quel).
const aboutExample = (name) => `${name} est un streamer et créateur de contenu francophone, connu pour ses lives de [jeu de rôle (RP)].`;

const DEFAULT_SITE_CONFIG = {
  title: "Rooky",
  badge: "Liens officiels",
  tagline: "Retrouvez ici tous mes liens et comptes officiels, reunis au meme endroit.",
  logoUrl: ""
};

function readSiteConfig() {
  ensureDataFile();
  try {
    const raw = fs.readFileSync(SITE_CONFIG_FILE(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeSiteConfig(nextConfig) {
  const current = readSiteConfig();
  const merged = { ...current, ...nextConfig };
  fs.writeFileSync(SITE_CONFIG_FILE(), `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

function isValidContactEmail(value) {
  const email = String(value || "").trim();
  return email.length <= 120 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email);
}

function getSiteConfig() {
  const config = readSiteConfig();
  return {
    title: String(config.title || "").trim() || DEFAULT_SITE_CONFIG.title,
    badge: String(config.badge || "").trim() || DEFAULT_SITE_CONFIG.badge,
    tagline: String(config.tagline || "").trim() || DEFAULT_SITE_CONFIG.tagline,
    about: String(config.about || "").trim(),
    logoUrl: String(config.logoUrl || "").trim(),
    faviconUrl: String(config.faviconUrl || "").trim(),
    contactEmail: isValidContactEmail(config.contactEmail) ? String(config.contactEmail).trim() : "",
    hiddenChannels: Array.isArray(config.hiddenChannels) ? config.hiddenChannels.filter((v) => typeof v === "string") : [],
    // Categories referencees par Google et les IA ("" : liens sans groupe). Aucune par defaut.
    seoGroups: Array.isArray(config.seoGroups) ? config.seoGroups.filter((v) => typeof v === "string") : [],
    groupOrder: Array.isArray(config.groupOrder) ? config.groupOrder.filter((v) => typeof v === "string") : []
  };
}

function logStorageStatus() {
  const storageExists = fs.existsSync(STORAGE_DIR);
  const fileExists = fs.existsSync(REDIRECTS_FILE());
  let writable = false;

  try {
    fs.accessSync(STORAGE_DIR, fs.constants.R_OK | fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }

  console.log(`[storage] DATA_DIR=${STORAGE_DIR}`);
  console.log(`[storage] directory_exists=${storageExists} file_exists=${fileExists} read_write=${writable}`);
}

async function startServer() {
  logStorageStatus();

  http.createServer(requestListener).listen(PORT, () => {
    console.log(`Application disponible sur http://localhost:${PORT}`);
  });

  // Taches de fond : une fois par espace (chacun ses fichiers).
  forEachSpace(() => runMonitorChecks().catch((error) => console.error(`[monitoring] ${error.message}`)));
  setInterval(() => {
    forEachSpace(() => runMonitorChecks().catch((error) => console.error(`[monitoring] ${error.message}`)));
  }, MONITOR_INTERVAL_MS);

  // Image Discord du programme : passe au jour suivant ("Aujourd'hui", jours passes) meme sans envoi.
  // (startServer tourne avant l'initialisation des constantes du bas du fichier : valeur ecrite ici.)
  setInterval(() => {
    forEachSpace(() => queuePlanningImage("auto").catch(() => {}));
  }, 10 * 60 * 1000);

  // 08:00 (Paris) : l'image est republiee en nouveau message (en bas du salon), une fois par jour.
  setInterval(() => forEachSpace(planningDailyRepost), 60 * 1000);
  // Anciens groupes locaux des tickets : envoyes a rooky-tv au demarrage, reessaye jusqu'a reussite.
  setTimeout(() => forEachSpace(sendModoGroups), 15 * 1000);
  setInterval(() => forEachSpace(sendModoGroups), 10 * 60 * 1000);
}

// Republication quotidienne de l'image du programme a 08:00 (heure de Paris), sans mention. Une fois
// par jour (imageRepostDay) ; deja publiee ce matin apres 08:00 (redemarrage) : rien de plus.
function planningDailyRepost() {
  try {
    const channel = planningSiteChannel();
    if (!channel) {
      return;
    }
    const doc = readPlanning(channel);
    if (!doc.imageWebhookUrl) {
      return;
    }
    const parisDayHour = (at) => {
      const p = Object.fromEntries(new Intl.DateTimeFormat("fr-CA", {
        timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23"
      }).formatToParts(at).map((x) => [x.type, x.value]));
      return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
    };
    const now = parisDayHour(new Date());
    if (now.hour < 8 || doc.imageRepostDay === now.day) {
      return;
    }
    writePlanning({ ...doc, imageRepostDay: now.day });
    const last = doc.imageNewAt ? parisDayHour(new Date(doc.imageNewAt)) : null;
    if (doc.imageMessageId && last && last.day === now.day && last.hour >= 8) {
      return;
    }
    queuePlanningImage("new").catch((error) => console.error(`[planning] republication de 08:00 : ${error.message}`));
  } catch (error) {
    console.error(`[planning] republication de 08:00 : ${error.message}`);
  }
}

function isDnsHostname(host) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(host);
}

function readRedirects() {
  ensureDataFile();
  try {
    const raw = fs.readFileSync(REDIRECTS_FILE(), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRedirects(redirects) {
  fs.writeFileSync(REDIRECTS_FILE(), `${JSON.stringify(redirects, null, 2)}\n`, "utf8");
}

function isPrefetchRequest(req) {
  const purpose = (
    req.headers["sec-purpose"] ||
    req.headers["purpose"] ||
    req.headers["x-purpose"] ||
    req.headers["x-moz"] ||
    ""
  ).toLowerCase();
  return purpose.includes("prefetch") || purpose.includes("preview") || purpose.includes("prerender");
}

function registerClick(source) {
  const redirects = readRedirects();
  const item = redirects.find((entry) => entry.source === source);
  if (!item) {
    return;
  }
  item.clicks = (item.clicks || 0) + 1;
  writeRedirects(redirects);
}

function normalizePath(input) {
  const trimmed = (input || "").trim();
  if (!trimmed || trimmed === "/") {
    return "/";
  }

  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.replace(/\/+$/g, "") || "/";
}

function normalizeHost(input) {
  const trimmed = (input || "").trim().toLowerCase();
  return trimmed.replace(/:\d+$/, "");
}

function formatSource(host, pathname) {
  return host ? `${host}${pathname}` : pathname;
}

function buildSourceCandidates(host, pathname) {
  const candidates = [];
  const seen = new Set();

  for (const candidateHost of buildHostVariants(host)) {
    const candidate = formatSource(candidateHost, pathname);
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    candidates.push(candidate);
  }

  if (!seen.has(pathname)) {
    candidates.push(pathname);
  }

  return candidates;
}

function buildHostVariants(host) {
  const normalizedHost = normalizeHost(host);
  if (!normalizedHost) {
    return [""];
  }

  const variants = [normalizedHost];
  if (shouldAllowWwwAlias(normalizedHost)) {
    if (normalizedHost.startsWith("www.")) {
      variants.push(normalizedHost.slice(4));
    } else {
      variants.push(`www.${normalizedHost}`);
    }
  }

  return Array.from(new Set(variants.filter(Boolean)));
}

function shouldAllowWwwAlias(host) {
  return host.includes(".") && host !== "localhost" && !host.endsWith(".local");
}

function matchesWildcardSource(source, requestHost, pathname) {
  const slashIndex = source.indexOf("/");
  const hostPart = slashIndex === -1 ? source : source.slice(0, slashIndex);
  if (!hostPart.startsWith("*.")) {
    return false;
  }

  const baseDomain = hostPart.slice(2);
  if (!baseDomain || !requestHost || !requestHost.endsWith(`.${baseDomain}`)) {
    return false;
  }

  const sourcePath = slashIndex === -1 ? "/" : normalizePath(source.slice(slashIndex));
  return sourcePath === pathname;
}

function normalizeSource(input) {
  const trimmed = (input || "").trim();
  if (!trimmed) {
    return "";
  }

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const parsed = new URL(trimmed);
    return formatSource(normalizeHost(parsed.host), normalizePath(parsed.pathname));
  }

  if (trimmed.startsWith("/")) {
    return normalizePath(trimmed);
  }

  if (trimmed.includes(".")) {
    const parsed = new URL(`http://${trimmed}`);
    return formatSource(normalizeHost(parsed.host), normalizePath(parsed.pathname));
  }

  return normalizePath(trimmed);
}

// Une cible saisie sans http(s):// (ex. « youtube.com/xyz ») est un site externe, sauf si elle
// correspond a une source deja enregistree (redirection interne).
function completeTargetScheme(target, redirects = []) {
  if (!target || parseAbsoluteTarget(target) || target.startsWith("/")) {
    return target;
  }
  const hostPart = target.split(/[/?#]/)[0];
  if (!hostPart.includes(".")) {
    return target;
  }
  try {
    const normalized = normalizeSource(target);
    if (redirects.some((item) => item.source === normalized)) {
      return target;
    }
  } catch {}
  const candidate = `https://${target}`;
  return parseAbsoluteTarget(candidate) ? candidate : target;
}

function validateRedirectInput(source, target, redirects = []) {
  if (!source) {
    return "La source est requise.";
  }

  const sourcePath = extractSourcePath(source);
  if (
    sourcePath === "/admin" ||
    sourcePath.startsWith("/admin/") ||
    sourcePath === "/login" ||
    sourcePath === "/logout" ||
    sourcePath === "/go" ||
    sourcePath === "/planning" ||
    sourcePath.startsWith("/api/")
  ) {
    return "Ce chemin est reserve a l'administration.";
  }

  const sourceSlashIndex = source.indexOf("/");
  const sourceHostPart = sourceSlashIndex === -1 ? source : source.slice(0, sourceSlashIndex);
  if (sourceHostPart.startsWith("*.") && !isDnsHostname(sourceHostPart.slice(2))) {
    return "Le domaine wildcard doit etre au format *.exemple.fr.";
  }

  if (!target) {
    return "La cible est requise.";
  }

  const parsedTarget = parseAbsoluteTarget(target);
  if (parsedTarget) {
    if (isLocalTarget(parsedTarget)) {
      return "La cible doit etre un site externe.";
    }
    return "";
  }

  let normalizedTarget = "";
  try {
    normalizedTarget = normalizeSource(target);
  } catch {
    return "La cible doit etre une URL absolue valide ou une source existante.";
  }

  if (!normalizedTarget) {
    return "La cible doit etre une URL absolue valide ou une source existante.";
  }

  if (normalizedTarget === source) {
    return "La cible ne peut pas pointer vers elle-meme.";
  }

  const redirectMap = new Map(redirects.map((item) => [item.source, item.target]));
  if (!redirectMap.has(normalizedTarget)) {
    return "La cible interne doit correspondre a une source deja enregistree.";
  }

  if (!resolveRedirectTarget(normalizedTarget, redirects, new Set([source]))) {
    return "Cette cible interne cree une boucle de redirection.";
  }

  return "";
}

function extractSourcePath(source) {
  const slashIndex = source.indexOf("/");
  return slashIndex === -1 ? "/" : normalizePath(source.slice(slashIndex));
}

function isLocalTarget(parsedUrl) {
  const hostname = (parsedUrl.hostname || "").toLowerCase();
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".local")
  );
}

function parseAbsoluteTarget(target) {
  try {
    const parsed = new URL(target);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveRedirectTarget(target, redirects, visited = new Set()) {
  const parsedTarget = parseAbsoluteTarget(target);
  if (parsedTarget) {
    return parsedTarget.toString();
  }

  let normalizedTarget = "";
  try {
    normalizedTarget = normalizeSource(target);
  } catch {
    return "";
  }

  if (!normalizedTarget || visited.has(normalizedTarget)) {
    return "";
  }

  const nextRedirect = redirects.find((item) => item.source === normalizedTarget);
  if (!nextRedirect) {
    return "";
  }

  visited.add(normalizedTarget);
  return resolveRedirectTarget(nextRedirect.target, redirects, visited);
}

// Administrateur du site entier (tous les espaces) : mot de passe ADMIN_*, ou owner / admin de
// rooky-tv connecte par Discord (« Acces modo »).
function isSuperAdmin(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  const signed = cookies.session;
  const token = signed ? verifyToken(signed) : "";
  if (token && sessions.has(token)) {
    return true;
  }
  return readModoSession(req, planningSiteChannel())?.a === true;
}

// Proprietaire de l'espace en cours (autre domaine que l'espace principal) : connecte par Discord
// via bot.rooky.fr (/admin/discord -> /register?code=...), proprietaire du serveur Discord de
// l'espace ; ou streamer de la chaine reliee, connecte par « Acces modo ».
function isSpaceOwner(req) {
  const space = currentSpace();
  if (!space) return false;
  const identity = readRegisterIdentity(req);
  if (identity && identity.role === "owner") {
    const guilds = [String(identity.guildId || ""), ...(Array.isArray(identity.ownedGuildIds) ? identity.ownedGuildIds.map(String) : [])];
    if (guilds.includes(String(space.guildId || ""))) return true;
  }
  return readModoSession(req, planningSiteChannel())?.st === true;
}

function isAuthenticated(req) {
  return isSuperAdmin(req) || isSpaceOwner(req);
}

function parseCookies(header) {
  return header.split(";").reduce((acc, part) => {
    const [name, ...rest] = part.trim().split("=");
    if (!name) {
      return acc;
    }
    acc[name] = decodeURIComponent(rest.join("=") || "");
    return acc;
  }, {});
}

function setCookie(res, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax"];
  if (options.httpOnly) {
    parts.push("HttpOnly");
  }
  if (options.secure) {
    parts.push("Secure");
  }
  if (options.maxAge) {
    parts.push(`Max-Age=${options.maxAge}`);
  }
  appendSetCookie(res, parts.join("; "));
}

function clearCookie(res, name) {
  const secureFlag = useSecureCookies ? "; Secure" : "";
  appendSetCookie(res, `${name}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly${secureFlag}`);
}

// Ajoute un cookie sans effacer ceux deja poses dans la reponse (connexion + deconnexion).
function appendSetCookie(res, value) {
  const previous = res.getHeader("Set-Cookie");
  res.setHeader("Set-Cookie", [...(Array.isArray(previous) ? previous : previous ? [String(previous)] : []), value]);
}

function signToken(token) {
  const signature = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(token)
    .digest("hex");
  return `${token}.${signature}`;
}

function verifyToken(value) {
  const parts = value.split(".");
  if (parts.length !== 2) {
    return "";
  }

  const [token, signature] = parts;
  const expected = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(token)
    .digest("hex");

  const matches =
    signature.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));

  return matches ? token : "";
}

function createSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

function generatePlaceholderSource() {
  return `/_link-${crypto.randomBytes(4).toString("hex")}`;
}

function isSpotifyUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === "open.spotify.com" || hostname.endsWith(".spotify.com");
  } catch {
    return false;
  }
}

function fetchSpotifyOEmbed(spotifyUrl, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`;

    const req = https.get(oembedUrl, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }

      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          resolve({
            title: String(parsed.title || "").trim(),
            thumbnailUrl: String(parsed.thumbnail_url || "").trim()
          });
        } catch {
          resolve(null);
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
    });
    req.on("error", () => resolve(null));
  });
}

function isSteamUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === "store.steampowered.com" || hostname.endsWith(".steampowered.com");
  } catch {
    return false;
  }
}

function extractSteamAppId(value) {
  const match = value.match(/\/app\/(\d+)/);
  return match ? match[1] : "";
}

function fetchSteamAppDetails(steamUrl, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const appId = extractSteamAppId(steamUrl);
    if (!appId) {
      resolve(null);
      return;
    }

    const apiUrl = `https://store.steampowered.com/api/appdetails?appids=${appId}&l=french`;

    const req = https.get(apiUrl, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }

      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          const entry = parsed[appId];
          if (!entry || !entry.success || !entry.data) {
            resolve(null);
            return;
          }
          resolve({
            title: String(entry.data.name || "").trim(),
            imageUrl: String(entry.data.header_image || "").trim()
          });
        } catch {
          resolve(null);
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
    });
    req.on("error", () => resolve(null));
  });
}

function readMonitorConfig() {
  ensureDataFile();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(MONITORS_FILE(), "utf8"));
  } catch {
    parsed = {};
  }

  let webhooks = Array.isArray(parsed?.webhooks) ? parsed.webhooks : [];

  // Migration depuis l'ancien format a un seul webhook.
  const legacyUrl = String(parsed?.webhookUrl || "").trim();
  if (!webhooks.length && legacyUrl) {
    webhooks = [{ id: crypto.randomBytes(4).toString("hex"), name: "Principal", url: legacyUrl, isPrimary: true }];
  }

  if (webhooks.length && !webhooks.some((w) => w.isPrimary)) {
    webhooks[0].isPrimary = true;
  }

  for (const w of webhooks) {
    if (!w.threadId && monitorThreadCache.has(w.id)) {
      w.threadId = monitorThreadCache.get(w.id);
    }
  }

  return {
    webhooks,
    bots: Array.isArray(parsed?.bots) ? parsed.bots : []
  };
}

function writeMonitorConfig(config) {
  fs.writeFileSync(MONITORS_FILE(), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function getPrimaryWebhook(config) {
  return config.webhooks.find((w) => w.isPrimary) || config.webhooks[0] || null;
}

function getBotWebhook(config, bot) {
  const assigned = bot.webhookId ? config.webhooks.find((w) => w.id === bot.webhookId) : null;
  return assigned || getPrimaryWebhook(config);
}

function fetchDiscordGuildWidget(guildId, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const apiUrl = `https://discord.com/api/guilds/${encodeURIComponent(guildId)}/widget.json?_=${Date.now()}`;

    const req = https.get(apiUrl, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve({ ok: false, error: `HTTP ${res.statusCode} (le widget du serveur est-il active ?)` });
        return;
      }

      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          resolve({ ok: true, members: Array.isArray(parsed.members) ? parsed.members : [] });
        } catch {
          resolve({ ok: false, error: "Reponse invalide du widget Discord." });
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
    });
    req.on("error", (error) => resolve({ ok: false, error: error.message }));
  });
}

async function checkBotStatus(guildId, botId, botUsername) {
  const widget = await fetchDiscordGuildWidget(guildId);
  if (!widget.ok) {
    return { status: "erreur", detail: widget.error };
  }

  const normalizedUsername = (botUsername || "").trim().toLowerCase();
  const member = widget.members.find((m) => {
    const idMatch = botId && String(m.id) === String(botId);
    const usernameMatch = normalizedUsername && String(m.username || "").toLowerCase() === normalizedUsername;
    return idMatch || usernameMatch;
  });

  return member
    ? { status: "en ligne", detail: member.status || "online" }
    : { status: "hors ligne", detail: "" };
}

function sendDiscordEmbed(webhookUrl, embed, extra = {}) {
  return new Promise((resolve) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(webhookUrl);
    } catch {
      resolve({ ok: false, error: "URL de webhook invalide." });
      return;
    }

    const payload = JSON.stringify({ ...extra, embeds: [embed] });
    let settled = false;
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const req = https.request(
      {
        hostname: parsedUrl.hostname,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload)
        },
        timeout: 6000
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          let data = null;
          try {
            data = body ? JSON.parse(body) : null;
          } catch {
            data = null;
          }
          finish(ok ? { ok: true, status: res.statusCode, data } : { ok: false, status: res.statusCode, error: body, code: data?.code });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, error: "Delai depasse en contactant Discord." });
    });
    req.on("error", (error) => finish({ ok: false, error: error.message }));
    req.write(payload);
    req.end();
  });
}

// Webhook d'un salon forum : Discord exige un post. Le 1er envoi ouvre le post « Monitoring » (ou le
// post choisi a l'ajout), son ID est retenu et les envois suivants y vont.
const monitorThreadCache = new Map();

function withThreadId(url, threadId) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    return String(url || "");
  }
  parsed.searchParams.delete("thread_id");
  if (threadId) {
    parsed.searchParams.set("thread_id", threadId);
  }
  parsed.searchParams.set("wait", "true");
  return parsed.toString();
}

function webhookThreadOf(webhook) {
  if (!webhook) {
    return "";
  }
  const fromUrl = /[?&]thread_id=(\d{5,25})/.exec(String(webhook.url || ""));
  return String(webhook.threadId || monitorThreadCache.get(webhook.id) || (fromUrl ? fromUrl[1] : "") || "");
}

function rememberWebhookThread(webhook, threadId) {
  if (!webhook || !threadId || webhook.threadId === threadId) {
    return;
  }
  webhook.threadId = threadId;
  if (!webhook.id) {
    return;
  }
  monitorThreadCache.set(webhook.id, threadId);
  const config = readMonitorConfig();
  const stored = config.webhooks.find((w) => w.id === webhook.id);
  if (stored && stored.threadId !== threadId) {
    stored.threadId = threadId;
    writeMonitorConfig(config);
  }
}

// Nom affiche des messages = nom donne au webhook (Discord refuse « discord » / « clyde » dans le nom).
function webhookUsername(webhook) {
  const name = String(webhook?.name || "").replace(/discord|clyde/gi, "").replace(/\s+/g, " ").trim().slice(0, 80);
  return name && name !== "Sans nom" ? name : "";
}

async function sendMonitorEmbed(webhook, embed) {
  const username = webhookUsername(webhook);
  const send = async (url, extra = {}) => {
    const first = await sendDiscordEmbed(url, embed, username ? { ...extra, username } : extra);
    // Nom refuse par Discord (formulaire invalide) : envoi avec le nom par defaut du webhook.
    return username && !first.ok && first.code === 50035 ? sendDiscordEmbed(url, embed, extra) : first;
  };
  const threadId = webhookThreadOf(webhook);
  let result = await send(withThreadId(webhook.url, threadId));
  // 220001 : salon forum sans post indique ; 10003 : le post retenu a ete supprime.
  if (!result.ok && (result.code === 220001 || (threadId && result.code === 10003))) {
    const threadName = String(webhook.threadName || "").trim() || "Monitoring";
    result = await send(withThreadId(webhook.url, ""), { thread_name: threadName.slice(0, 100) });
    if (result.ok && result.data?.channel_id) {
      rememberWebhookThread(webhook, String(result.data.channel_id));
    }
  }
  return result;
}

// Lien ou ID d'un post de forum (https://discord.com/channels/<serveur>/<post>[/<message>]).
function parseThreadInput(value) {
  const text = String(value || "").trim();
  if (!text) {
    return "";
  }
  if (/^\d{5,25}$/.test(text)) {
    return text;
  }
  const link = /discord(?:app)?\.com\/channels\/(?:\d+|@me)\/(\d{5,25})/.exec(text);
  return link ? link[1] : null;
}

// Bots deja verifies depuis le demarrage du serveur : la 1re verification apres une relance de la
// machine (reboot) envoie toujours un embed « Reboot » avec l'etat du bot, meme sans changement.
const monitorCheckedSinceBoot = new Set();

async function checkAndNotifyBot(bot, config) {
  const result = await checkBotStatus(bot.guildId, bot.botId, bot.botUsername);
  const previousStatus = bot.status || "inconnu";
  const label = bot.name || bot.botUsername || bot.botId;

  if (result.status === "erreur") {
    console.warn(`[monitoring] ${label}: erreur (${result.detail})`);
    bot.lastError = result.detail;
    bot.lastCheckedAt = new Date().toISOString();
    return;
  }

  console.log(`[monitoring] ${label}: ${result.status} (precedent: ${previousStatus})`);
  bot.lastError = "";
  bot.lastCheckedAt = new Date().toISOString();

  const bootKey = String(bot.id || bot.botId || `${bot.guildId}:${bot.botUsername || bot.name || ""}`);
  if (!monitorCheckedSinceBoot.has(bootKey)) {
    monitorCheckedSinceBoot.add(bootKey);
    const webhook = getBotWebhook(config, bot);
    if (webhook) {
      const online = result.status === "en ligne";
      const sendResult = await sendMonitorEmbed(webhook, {
        title: `🔄 Reboot — ${label}`,
        description: [
          "Relance de la machine détectée : la surveillance a redémarré.",
          online ? "Le bot est en ligne." : "Le bot est hors ligne.",
          previousStatus !== "inconnu" && previousStatus !== result.status
            ? `Avant la relance : ${previousStatus}.`
            : ""
        ].filter(Boolean).join("\n"),
        color: online ? 0x5865f2 : 0xf0555f,
        timestamp: new Date().toISOString()
      });
      if (sendResult.ok) {
        console.log(`[monitoring] ${label}: embed reboot envoye vers "${webhook.name}"`);
      } else {
        console.error(`[monitoring] ${label}: echec envoi embed reboot: ${sendResult.status || ""} ${sendResult.error || ""}`);
      }
    }
    bot.status = result.status;
    return;
  }

  if (result.status === previousStatus) {
    return;
  }

  console.log(`[monitoring] ${label}: changement detecte ${previousStatus} -> ${result.status}`);

  const webhook = getBotWebhook(config, bot);
  if (webhook && previousStatus !== "inconnu") {
    const sendResult = await sendMonitorEmbed(webhook, {
      title: label,
      description: result.status === "en ligne" ? "Le bot est maintenant en ligne." : "Le bot est maintenant hors ligne.",
      color: result.status === "en ligne" ? 0x3ddc84 : 0xf0555f,
      timestamp: new Date().toISOString()
    });
    if (sendResult.ok) {
      console.log(`[monitoring] ${label}: embed envoye vers "${webhook.name}"`);
    } else {
      console.error(`[monitoring] ${label}: echec envoi embed: ${sendResult.status || ""} ${sendResult.error || ""}`);
    }
  } else if (previousStatus === "inconnu") {
    console.log(`[monitoring] ${label}: premiere verification, pas de notification`);
  }

  bot.status = result.status;
}

async function runMonitorChecks() {
  const config = readMonitorConfig();
  if (!config.bots.length) {
    return;
  }

  console.log(`[monitoring] verification de ${config.bots.length} bot(s)...`);

  for (const bot of config.bots) {
    await checkAndNotifyBot(bot, config);
  }

  writeMonitorConfig(config);
}

async function parseForm(req) {
  return Object.fromEntries((await parseFormParams(req)).entries());
}

// Comme parseForm, mais garde les champs repetes (lignes du programme).
function parseFormParams(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
      if (body.length > 1e6) {
        reject(new Error("Requete trop volumineuse."));
      }
    });

    req.on("end", () => {
      resolve(new URLSearchParams(body));
    });

    req.on("error", reject);
  });
}

function getFlashMessage(url) {
  return {
    error: url.searchParams.get("error") || "",
    success: url.searchParams.get("success") || ""
  };
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function buildAdminRedirectUrl({ success = "", error = "", tab = "" } = {}) {
  const query = new URLSearchParams();
  if (success) {
    query.set("success", success);
  }
  if (error) {
    query.set("error", error);
  }
  if (tab) {
    query.set("tab", tab);
  }
  const qs = query.toString();
  return `/admin${qs ? `?${qs}` : ""}`;
}

function renderLogin(res, flash) {
  if (currentSpace()) return renderSpaceLogin(res, flash || {});
  const messages = renderMessages(flash);
  const content = `
    <section class="card auth-card">
      <h1>Connexion</h1>
      <p>Identifiez-vous pour gerer vos redirections URL.</p>
      ${messages}
      <form method="post" action="/login" class="form-grid">
        <label>
          <span>Nom d'utilisateur</span>
          <input type="text" name="username" autocomplete="username" required />
        </label>
        <label>
          <span>Mot de passe</span>
          <input type="password" name="password" autocomplete="current-password" required />
        </label>
        <button type="submit">Se connecter</button>
      </form>
      ${
        readPlanning(planningSiteChannel()).program?.modoUrl
          ? `<a href="/modo/login" class="link-button" style="display:flex;justify-content:center;margin-top:14px;">\ud83d\udee1\ufe0f Acces modo (connexion avec rooky-tv)</a>
      <p style="margin:8px 0 0;font-size:13px;color:var(--muted);text-align:center;">Pour l'equipe de la chaine : planning sur plusieurs semaines et taches reservees aux modos.</p>`
          : ""
      }
      <a href="/" class="link-button secondary back-home-link">Retour a l'accueil</a>
    </section>
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Connexion", content));
}

function renderAdmin(res, redirects, flash, editingRedirect = null, activeTab = "") {
  const messages = renderMessages(flash);
  const formTitle = editingRedirect ? "Modifier la redirection" : "Nouvelle redirection";
  const submitLabel = editingRedirect ? "Mettre a jour" : "Enregistrer";
  const existingGroups = Array.from(
    new Set(redirects.map((item) => (item.group || "").trim()).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));
  const currentGroup = editingRedirect ? editingRedirect.group || "" : "";
  const groupOptions = [
    `<option value="">(Aucun groupe)</option>`,
    ...existingGroups.map(
      (group) => `<option value="${escapeHtml(group)}" ${group === currentGroup ? "selected" : ""}>${escapeHtml(group)}</option>`
    )
  ].join("");

  const renderRow = (item, index, tabLabel) => {
    const tabParam = tabLabel ? `&tab=${encodeURIComponent(tabLabel)}` : "";
    return `
    <tr data-source="${escapeHtml(item.source)}" class="draggable-row">
      <td class="drag-handle" draggable="true" title="Glisser pour reordonner">&#8942;&#8942;</td>
      <td>${item.adminLabel ? `<strong>${escapeHtml(item.adminLabel)}</strong>` : `<span style="color: var(--muted)">—</span>`}</td>
      <td><code>${escapeHtml(item.source)}</code></td>
      <td>${renderTargetCell(item.target)}</td>
      <td>${isPubliclyVisible(item) ? "Oui" : "Non"}</td>
      <td>${isPubliclyVisible(item) ? (isReferenced(item) ? "Oui" : "Non") : "—"}</td>
      <td class="actions-cell">
        <form method="post" action="/admin/redirects/move">
          <input type="hidden" name="source" value="${escapeHtml(item.source)}" />
          <input type="hidden" name="direction" value="up" />
          <input type="hidden" name="tab" value="${escapeHtml(tabLabel)}" />
          <button type="submit" class="secondary move-button" ${index === 0 ? "disabled" : ""} title="Monter">&uarr;</button>
        </form>
        <form method="post" action="/admin/redirects/move">
          <input type="hidden" name="source" value="${escapeHtml(item.source)}" />
          <input type="hidden" name="direction" value="down" />
          <input type="hidden" name="tab" value="${escapeHtml(tabLabel)}" />
          <button type="submit" class="secondary move-button" ${index === redirects.length - 1 ? "disabled" : ""} title="Descendre">&darr;</button>
        </form>
        <a href="/admin?edit=${encodeURIComponent(item.source)}${tabParam}" class="link-button secondary">Modifier</a>
        <form method="post" action="/admin/redirects/delete">
          <input type="hidden" name="source" value="${escapeHtml(item.source)}" />
          <input type="hidden" name="tab" value="${escapeHtml(tabLabel)}" />
          <button type="submit" class="danger">Supprimer</button>
        </form>
      </td>
    </tr>
  `;
  };

  const renderGroupTable = (items, tabLabel) => `
    <div class="table-scroll">
      <table data-tab="${escapeHtml(tabLabel)}">
        <thead>
          <tr>
            <th></th>
            <th>Label</th>
            <th>Source</th>
            <th>Cible</th>
            <th>Page d'accueil</th>
            <th>Google / IA</th>
            <th>Ordre / Action</th>
          </tr>
        </thead>
        <tbody>${items.map((item) => renderRow(item, redirects.indexOf(item), tabLabel)).join("")}</tbody>
      </table>
    </div>
  `;

  const renderGroupSeo = (group, tabLabel) => {
    const enabled = getSiteConfig().seoGroups.includes(group);
    return `
    <form method="post" action="/admin/redirects/group-seo" style="display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-bottom:14px;">
      <input type="hidden" name="group" value="${escapeHtml(group)}" />
      <input type="hidden" name="tab" value="${escapeHtml(tabLabel)}" />
      <input type="hidden" name="seo" value="${enabled ? "off" : "on"}" />
      <span>Référencement Google / IA de toute la catégorie : <strong>${enabled ? "activé" : "désactivé"}</strong></span>
      <button type="submit" class="secondary" title="S'applique à tous les liens de la catégorie, même ceux réglés un par un, et aux prochains">${enabled ? "Désactiver" : "Activer"} pour toute la catégorie</button>
    </form>`;
  };

  const groupSections = (() => {
    if (!redirects.length) {
      return `<section class="card"><p>Aucune redirection enregistree.</p></section>`;
    }

    const byGroup = new Map();
    const order = [];
    for (const item of redirects) {
      const key = (item.group || "").trim();
      if (!byGroup.has(key)) {
        byGroup.set(key, []);
        order.push(key);
      }
      byGroup.get(key).push(item);
    }

    if (order.length <= 1) {
      return `<section class="card group-card">${renderGroupSeo(order[0], "")}${renderGroupTable(redirects, "")}</section>`;
    }

    const orderedKeys = applyGroupOrder(order, getSiteConfig().groupOrder);
    const tabs = orderedKeys.map((key) => {
      const label = key ? key : "Sans groupe";
      return {
        label,
        content: renderGroupSeo(key, label) + renderGroupTable(byGroup.get(key), label)
      };
    });

    return `<section class="card group-card">${renderCssTabs(tabs, "admin-tab", activeTab, { side: true })}</section>`;
  })();

  const content = `
    <header class="topbar">
      <div>
        <h1>Redirections URL</h1>
        <p>La source peut etre un chemin simple ou un sous-domaine avec chemin. La cible peut etre une URL externe ou une autre source deja enregistree.</p>
        <p>L'application essaie d'abord le host exact, puis les variantes usuelles avec et sans <code>www</code>. Si les deux existent, la redirection exacte reste prioritaire.</p>
      </div>
    </header>
    ${messages}
    <details class="card add-redirect" ${editingRedirect ? "open" : ""}>
      <summary class="add-redirect-summary">${editingRedirect ? "Modifier la redirection" : "Ajouter une redirection"}</summary>
      <form method="post" action="/admin/redirects" class="form-grid">
        <input type="hidden" name="originalSource" value="${escapeHtml(editingRedirect ? editingRedirect.source : "")}" />
        <input type="hidden" name="tab" value="${escapeHtml(activeTab)}" />
        <label>
          <span>Label (administration uniquement, optionnel)</span>
          <input type="text" name="adminLabel" maxlength="120" placeholder="Ex: Lien bio TikTok" value="${escapeHtml(editingRedirect ? editingRedirect.adminLabel || "" : "")}" />
        </label>
        <label>
          <span>URL souhaitee (facultative si "Utiliser le lien final" est coche)</span>
          <input type="text" name="source" placeholder="www.example.rooky.fr/mon-chemin ou *.exemple.fr ou /mon-chemin" value="${escapeHtml(editingRedirect ? editingRedirect.source : "")}" />
        </label>
        <label>
          <span>Cible</span>
          <input type="text" name="target" placeholder="https://exemple.com/page ou rooky.fr" value="${escapeHtml(editingRedirect ? editingRedirect.target : "")}" required />
        </label>
        <label>
          <span>Code</span>
          <input type="text" value="301" disabled />
        </label>
        <label>
          <span>Titre public (optionnel)</span>
          <input type="text" name="publicLabel" placeholder="Ex: Mon Discord" value="${escapeHtml(editingRedirect ? editingRedirect.publicLabel || "" : "")}" />
        </label>
        <label>
          <span>Image personnalisee (URL, optionnel)</span>
          <input type="text" name="customImageUrl" placeholder="https://exemple.com/mon-image.png" value="${escapeHtml(editingRedirect ? editingRedirect.customImageUrl || "" : "")}" />
        </label>
        <label>
          <span>Ajouter au menu / groupe existant</span>
          <select name="groupSelect">${groupOptions}</select>
        </label>
        <label>
          <span>Ou creer un nouveau menu / groupe</span>
          <input type="text" name="groupNew" placeholder="Ex: Reseaux sociaux" />
        </label>
        <label class="checkbox-label">
          <span class="switch">
            <input type="checkbox" name="public" ${editingRedirect && editingRedirect.public ? "checked" : ""} />
            <span class="switch-track"><span class="switch-thumb"></span></span>
          </span>
          <span><strong>Afficher sur la page d'accueil</strong><br />Les visiteurs voient ce lien.</span>
        </label>
        <label>
          <span><strong>Référencer ce lien (Google et IA)</strong></span>
          <select name="seo">
            <option value="">Comme sa catégorie (désactivé de base)</option>
            <option value="on" ${editingRedirect?.seo === "on" ? "selected" : ""}>Oui</option>
            <option value="off" ${editingRedirect?.seo === "off" ? "selected" : ""}>Non : sur la page d'accueil seulement</option>
          </select>
        </label>
        <label class="checkbox-label">
          <span class="switch">
            <input type="checkbox" name="useFinalLink" ${editingRedirect && editingRedirect.useFinalLink ? "checked" : ""} />
            <span class="switch-track"><span class="switch-thumb"></span></span>
          </span>
          <span>Utiliser le lien final pour ce lien</span>
        </label>
        <p>La cible peut etre une URL externe ou une source deja enregistree. L'application resout alors la destination finale avant de repondre en 301.</p>
        <p>Cochez "Utiliser le lien final pour ce lien" si vous n'avez pas besoin d'une redirection source fonctionnelle : l'URL souhaitee devient facultative, et seule la cible finale sera utilisee sur la page publique.</p>
        <p>Chaque menu/groupe cree devient un onglet sur la page d'accueil publique, et les liens que vous y ajoutez apparaissent a l'interieur. Utilisez les fleches dans les listes ci-dessous pour changer l'ordre d'affichage.</p>
        <p>Note: une source generique <code>*.domaine.fr</code> ne peut jamais apparaitre comme lien public individuel, meme si la case est cochee. La colonne "Page d'accueil" reflete l'etat reel sur la page d'accueil.</p>
        <p>L'image personnalisee remplace l'icone (ou la favicon detectee automatiquement) affichee sur la page publique pour ce lien, y compris la pochette Spotify ou la bannière Steam si applicable.</p>
        <div class="form-actions">
          <button type="submit">${submitLabel}</button>
          ${editingRedirect ? '<a href="/admin" class="link-button secondary">Annuler</a>' : ""}
        </div>
      </form>
    </details>
    <h2 class="section-title">Menus et redirections</h2>
    ${groupSections}
    <script>
      (function () {
        let draggedRow = null;

        document.querySelectorAll(".drag-handle").forEach((handle) => {
          handle.addEventListener("dragstart", () => {
            draggedRow = handle.closest("tr");
            draggedRow.classList.add("dragging");
          });

          handle.addEventListener("dragend", () => {
            if (draggedRow) {
              draggedRow.classList.remove("dragging");
            }
            draggedRow = null;
          });
        });

        document.querySelectorAll("tr.draggable-row").forEach((row) => {
          row.addEventListener("dragover", (event) => {
            event.preventDefault();
            if (!draggedRow || draggedRow === row || row.parentNode !== draggedRow.parentNode) {
              return;
            }
            const rect = row.getBoundingClientRect();
            const before = event.clientY - rect.top < rect.height / 2;
            row.parentNode.insertBefore(draggedRow, before ? row : row.nextSibling);
          });

          row.addEventListener("drop", (event) => {
            event.preventDefault();
            if (!draggedRow) {
              return;
            }
            const table = row.closest("table");
            const sources = Array.from(table.querySelectorAll("tr.draggable-row")).map(
              (r) => r.dataset.source
            );

            const form = document.createElement("form");
            form.method = "post";
            form.action = "/admin/redirects/reorder";
            const input = document.createElement("input");
            input.type = "hidden";
            input.name = "order";
            input.value = sources.join("||");
            form.appendChild(input);
            const tabInput = document.createElement("input");
            tabInput.type = "hidden";
            tabInput.name = "tab";
            tabInput.value = table.dataset.tab || "";
            form.appendChild(tabInput);
            document.body.appendChild(form);
            form.submit();
          });
        });
      })();
    </script>
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Administration", content, { wide: true, side: { who: "admin", active: "redirects" } }));
}

function renderSiteSettings(res, flash, siteConfig, redirects, origin) {
  const messages = renderMessages(flash);
  const groupNames = Array.from(new Set(redirects.map((item) => (item.group || "").trim()).filter(Boolean)));
  const orderedGroups = applyGroupOrder(groupNames, siteConfig.groupOrder);

  const groupOrderSection = orderedGroups.length > 1
    ? `
      <section class="card">
        <h2>Ordre des onglets</h2>
        <p>Cet ordre s'applique aux onglets de groupes sur la page d'accueil publique (et dans l'administration).</p>
        <div class="group-order-list">
          ${orderedGroups
            .map(
              (name, index) => `
                <div class="group-order-row" data-group="${escapeHtml(name)}">
                  <span class="drag-handle" draggable="true" title="Glisser pour reordonner">&#8942;&#8942;</span>
                  <form method="post" action="/admin/site/groups/rename" class="group-rename-form">
                    <input type="hidden" name="oldName" value="${escapeHtml(name)}" />
                    <input type="text" name="newName" value="${escapeHtml(name)}" class="group-rename-input" />
                    <button type="submit" class="secondary">Renommer</button>
                  </form>
                  <div class="group-order-actions">
                    <form method="post" action="/admin/site/groups/move">
                      <input type="hidden" name="name" value="${escapeHtml(name)}" />
                      <input type="hidden" name="direction" value="up" />
                      <button type="submit" class="secondary move-button" ${index === 0 ? "disabled" : ""} title="Monter">&uarr;</button>
                    </form>
                    <form method="post" action="/admin/site/groups/move">
                      <input type="hidden" name="name" value="${escapeHtml(name)}" />
                      <input type="hidden" name="direction" value="down" />
                      <button type="submit" class="secondary move-button" ${index === orderedGroups.length - 1 ? "disabled" : ""} title="Descendre">&darr;</button>
                    </form>
                  </div>
                </div>
              `
            )
            .join("")}
        </div>
        <script>
          (function () {
            let draggedRow = null;
            const list = document.querySelector(".group-order-list");
            if (!list) {
              return;
            }

            list.querySelectorAll(".drag-handle").forEach((handle) => {
              handle.addEventListener("dragstart", () => {
                draggedRow = handle.closest(".group-order-row");
                draggedRow.classList.add("dragging");
              });
              handle.addEventListener("dragend", () => {
                if (draggedRow) {
                  draggedRow.classList.remove("dragging");
                }
                draggedRow = null;
              });
            });

            list.querySelectorAll(".group-order-row").forEach((row) => {
              row.addEventListener("dragover", (event) => {
                event.preventDefault();
                if (!draggedRow || draggedRow === row) {
                  return;
                }
                const rect = row.getBoundingClientRect();
                const before = event.clientY - rect.top < rect.height / 2;
                row.parentNode.insertBefore(draggedRow, before ? row : row.nextSibling);
              });

              row.addEventListener("drop", (event) => {
                event.preventDefault();
                if (!draggedRow) {
                  return;
                }
                const names = Array.from(list.querySelectorAll(".group-order-row")).map(
                  (r) => r.dataset.group
                );
                const form = document.createElement("form");
                form.method = "post";
                form.action = "/admin/site/groups/reorder";
                const input = document.createElement("input");
                input.type = "hidden";
                input.name = "order";
                input.value = names.join("||");
                form.appendChild(input);
                document.body.appendChild(form);
                form.submit();
              });
            });
          })();
        </script>
      </section>
    `
    : "";

  const channels = detectedChannels(redirects);
  const channelsSection = channels.length
    ? `
      <section class="card">
        <h2>Chaines mises en avant</h2>
        <p>Les chaines cochees sont affichees en grand en haut de la page d'accueil et declarees a Google comme tes chaines officielles si leur lien est reference (page Redirections). Decoche celles qui ne sont pas a toi (amis, partenaires) : elles restent dans leur onglet.</p>
        <form method="post" action="/admin/site/channels" class="form-grid">
          ${channels
            .map(
              (link) => `
                <label class="checkbox-label">
                  <input type="checkbox" name="channel" value="${escapeHtml(link.source)}" ${siteConfig.hiddenChannels.includes(link.source) ? "" : "checked"} />
                  <span>${escapeHtml(link.platform.name)} : ${escapeHtml(link.label)} (${escapeHtml(link.channelUrl)})</span>
                </label>`
            )
            .join("")}
          <div class="form-actions"><button type="submit">Enregistrer</button></div>
        </form>
      </section>
    `
    : "";

  const content = `
    <header class="topbar">
      <div>
        <h1>Personnalisation de la page publique</h1>
        <p>Ces reglages controlent le titre, le texte et le logo affiches sur la page d'accueil publique de vos liens.</p>
      </div>
    </header>
    ${messages}
    <section class="card">
      <h2>Description de mon activité</h2>
      <p>Une ou deux phrases simples suffisent, à la troisième personne : qui tu es et ce que tu fais. Tes jeux du moment, tes réseaux et les pages du site sont ajoutés et mis à jour automatiquement. Le tout est affiché sur l'accueil et lu par Google et les IA.</p>
      <form method="post" action="/admin/site/about" class="form-grid">
        <label>
          <span>Ton texte (${ABOUT_MAX_LENGTH} caractères maximum)</span>
          <textarea name="about" rows="4" maxlength="${ABOUT_MAX_LENGTH}" spellcheck="true" lang="fr">
${escapeHtml(siteConfig.about)}</textarea>
        </label>
        <div class="form-actions"><button type="submit">Publier</button></div>
      </form>
      <p>${siteConfig.about ? "Texte complet affiché actuellement :" : "Exemple de phrase à adapter (remplace ce qui est entre crochets) :"}</p>
      <p style="white-space:pre-wrap;border-left:3px solid var(--accent);padding-left:14px;">${escapeHtml(siteConfig.about ? publicAbout(siteConfig, buildPublicLinks(redirects)) : aboutExample(siteConfig.title))}</p>
    </section>
    <section class="card">
      <h2>Lien à donner à Google</h2>
      <p>Dans <a href="https://search.google.com/search-console" target="_blank" rel="noreferrer">Google Search Console</a>, ouvre « Sitemaps », colle cette adresse et clique sur « Envoyer ». À faire une seule fois : elle se met à jour toute seule.</p>
      <input type="text" readonly aria-label="Adresse du sitemap" value="${escapeHtml(origin)}/sitemap.xml" onclick="this.select()" />
      <p><a href="/sitemap.xml" target="_blank">Voir le sitemap</a> · <a href="/llms.txt" target="_blank">Voir ce que lisent les IA</a></p>
    </section>
    <section class="card">
      <h2>Identite de la page</h2>
      <form method="post" action="/admin/site" class="form-grid">
        <label>
          <span>Logo (URL d'une image, optionnel)</span>
          <input type="text" name="logoUrl" placeholder="https://exemple.com/mon-logo.png" value="${escapeHtml(siteConfig.logoUrl)}" />
        </label>
        <label>
          <span>Favicon du site (URL d'une image, optionnel)</span>
          <input type="text" name="faviconUrl" placeholder="https://exemple.com/favicon.png" value="${escapeHtml(siteConfig.faviconUrl)}" />
        </label>
        <label>
          <span>Petit badge au-dessus du titre</span>
          <input type="text" name="badge" placeholder="Liens officiels" value="${escapeHtml(siteConfig.badge)}" />
        </label>
        <label>
          <span>Titre</span>
          <input type="text" name="title" placeholder="Rooky" value="${escapeHtml(siteConfig.title)}" required />
        </label>
        <label>
          <span>Texte de presentation</span>
          <input type="text" name="tagline" placeholder="Retrouvez ici tous mes liens et comptes officiels." value="${escapeHtml(siteConfig.tagline)}" />
        </label>
        <label>
          <span>Email de contact (optionnel, bouton « Me contacter » sur la page publique)</span>
          <input type="email" name="contactEmail" placeholder="contact@exemple.com" value="${escapeHtml(siteConfig.contactEmail)}" />
        </label>
        <div class="form-actions">
          <button type="submit">Enregistrer</button>
          <a href="/" class="link-button secondary" target="_blank" rel="noreferrer">Voir la page publique</a>
        </div>
      </form>
    </section>
    ${channelsSection}
    ${groupOrderSection}
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Personnalisation", content, { side: { who: "admin", active: "site" } }));
}

function renderStats(res, redirects, flash, activeTab = "") {
  const messages = renderMessages(flash);
  const sorted = [...redirects].sort((a, b) => (b.clicks || 0) - (a.clicks || 0));

  const renderRow = (item, tabLabel) => {
    const resolvedTarget = resolveRedirectTarget(item.target, redirects, new Set([item.source])) || item.target;
    const platform = detectPlatform(item.source, resolvedTarget);
    const label = item.adminLabel || item.publicLabel || (item.source.startsWith("*.") ? "" : platform.name);

    return `
      <tr>
        <td>${label ? `<strong>${escapeHtml(label)}</strong>` : "—"}</td>
        <td><code>${escapeHtml(item.source)}</code></td>
        <td>${renderTargetCell(item.target)}</td>
        <td class="clicks-cell">${item.clicks || 0}</td>
        <td class="actions-cell">
          <form method="post" action="/admin/stats/reset">
            <input type="hidden" name="source" value="${escapeHtml(item.source)}" />
            <input type="hidden" name="tab" value="${escapeHtml(tabLabel)}" />
            <button type="submit" class="secondary" ${item.clicks ? "" : "disabled"}>Remettre a zero</button>
          </form>
        </td>
      </tr>
    `;
  };

  const renderTable = (items, tabLabel) => `
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Label</th>
            <th>Source</th>
            <th>Cible</th>
            <th>Clics</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>${
          items.length ? items.map((item) => renderRow(item, tabLabel)).join("") : `<tr><td colspan="5">Aucune redirection enregistree.</td></tr>`
        }</tbody>
      </table>
    </div>
  `;

  let tableSection;
  if (!sorted.length) {
    tableSection = renderTable([], "");
  } else {
    const byGroup = new Map();
    const order = [];
    for (const item of sorted) {
      const key = (item.group || "").trim();
      if (!byGroup.has(key)) {
        byGroup.set(key, []);
        order.push(key);
      }
      byGroup.get(key).push(item);
    }

    if (order.length <= 1) {
      tableSection = renderTable(sorted, "");
    } else {
      const orderedKeys = applyGroupOrder(order, getSiteConfig().groupOrder);
      const tabs = [
        { label: "Tous", content: renderTable(sorted, "Tous") },
        ...orderedKeys.map((key) => {
          const label = key ? key : "Sans groupe";
          return { label, content: renderTable(byGroup.get(key), label) };
        })
      ];
      tableSection = renderCssTabs(tabs, "stats-tab", activeTab || "Tous", { side: true });
    }
  }

  const content = `
    <header class="topbar">
      <div>
        <h1>Statistiques</h1>
        <p>Nombre de fois ou chaque lien a effectivement redirige un visiteur, depuis la derniere remise a zero.</p>
      </div>
    </header>
    ${messages}
    <section class="card">${tableSection}</section>
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Statistiques", content, { wide: true, side: { who: "admin", active: "stats" } }));
}

function renderMonitoring(res, config, flash) {
  const messages = renderMessages(flash);

  const webhookOptions = [`<option value="">(Webhook principal)</option>`]
    .concat(
      config.webhooks.map(
        (w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}${w.isPrimary ? " (principal)" : ""}</option>`
      )
    )
    .join("");

  const webhookRows = config.webhooks.length
    ? config.webhooks
        .map(
          (w) => `
            <tr>
              <td><strong>${escapeHtml(w.name)}</strong>${w.isPrimary ? ' <span class="hero-badge" style="margin:0;">Principal</span>' : ""}</td>
              <td><code>${escapeHtml(w.url)}</code>${webhookThreadOf(w) ? `<br /><span style="font-size:12px;color:var(--muted);">Forum : post ${escapeHtml(webhookThreadOf(w))}</span>` : ""}</td>
              <td class="actions-cell">
                ${
                  w.isPrimary
                    ? ""
                    : `<form method="post" action="/admin/monitoring/webhooks/primary">
                        <input type="hidden" name="id" value="${escapeHtml(w.id)}" />
                        <button type="submit" class="secondary">Definir principal</button>
                      </form>`
                }
                <form method="post" action="/admin/monitoring/webhooks/delete">
                  <input type="hidden" name="id" value="${escapeHtml(w.id)}" />
                  <button type="submit" class="danger">Retirer</button>
                </form>
              </td>
            </tr>
          `
        )
        .join("")
    : `<tr><td colspan="3">Aucun webhook enregistre.</td></tr>`;

  const rows = config.bots.length
    ? config.bots
        .map((bot) => {
          const statusClass =
            bot.status === "en ligne" ? "status-ok" : bot.status === "hors ligne" ? "status-missing" : "";
          const lastChecked = bot.lastCheckedAt
            ? new Date(bot.lastCheckedAt).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Paris" })
            : "Jamais verifie";
          const webhook = getBotWebhook(config, bot);

          return `
            <tr>
              <td><strong>${escapeHtml(bot.name || bot.botUsername || bot.botId)}</strong></td>
              <td><code>${escapeHtml(bot.guildId)}</code></td>
              <td><code>${escapeHtml(bot.botId || bot.botUsername || "")}</code></td>
              <td class="${statusClass}">${escapeHtml(bot.status || "inconnu")}</td>
              <td>${escapeHtml(lastChecked)}${bot.lastError ? `<br /><span class="status-missing">${escapeHtml(bot.lastError)}</span>` : ""}</td>
              <td>
                <form method="post" action="/admin/monitoring/bots/webhook">
                  <input type="hidden" name="id" value="${escapeHtml(bot.id)}" />
                  <select name="webhookId" onchange="this.form.submit()">${[`<option value="">(Webhook principal)</option>`]
                    .concat(
                      config.webhooks.map(
                        (w) =>
                          `<option value="${escapeHtml(w.id)}" ${bot.webhookId === w.id ? "selected" : ""}>${escapeHtml(w.name)}</option>`
                      )
                    )
                    .join("")}</select>
                </form>
                <span style="font-size:12px;color:var(--muted);">${webhook ? escapeHtml(webhook.name) : "aucun"}</span>
              </td>
              <td class="actions-cell">
                <form method="post" action="/admin/monitoring/bots/check">
                  <input type="hidden" name="id" value="${escapeHtml(bot.id)}" />
                  <button type="submit" class="secondary">Verifier</button>
                </form>
                <form method="post" action="/admin/monitoring/bots/maintenance">
                  <input type="hidden" name="id" value="${escapeHtml(bot.id)}" />
                  <button type="submit" class="warning">Maintenance</button>
                </form>
                <form method="post" action="/admin/monitoring/bots/delete">
                  <input type="hidden" name="id" value="${escapeHtml(bot.id)}" />
                  <button type="submit" class="danger">Retirer</button>
                </form>
              </td>
            </tr>
          `;
        })
        .join("")
    : `<tr><td colspan="7">Aucun bot surveille pour le moment.</td></tr>`;

  const content = `
    <header class="topbar">
      <div>
        <h1>Monitoring</h1>
        <p>Surveille si vos bots Discord sont en ligne, via le widget public de leur serveur (aucun token requis). Verification automatique toutes les minutes.</p>
      </div>
    </header>
    ${messages}
    <section class="card">
      <h2>Serveur en maintenance</h2>
      <p>Envoie une annonce de maintenance generale au webhook principal, puis l'annonce de fin quand c'est reparti.</p>
      <div style="display:flex;flex-wrap:wrap;gap:10px;">
        <form method="post" action="/admin/monitoring/maintenance">
          <button type="submit" class="warning warning-large">Le serveur est en maintenance</button>
        </form>
        <form method="post" action="/admin/monitoring/maintenance">
          <input type="hidden" name="state" value="done" />
          <button type="submit" class="warning-large" style="background:#22a559;border-color:#22a559;color:#fff;">La maintenance est terminee</button>
        </form>
      </div>
    </section>
    <section class="card">
      <h2>Webhooks</h2>
      <p>Chaque bot peut notifier un webhook different (utile si une autre personne veut etre notifiee sur son propre serveur pour son bot). Le webhook principal reste utilise par defaut.</p>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Nom</th>
              <th>URL</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>${webhookRows}</tbody>
        </table>
      </div>
      <details class="add-redirect" style="margin-top:16px;">
        <summary class="add-redirect-summary">Ajouter un webhook</summary>
        <form method="post" action="/admin/monitoring/webhooks" class="form-grid">
          <label>
            <span>Nom du webhook</span>
            <input type="text" name="name" placeholder="Ex: Serveur de Julien" />
          </label>
          <label>
            <span>URL du webhook Discord</span>
            <input type="text" name="url" placeholder="https://discord.com/api/webhooks/..." required />
          </label>
          <label>
            <span>Salon forum : post existant (facultatif)</span>
            <input type="text" name="thread" placeholder="Lien du post (clic droit sur le post > Copier le lien) ou son ID" />
          </label>
          <label>
            <span>Salon forum : titre du post a creer (facultatif)</span>
            <input type="text" name="threadName" maxlength="100" placeholder="Monitoring" />
          </label>
          <p>Un message de test est envoye immediatement pour verifier que ca fonctionne. Salon forum : sans post indique, le test ouvre un post (« Monitoring » par defaut) et toutes les alertes iront dedans.</p>
          <div class="form-actions">
            <button type="submit">Ajouter</button>
          </div>
        </form>
      </details>
    </section>
    <details class="card add-redirect">
      <summary class="add-redirect-summary">Ajouter un bot a surveiller</summary>
      <form method="post" action="/admin/monitoring/bots" class="form-grid">
        <label>
          <span>Nom (optionnel)</span>
          <input type="text" name="name" placeholder="Ex: MonBot" />
        </label>
        <label>
          <span>ID du serveur Discord (widget doit etre active)</span>
          <input type="text" name="guildId" placeholder="123456789012345678" required />
        </label>
        <label>
          <span>ID du bot (optionnel si vous renseignez le nom d'utilisateur)</span>
          <input type="text" name="botId" placeholder="123456789012345678" />
        </label>
        <label>
          <span>Nom d'utilisateur du bot (optionnel si vous renseignez l'ID)</span>
          <input type="text" name="botUsername" placeholder="Ex: MonBot" />
        </label>
        <label>
          <span>Webhook a notifier pour ce bot</span>
          <select name="webhookId">${webhookOptions}</select>
        </label>
        <p>Le widget du serveur doit etre active dans Discord (Parametres du serveur -&gt; Widget) pour que la verification fonctionne.</p>
        <p>Sur les gros serveurs, Discord anonymise parfois les ID dans le widget public : renseignez aussi le nom d'utilisateur du bot pour fiabiliser la detection.</p>
        <div class="form-actions">
          <button type="submit">Ajouter</button>
        </div>
      </form>
    </details>
    <section class="card">
      <h2>Bots surveilles</h2>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Nom</th>
              <th>Serveur</th>
              <th>Bot</th>
              <th>Statut</th>
              <th>Derniere verification</th>
              <th>Webhook</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Monitoring", content, { wide: true, side: { who: "admin", active: "monitoring" } }));
}

/* ------------------------------ Planning ---------------------------------- */
// Page publique /planning : le programme du stream de la chaine, tel que rooky-tv le montre dans son
// message Discord « Programme du stream ». Rien ne se saisit ici : rooky-tv envoie le programme sur
// POST /api/planning/sync avec le code de liaison du site (page /admin/planning), a chaque changement.

const PLANNING_PARIS = "Europe/Paris";
const PLANNING_MAX_BODY = 1024 * 1024;

function normalizePlanningChannel(value) {
  const channel = String(value || "")
    .trim()
    .replace(/^https?:\/\/(www\.)?twitch\.tv\//i, "")
    .replace(/^#/, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  return /^[a-z0-9_]{1,25}$/.test(channel) ? channel : "";
}

// Chaine Twitch de ce site (gardee dans site-config.json).
function planningSiteChannel() {
  return normalizePlanningChannel(readSiteConfig().planningChannel || "");
}

const planningFile = (channel) => path.join(PLANNING_DIR(), `${channel}.json`);

function readPlanning(channel) {
  channel = normalizePlanningChannel(channel);
  let parsed = {};
  try {
    parsed = channel ? JSON.parse(fs.readFileSync(planningFile(channel), "utf8")) || {} : {};
  } catch {
    parsed = {};
  }
  return {
    channel,
    syncKey: parsed.syncKey || "",
    program: parsed.program && typeof parsed.program === "object" ? parsed.program : null,
    receivedAt: parsed.receivedAt || 0,
    siteUrl: parsed.siteUrl || "",
    // Image du programme sur Discord (webhook) : l'adresse est un secret, jamais renvoyee au navigateur.
    imageWebhookUrl: parsed.imageWebhookUrl || "",
    imageWebhookName: parsed.imageWebhookName || "",
    imagePostedName: parsed.imagePostedName || "",
    imageMessageId: parsed.imageMessageId || "",
    // Messages des streams (un par stream de la semaine), postes avant celui de la photo.
    imageDayIds: Array.isArray(parsed.imageDayIds) ? parsed.imageDayIds.map(String).slice(0, 14) : [],
    imageThreadId: parsed.imageThreadId || "",
    imageKey: parsed.imageKey || "",
    imagePublishedAt: parsed.imagePublishedAt || 0,
    // Republication quotidienne de 08:00 : jour deja traite, dernier nouveau message.
    imageRepostDay: parsed.imageRepostDay || "",
    imageNewAt: parsed.imageNewAt || 0,
    imageError: parsed.imageError || "",
    // Jeux par jour de stream ({ "AAAA-MM-JJ": ["RedM"] }), gardes apres la semaine : {jeux} de la description.
    gameDays: parsed.gameDays && typeof parsed.gameDays === "object" ? parsed.gameDays : {}
  };
}

const RECENT_GAMES_DAYS = 60;
const RECENT_GAMES_MAX = 3;
// Categories Twitch qui ne sont pas des jeux.
const NOT_GAMES = /^(just chatting|discussions?|irl|special events|music|musique|always on|i'm only sleeping|talk shows? (&|and) podcasts|software and game development|co-working( (&|and) studying)?|travel (&|and) outdoors|food (&|and) drink|art|asmr|sports)$/i;

// Ajoute les jeux du programme recu. Les jours a venir sont remplaces (un stream peut etre annule ou
// changer de jeu) ; les jours passes restent quand le programme ne les detaille plus.
function rememberGames(gameDays, program) {
  const today = planningToday();
  const kept = Object.fromEntries(Object.entries(gameDays).filter(([date]) => date < today));
  const received = {};
  for (const day of program.days) {
    if (day.cancelled || day.postponed) {
      if (!received[day.date]) delete kept[day.date];
      continue;
    }
    const games = publicItems(day).map((item) => item.category.trim()).filter((name) => name && !NOT_GAMES.test(name));
    if (games.length) received[day.date] = [...new Set([...(received[day.date] || []), ...games])];
  }
  const dates = Object.entries({ ...kept, ...received }).sort(([a], [b]) => (a < b ? 1 : -1));
  const limit = planningAddDays(today, -RECENT_GAMES_DAYS);
  // Longue pause : les derniers streams connus restent, meme anciens.
  return Object.fromEntries(dates.filter(([date], index) => date >= limit || index < 3));
}

// Derniers jeux streames ou prevus, du plus recent au plus ancien.
function recentGames() {
  const days = Object.entries(readPlanning(planningSiteChannel()).gameDays).sort(([a], [b]) => (a < b ? 1 : -1));
  return [...new Set(days.flatMap(([, games]) => (Array.isArray(games) ? games : [])))].slice(0, RECENT_GAMES_MAX);
}

const SOCIAL_PLATFORMS = ["Instagram", "X (Twitter)", "Facebook", "Snapchat", "Telegram", "WhatsApp", "Discord"];

// Description publique : le texte de l'encart, puis ce que le site sait deja (jeux du planning, reseaux
// references, pages). {jeux} ou {jeux|secours} dans le texte place les jeux a cet endroit.
function publicAbout(config, publicLinks) {
  if (!config.about) return "";
  const list = (items) => new Intl.ListFormat("fr", { type: "conjunction" }).format(items);
  const games = list(recentGames());
  const marker = /\{\s*jeux\s*(?:\|([^{}]*))?\}/gi;
  const text = config.about.replace(marker, (_, fallback) => games || (fallback || "").trim() || "ses jeux du moment");

  const socials = [
    ...featuredChannels(publicLinks, config),
    ...publicLinks.filter((link) => SOCIAL_PLATFORMS.includes(link.platform.name))
  ]
    .filter((link) => !link.seoHidden)
    .map((link) => `${link.platform.name}${link.handle ? ` (${link.handle})` : ""}`);
  const pages = indexablePages().map((page) => ({ "/planning": "planning des streams", "/setup": "configuration PC" })[page.path]).filter(Boolean);

  return [
    text,
    games && text === config.about ? `Jeux du moment : ${games}.` : "",
    socials.length ? `Réseaux officiels : ${list([...new Set(socials)])}.` : "",
    `À retrouver sur ce site : ${list([...pages, "liens officiels"])}.`
  ].filter(Boolean).join("\n\n");
}

function writePlanning(doc) {
  const channel = normalizePlanningChannel(doc.channel);
  if (!channel || channel !== planningSiteChannel()) {
    throw new Error("Planning sans chaine valide : rien n'est enregistre.");
  }
  fs.mkdirSync(PLANNING_DIR(), { recursive: true });
  fs.writeFileSync(planningFile(channel), `${JSON.stringify({ ...doc, channel }, null, 2)}\n`, "utf8");
}

function requestOrigin(req) {
  const host = String(req.headers.host || "localhost");
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const proto = forwarded || (/^(localhost|127\.|\[::1\])/.test(host) ? "http" : "https");
  return `${proto}://${host}`;
}

// Garde seulement ce que la page affiche, avec des tailles bornees.
function cleanPlanningProgram(body) {
  const str = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
  const httpsUrl = (value) => (/^https:\/\/\S+$/i.test(String(value || "")) ? String(value).slice(0, 1000) : "");
  const date = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) ? value : "");
  const time = (value) => (/^\d{2}:\d{2}$/.test(String(value || "")) ? value : "");
  const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);
  const cleanItem = (item) => ({
    time: time(item?.time),
    subject: str(item?.subject, 200),
    // Titre complet tel qu'envoye sur Twitch (messages du salon) ; vide pour l'organisation.
    title: str(item?.title, 300),
    category: str(item?.category, 100),
    thumbnail: httpsUrl(item?.thumbnail),
    status: ["current", "done", "planning"].includes(item?.status) ? item.status : "upcoming",
    // Titre masque sur Discord (rooky-tv) : pas sur la page /planning ; webhook : reste, sauf un titre d'organisation.
    imageOnly: item?.imageOnly === true
  });
  const modoUrl = /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])\S+$/i.test(String(body.modoUrl || "")) ? String(body.modoUrl).slice(0, 500) : "";
  const modo = body.modo && typeof body.modo === "object"
    ? {
        from: date(body.modo.from),
        to: date(body.modo.to),
        streams: list(body.modo.streams, 80)
          .map((day) => ({
            date: date(day?.date),
            time: time(day?.time),
            cancelled: day?.cancelled === true,
            postponed: day?.postponed === true,
            quiet: day?.quiet === true,
            // Cle du stream ("AAAA-MM-JJ" ou "AAAA-MM-JJ#2") et duree (min) : creneaux proposes dans les tickets.
            key: /^\d{4}-\d{2}-\d{2}(#[2-9])?$/.test(String(day?.key || "")) ? day.key : "",
            duration: Number.isFinite(Number(day?.duration)) && Number(day.duration) > 0 ? Math.min(1440, Math.round(Number(day.duration))) : null,
            description: str(day?.description, 1500),
            items: list(day?.items, 30).map(cleanItem).filter((item) => item.subject),
            // Titres invites proposables pour ce stream (zone par defaut du programme de rooky-tv).
            guestTitles: list(day?.guestTitles, 25)
              .map((t) => ({ id: str(t?.id, 40), label: str(t?.label, 120), from: time(t?.from), to: time(t?.to) }))
              .filter((t) => /^[\w-]{1,40}$/.test(t.id) && t.label)
          }))
          .filter((day) => day.date),
        tasks: list(body.modo.tasks, 200)
          .map((task) => ({
            kind: ["post", "montage", "autre"].includes(task?.kind) ? task.kind : "autre",
            title: str(task?.title, 200),
            date: date(task?.date),
            time: time(task?.time),
            late: task?.late === true,
            recurring: task?.recurring === true
          }))
          .filter((task) => task.date && task.title)
      }
    : null;
  return {
    modoUrl,
    modo,
    live: body.live === true ? true : body.live === false ? false : null,
    scheduleText: str(body.scheduleText, 1000),
    imageUrl: httpsUrl(body.imageUrl),
    vacation: body.vacation && date(body.vacation.until) ? { until: body.vacation.until, message: str(body.vacation.message, 500) } : null,
    // history : rooky-tv a pu lire les streams passes (agenda de la chaine) ; sinon jours passes muets.
    history: body.history === true,
    days: list(body.days, 28)
      .map((day) => ({
        date: date(day?.date),
        time: time(day?.time),
        past: day?.past === true,
        cancelled: day?.cancelled === true,
        postponed: day?.postponed === true,
        description: str(day?.description, 1500),
        items: list(day?.items, 30)
          .map(cleanItem)
          .filter((item) => item.subject)
      }))
      .filter((day) => day.date)
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

// Reception du programme envoye par rooky-tv :
// { channel, event: "hello" | "program", live, scheduleText, imageUrl, vacation, days: [{ date, time,
//   cancelled, postponed, description, items: [{ time, subject, category, thumbnail, status }] }] }.
async function handlePlanningSync(req, res) {
  let raw = "";
  try {
    raw = await new Promise((resolve, reject) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
        if (body.length > PLANNING_MAX_BODY) {
          reject(new Error("too_large"));
          req.destroy();
        }
      });
      req.on("end", () => resolve(body));
      req.on("error", reject);
    });
  } catch {
    return sendJson(res, 413, { error: "Programme trop volumineux." });
  }

  const channel = planningSiteChannel();
  if (!channel) {
    return sendJson(res, 409, { error: "Ce site redirection n'a pas encore de chaine : renseigne-la dans sa page Planning." });
  }
  const doc = readPlanning(channel);
  const given = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(doc.syncKey || "");
  if (!doc.syncKey || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return sendJson(res, 401, { error: "Code de liaison refuse : recopie le code affiche dans la page Planning du site redirection." });
  }

  let body;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    return sendJson(res, 400, { error: "Programme illisible." });
  }
  if (normalizePlanningChannel(body.channel) !== channel) {
    return sendJson(res, 409, { error: `Ce site redirection est celui de #${channel}.` });
  }
  if (body.event === "hello") {
    // Tout juste relie : les anciens groupes locaux partent des que l'adresse de rooky-tv est connue.
    const space = currentSpace();
    setTimeout(() => (space ? spaceContext.run(space, sendModoGroups) : sendModoGroups()), 30 * 1000).unref();
    return sendJson(res, 200, { ok: true, channel });
  }
  if (body.event !== "program") {
    return sendJson(res, 400, { error: "Evenement inconnu." });
  }
  const program = cleanPlanningProgram(body);
  writePlanning({ ...doc, program, gameDays: rememberGames(doc.gameDays, program), receivedAt: Date.now() });
  // L'image Discord suit le planning (modifiee sur place, seulement si elle change). Programme
  // (re)publie sur Discord par rooky-tv (« Effacer et reposter », nouveau jour) : la photo est
  // reposte elle aussi, en nouveau message (l'ancien est efface).
  queuePlanningImage(body.reason === "publish" ? "new" : "auto").catch(() => {});
  return sendJson(res, 200, { ok: true });
}

// Mise en forme Discord minimale : **gras**, *italique*, caracteres echappes, retours a la ligne.
function planningMarkdown(text) {
  const kept = [];
  let html = String(text || "").replace(/\\([*_~`|\\])/g, (_, char) => {
    kept.push(char);
    return `\u0000${kept.length - 1}\u0000`;
  });
  html = escapeHtml(html)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => escapeHtml(kept[Number(i)]));
  return html.replace(/\n/g, "<br />");
}

const PLANNING_DAYS = ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi"];
const PLANNING_MONTHS_SHORT = ["janv.", "fevr.", "mars", "avr.", "mai", "juin", "juil.", "aout", "sept.", "oct.", "nov.", "dec."];
const planningHour = (time) => String(time || "").replace(":", "h");

function planningToday() {
  return new Date().toLocaleDateString("fr-CA", { timeZone: PLANNING_PARIS });
}

function planningAddDays(date, offset) {
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + offset, 12));
  return next.toISOString().slice(0, 10);
}

function planningDayParts(date) {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  return { name: PLANNING_DAYS[weekday], short: `${d} ${PLANNING_MONTHS_SHORT[m - 1]}`, weekday };
}

// Titre Twitch entier sur la page publique, sans les commandes du chat (\u00ab !discord !insta \u00bb) en fin.
function planningFullTitle(item) {
  const full = String(item.title || "").replace(/(?:\s+![\w-]+)+\s*$/u, "").trim();
  return full || item.subject;
}

function renderPlanningItem(item) {
  item = { ...item, subject: planningFullTitle(item) };
  const icon = item.status === "current" ? "\u25b6\ufe0f" : item.status === "done" ? "\u2705" : item.status === "planning" ? "\ud83d\udccc" : "";
  return `
    <li class="pw-item pw-${item.status}">
      ${
        item.thumbnail
          ? `<img src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
          : `<span class="pw-noimg" aria-hidden="true"></span>`
      }
      <div>
        <div class="pw-subject">${icon ? `${icon} ` : ""}${escapeHtml(item.subject)}</div>
        <div class="pw-meta">${escapeHtml([item.time ? planningHour(item.time) : "", item.category].filter(Boolean).join(" \u00b7 "))}${
          item.status === "current" ? ` <strong class="pw-now">En cours</strong>` : ""
        }</div>
      </div>
    </li>`;
}

// Grille de la semaine, du lundi au dimanche, toujours complete pour ne jamais etre vide : jours passes =
// streams termines (agenda de la chaine, via rooky-tv), aujourd'hui et apres = planning. Partagee par
// la page publique et l'image Discord.
// Numero de semaine ISO (celui des calendriers francais) du jour donne : celui de son jeudi.
function planningWeekNumber(date) {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  const thursday = new Date(Date.UTC(y, m - 1, d + 3 - ((weekday + 6) % 7)));
  return Math.floor((thursday - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86400000 / 7) + 1;
}

// Titre court lisible : "**" (separateur de rooky-tv) -> " | ", "*" (repere invisible) -> espace.
function planningCleanTitle(text) {
  return String(text || "").replace(/\s*\*\*+\s*/g, " | ").replace(/\*/g, " ").replace(/\s+/g, " ").trim();
}

// Le meme titre sans numero de jour (« SERVICE N°7 » -> « SERVICE », « JOUR 12 | GTA » -> « GTA ») :
// le numero n'est vraiment a jour que pour le prochain stream.
function planningWithoutDay(text) {
  const out = planningCleanTitle(text)
    .replace(/\s*\b(?:jours?|days?)\s*(?:n[°ºo]\s*|#\s*|:\s*)?\d{1,4}\b/giu, " ")
    .replace(/\s*(?<![\p{L}\d])(?:n[°º]|#)\s*\d{1,4}\b/giu, " ")
    .replace(/\s+([|,\-–—])(?=\s*(?:[|,\-–—]|$))/g, "")
    .replace(/^\s*[|,\-–—]\s*/, "")
    .replace(/\s*[|,\-–—]\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return out || planningCleanTitle(text);
}

// Numero du jour dans un titre : « SERVICE N°7 », « JOUR 7 », « Day 7 », « #7 ».
const PLANNING_DAY_RE = /(\b(?:jours?|days?)\s*(?:n[°ºo]\s*|#\s*|:\s*)?|(?<![\p{L}\d])(?:n[°º]|#)\s*)(\d{1,4})\b/iu;
const planningDayOf = (text) => {
  const m = PLANNING_DAY_RE.exec(planningCleanTitle(text));
  return m ? Number(m[2]) : null;
};
const planningSetDay = (text, n) => planningCleanTitle(text).replace(PLANNING_DAY_RE, (all, word) => `${word}${n}`);

// Streams a venir, numerotes a la suite. rooky-tv envoie chaque titre avec son numero actuel (celui
// du prochain stream) ; redirection ajoute seulement le rang du stream : +0 pour le prochain, +1 par
// journee de stream ensuite (7, 8, 9...). Aucun titre n'est reconnu ou compare. Un stream annule ne
// compte pas (les suivants se decalent) et s'affiche sans numero. "**" nettoye partout.
function planningTidyStreams(streams, today) {
  const upcoming = streams
    .filter((s) => !s.past && s.date >= today && (s.items || []).length)
    .sort((a, b) => `${a.date} ${a.time || ""}`.localeCompare(`${b.date} ${b.time || ""}`));
  // Rang de chaque journee de stream (annulees exclues) : 0 pour la premiere, 1, 2...
  const rank = new Map();
  for (const s of upcoming) if (!s.cancelled && !rank.has(s.date)) rank.set(s.date, rank.size);
  const shift = (text, offset) => {
    const n = planningDayOf(text);
    return n === null ? planningCleanTitle(text) : planningSetDay(text, n + offset);
  };
  return streams.map((stream) => {
    const isUpcoming = !stream.past && stream.date >= today;
    return {
      ...stream,
      items: (stream.items || []).map((item) => {
        if (!isUpcoming) {
          return { ...item, subject: planningCleanTitle(item.subject), ...(item.title ? { title: planningCleanTitle(item.title) } : {}) };
        }
        if (stream.cancelled || !rank.has(stream.date)) {
          return { ...item, subject: planningWithoutDay(item.subject), ...(item.title ? { title: planningWithoutDay(item.title) } : {}) };
        }
        const offset = rank.get(stream.date);
        return { ...item, subject: shift(item.subject, offset), ...(item.title ? { title: shift(item.title, offset) } : {}) };
      })
    };
  });
}

function planningWeek(program) {
  const today = planningToday();
  // Lundi -> dimanche ; le week-end, la semaine qui arrive : samedi -> vendredi.
  const weekday = planningDayParts(today).weekday;
  const monday = weekday === 6 ? today : weekday === 0 ? planningAddDays(today, -1) : planningAddDays(today, -((weekday + 6) % 7));
  const lastDay = planningAddDays(monday, 6);
  const vacation = program?.vacation || null;
  const streamsByDay = new Map();
  for (const stream of planningTidyStreams(program?.days || [], today)) {
    if (stream.date < monday || stream.date > lastDay) {
      continue;
    }
    // Jour passe : seulement les streams termines ; aujourd'hui et apres : seulement le planning.
    if ((stream.date < today) !== stream.past) {
      continue;
    }
    if (!streamsByDay.has(stream.date)) {
      streamsByDay.set(stream.date, []);
    }
    streamsByDay.get(stream.date).push(stream);
  }
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = planningAddDays(monday, i);
    const { name, short } = planningDayParts(date);
    return {
      date,
      name,
      short,
      isToday: date === today,
      isPast: date < today,
      streams: streamsByDay.get(date) || [],
      emptyText:
        date < today
          ? program?.history ? "Pas de stream" : "—"
          : !program ? "Programme bientot disponible" : vacation ? "En vacances" : "Pas de stream"
    };
  });
  return { today, monday, lastDay, vacation, days };
}

// Page publique /planning : sans les titres d'organisation ni ceux masques sur Discord. Les titres
// d'organisation ne vont que dans le webhook (image et texte du programme de la semaine).
const publicItems = (stream) => (stream.items || []).filter((item) => item.status !== "planning" && !item.imageOnly);

function renderPublicPlanning(res, doc, origin) {
  const siteConfig = getSiteConfig();
  const program = doc.program;
  const today = planningToday();
  const channel = doc.channel;
  const updated = doc.receivedAt
    ? new Date(doc.receivedAt).toLocaleString("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: PLANNING_PARIS })
    : "";

  const week = planningWeek(program);
  const vacation = week.vacation;

  const columns = week.days
    .map(({ date, name, short, streams, isToday, isPast, emptyText }) => {
      const body = !streams.length
        ? `<p class="pw-off">${emptyText}</p>`
        : streams
            .map((stream) => {
              const badges = [
                isToday && program?.live === true && !stream.cancelled ? `<span class="pw-badge pw-live">\ud83d\udd34 En direct</span>` : "",
                stream.cancelled ? `<span class="pw-badge pw-cancel">Annule</span>` : "",
                stream.past && !stream.cancelled ? `<span class="pw-badge">✔ Termine</span>` : "",
                stream.postponed ? `<span class="pw-badge">Reporte</span>` : ""
              ].join("");
              return `
            <div class="pw-stream${stream.cancelled ? " is-cancelled" : ""}">
              <div class="pw-time">${stream.time ? escapeHtml(planningHour(stream.time)) : "Heure a venir"}</div>
              ${badges ? `<div class="pw-badges">${badges}</div>` : ""}
              ${stream.description ? `<p class="pw-desc">${planningMarkdown(stream.description)}</p>` : ""}
              ${
                stream.cancelled
                  ? ""
                  : publicItems(stream).length
                    ? `<ul class="pw-items">${publicItems(stream).map(renderPlanningItem).join("")}</ul>`
                    : stream.past
                      ? ""
                      : `<p class="pw-empty">Programme bientot annonce</p>`
              }
            </div>`;
            })
            .join("");
      return `
      <section class="pw-day${isToday ? " is-today" : ""}${isPast ? " is-past" : ""}${streams.length ? " has-stream" : ""}" data-date="${escapeHtml(date)}"${
        streams.length ? ` tabindex="0" role="button" aria-label="Voir ${isToday ? "aujourd'hui" : escapeHtml(name)} en grand"` : ""
      }>
        <header class="pw-day-head">
          <span class="pw-day-name">${isToday ? "Aujourd'hui" : name}</span>
          <span class="pw-day-date">${escapeHtml(short)}</span>
        </header>
        ${body}
      </section>`;
    })
    .join("");

  const status =
    program?.live === true
      ? `<span class="pw-badge pw-live">\ud83d\udd34 En direct</span>`
      : program?.live === false
        ? `<span class="pw-badge">\u26ab Hors ligne</span>`
        : "";

  const content = `
    <style>
      .pw { display: grid; gap: 18px; }
      .pw-hero {
        display: flex; gap: 18px; align-items: center; justify-content: space-between;
        background: rgba(22, 25, 34, 0.92); border: 1px solid var(--line); border-radius: 20px; padding: 22px 24px;
      }
      .pw-hero h1 { margin: 0 0 6px; font-size: 1.7rem; }
      .pw-hero p { margin: 0; color: var(--muted); line-height: 1.55; }
      .pw-hero-side { display: flex; align-items: center; gap: 14px; flex: 0 0 auto; }
      .pw-hero img { width: 84px; height: 84px; border-radius: 16px; object-fit: cover; }
      .pw-hero-status { display: flex; gap: 8px; align-items: center; margin: 10px 0 0; flex-wrap: wrap; }
      .pw-vacation { background: rgba(254, 231, 92, 0.1); border: 1px solid rgba(254, 231, 92, 0.35); border-radius: 16px; padding: 16px 20px; }
      .pw-vacation strong { color: #fee75c; }
      .pw-week { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 10px; align-items: stretch; }
      .pw-day {
        background: rgba(22, 25, 34, 0.55); border: 1px dashed var(--line); border-radius: 16px; padding: 12px;
        display: grid; gap: 10px; align-content: start; min-height: 170px;
      }
      .pw-day.has-stream { background: rgba(22, 25, 34, 0.95); border: 1px solid rgba(69, 224, 210, 0.4); }
      .pw-day:not(.has-stream) .pw-day-name { color: var(--muted); }
      .pw-day.is-past { opacity: 0.6; }
      .pw-day.is-past.has-stream { border-color: var(--line); }
      .pw-day.is-past .pw-time { color: var(--muted); }
      .pw-day.is-today { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
      .pw-day-head { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
      .pw-day-name { font-weight: 700; }
      .pw-day.is-today .pw-day-name { color: var(--accent); }
      .pw-day-date { font-size: 12px; color: var(--muted); }
      .pw-off { margin: 0; color: var(--muted); font-size: 13px; opacity: 0.7; }
      .pw-stream { display: grid; gap: 8px; }
      .pw-stream.is-cancelled .pw-time { text-decoration: line-through; opacity: 0.6; }
      .pw-time { font-size: 1.35rem; font-weight: 800; color: #45e0d2; letter-spacing: 0.01em; }
      .pw-badges { display: flex; gap: 6px; flex-wrap: wrap; }
      .pw-badge { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 600; padding: 3px 8px; border-radius: 999px; background: rgba(255, 255, 255, 0.08); color: var(--ink); }
      .pw-live { background: rgba(255, 107, 135, 0.18); color: #ff6b87; }
      .pw-cancel { background: rgba(240, 85, 95, 0.18); color: var(--danger); }
      .pw-desc { margin: 0; font-size: 13px; line-height: 1.5; color: var(--ink); }
      .pw-empty { margin: 0; font-size: 13px; color: var(--muted); font-style: italic; }
      .pw-items { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
      .pw-item { display: flex; gap: 8px; align-items: center; }
      .pw-item img, .pw-noimg { width: 34px; height: 45px; border-radius: 5px; object-fit: cover; flex: 0 0 auto; background: rgba(255, 255, 255, 0.06); }
      .pw-subject {
        font-size: 13px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere;
      }
      .pw-meta { font-size: 12px; color: var(--muted); }
      .pw-now { color: #ff6b87; font-weight: 700; }
      .pw-done { opacity: 0.55; }
      .pw-current .pw-subject { color: #ff6b87; }
      .pw-foot { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; color: var(--muted); font-size: 13px; }
      .pw-foot a { color: var(--muted); }
      .pw-day.has-stream { cursor: pointer; transition: border-color 0.15s, transform 0.15s; }
      .pw-day.has-stream:hover, .pw-day.has-stream:focus-visible { border-color: #45e0d2; transform: translateY(-2px); outline: none; }
      .pw-zoom {
        width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 48px); padding: 0; border: 0;
        background: transparent; color: var(--ink); overflow: visible;
      }
      .pw-zoom::backdrop { background: rgba(5, 6, 10, 0.75); backdrop-filter: blur(3px); }
      .pw-zoom-box { position: relative; max-height: calc(100vh - 48px); overflow-y: auto; border-radius: 20px; }
      .pw-zoom .pw-day { opacity: 1; padding: 22px 24px; gap: 16px; min-height: 0; cursor: default; transform: none; display: grid; }
      .pw-zoom .pw-day-name { font-size: 1.5rem; }
      .pw-zoom .pw-day-date { font-size: 15px; }
      .pw-zoom .pw-time { font-size: 2.2rem; }
      .pw-zoom .pw-desc { font-size: 15px; }
      .pw-zoom .pw-items { gap: 14px; }
      .pw-zoom .pw-item { gap: 14px; }
      .pw-zoom .pw-item img, .pw-zoom .pw-noimg { width: 72px; height: 96px; border-radius: 8px; }
      .pw-zoom .pw-subject { font-size: 17px; -webkit-line-clamp: unset; display: block; }
      .pw-zoom .pw-meta { font-size: 14px; margin-top: 4px; }
      .pw-zoom-close {
        position: absolute; top: 12px; right: 12px; width: 36px; height: 36px; border-radius: 50%; border: 0;
        background: rgba(255, 255, 255, 0.08); color: var(--ink); font-size: 20px; line-height: 1; cursor: pointer;
      }
      .pw-zoom-close:hover { background: rgba(255, 255, 255, 0.16); }
      .pw-zoom .pw-day-head { padding-right: 44px; justify-content: flex-start; gap: 12px; }
      /* Comme sur mobile, un jour par ligne (plus lisible avec plusieurs titres), adapte au bureau :
         le jour a gauche, les streams a droite et les titres sur plusieurs colonnes. */
      .pw { max-width: 1180px; width: 100%; margin: 0 auto; }
      .pw-week { grid-template-columns: 1fr; }
      .pw-day { min-height: 0; }
      .pw-day:not(.has-stream) { display: flex; justify-content: space-between; align-items: center; padding: 10px 16px; }
      .pw-day:not(.has-stream) .pw-day-head { gap: 10px; justify-content: flex-start; }
      @media (min-width: 761px) {
        .pw-week .pw-day.has-stream { grid-template-columns: 150px minmax(0, 1fr); gap: 18px; padding: 16px 20px; align-items: start; }
        .pw-week .pw-day.has-stream .pw-day-head { flex-direction: column; align-items: flex-start; gap: 2px; padding-top: 4px; }
        .pw-week .pw-day.has-stream .pw-day-name { font-size: 1.15rem; }
        .pw-week .pw-day.has-stream .pw-day-date { font-size: 13px; }
        .pw-week .pw-day.has-stream > .pw-stream { grid-column: 2; }
        .pw-week .pw-day.has-stream > .pw-stream + .pw-stream { border-top: 1px solid var(--line); padding-top: 12px; }
        .pw-week .pw-stream { grid-template-columns: auto minmax(0, 1fr); align-items: center; column-gap: 14px; }
        .pw-week .pw-stream > .pw-desc, .pw-week .pw-stream > .pw-items, .pw-week .pw-stream > .pw-empty { grid-column: 1 / -1; }
        .pw-week .pw-time { font-size: 1.6rem; }
        .pw-week .pw-items { grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 10px 16px; }
        .pw-week .pw-item img, .pw-week .pw-noimg { width: 46px; height: 61px; border-radius: 6px; }
        .pw-week .pw-subject { font-size: 14px; -webkit-line-clamp: unset; display: block; }
      }
      @media (max-width: 760px) {
        .pw-day:not(.has-stream) { display: flex; justify-content: space-between; align-items: center; padding: 10px 12px; }
        .pw-day:not(.has-stream) .pw-day-head { gap: 10px; justify-content: flex-start; }
        .pw-hero { flex-direction: column-reverse; align-items: flex-start; }
      }
    </style>
    <main class="pw">
      <section class="pw-hero">
        <div>
          <h1>Programme de la semaine</h1>
          ${program?.scheduleText ? `<p>${planningMarkdown(program.scheduleText)}</p>` : ""}
          <div class="pw-hero-status">
            ${status}
            ${channel ? `<a class="link-button" href="https://www.twitch.tv/${escapeHtml(channel)}" target="_blank" rel="me noopener">Regarder ${escapeHtml(siteConfig.title)} sur Twitch</a>` : ""}
          </div>
        </div>
        ${program?.imageUrl ? `<div class="pw-hero-side"><img src="${escapeHtml(program.imageUrl)}" alt="" referrerpolicy="no-referrer" /></div>` : ""}
      </section>
      ${
        vacation
          ? `<section class="pw-vacation"><strong>\ud83c\udfd6\ufe0f En vacances</strong> \u2014 retour le ${escapeHtml(vacation.until.split("-").reverse().join("/"))}${
              vacation.message ? `<br />${planningMarkdown(vacation.message)}` : ""
            }</section>`
          : ""
      }
      <div class="pw-week">${columns}</div>
      <footer class="pw-foot">
        <span>${updated ? `Mis a jour le ${escapeHtml(updated)}` : ""}</span>
        <span>${program?.modoUrl ? `<a href="/modo">Acces modo</a> · ` : ""}<a href="/">Retour a ${escapeHtml(siteConfig.title)}</a></span>
      </footer>
    </main>
    <dialog class="pw-zoom" aria-label="Programme du jour">
      <div class="pw-zoom-box"><button type="button" class="pw-zoom-close" aria-label="Fermer">×</button><div class="pw-zoom-day"></div></div>
    </dialog>
    <script>
      (() => {
        // Clic sur un jour : le meme contenu, en grand, dans une fenetre (Echap, croix ou clic a cote ferme).
        // Ecoute sur le document : les jours sont remplaces quand le planning se met a jour.
        const dialog = document.querySelector(".pw-zoom");
        const canZoom = Boolean(dialog) && typeof dialog.showModal === "function";
        const slot = dialog.querySelector(".pw-zoom-day");
        const fill = (day) => {
          const copy = day.cloneNode(true);
          copy.removeAttribute("tabindex");
          copy.removeAttribute("role");
          copy.removeAttribute("aria-label");
          slot.replaceChildren(copy);
        };
        const dayOf = (event) => event.target.closest(".pw-week .pw-day.has-stream");
        if (canZoom) {
          document.addEventListener("click", (event) => {
            const day = dayOf(event);
            if (!day || event.target.closest("a")) return;
            fill(day);
            dialog.showModal();
          });
          document.addEventListener("keydown", (event) => {
            const day = dayOf(event);
            if (!day || event.target !== day || (event.key !== "Enter" && event.key !== " ")) return;
            event.preventDefault();
            fill(day);
            dialog.showModal();
          });
          dialog.querySelector(".pw-zoom-close").addEventListener("click", () => dialog.close());
          dialog.addEventListener("click", (event) => {
            if (event.target === dialog) dialog.close();
          });
        }

        // Mise a jour sans recharger : la page est relue en arriere-plan et seules les parties
        // changees sont remplacees (ni clignotement, ni saut de defilement).
        const patch = (current, next) => {
          if (current.isEqualNode(next)) return;
          if (current.matches(".pw, .pw-week") && current.children.length === next.children.length) {
            const fresh = [...next.children];
            [...current.children].forEach((child, i) => patch(child, fresh[i]));
          } else {
            current.replaceWith(document.importNode(next, true));
          }
        };
        const findDay = (date) => document.querySelector('.pw-week .pw-day.has-stream[data-date="' + date + '"]');
        let busy = false;
        const refresh = async () => {
          if (busy || document.hidden) return;
          busy = true;
          try {
            const res = await fetch("/planning", { cache: "no-store", signal: AbortSignal.timeout(10000) });
            if (!res.ok) return;
            const next = new DOMParser().parseFromString(await res.text(), "text/html").querySelector("main.pw");
            const current = document.querySelector("main.pw");
            if (!next || !current || current.isEqualNode(next)) return;
            const focused = document.activeElement?.closest?.(".pw-week .pw-day")?.dataset.date;
            patch(current, next);
            if (focused && !document.activeElement?.closest?.(".pw-day")) findDay(focused)?.focus({ preventScroll: true });
            // Jour ouvert en grand : il suit aussi.
            if (dialog.open) {
              const day = findDay(slot.firstElementChild?.dataset.date);
              if (day) fill(day);
              else dialog.close();
            }
          } catch {
            // Reseau ou serveur indisponible : nouvel essai au prochain passage.
          } finally {
            busy = false;
          }
        };
        setInterval(refresh, 15000);
        document.addEventListener("visibilitychange", refresh);
      })();
    </script>
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage(`Programme de la semaine - ${siteConfig.title}`, content, {
    wide: true,
    seo: channel
      ? {
          url: `${origin}/planning`,
          description: `Planning des streams de ${siteConfig.title} sur Twitch (twitch.tv/${channel}) : jours, horaires et jeux de la semaine.`
        }
      : null
  }));
}

/* ------------------------------ Espace modo ------------------------------ */
// L'equipe de la chaine (streamer et modos) se connecte par rooky-tv : /modo/login envoie sur
// rooky-tv (adresse donnee par la synchro), qui verifie la personne et revient sur /modo/callback avec
// un jeton signe par la cle de liaison (secret partage avec rooky-tv seulement), valable 5 minutes et
// lie au navigateur (cookie modo_state). Session : cookie signe, 12 h, avec les activites que la
// personne voit sur le planning rooky-tv (k : stream, montage, post, autre).
const MODO_SESSION_MS = 12 * 60 * 60 * 1000;

const modoSiteId = (syncKey) => crypto.createHash("sha256").update(String(syncKey)).digest("hex").slice(0, 16);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function verifyModoToken(doc, token, state) {
  if (!doc.channel || !doc.syncKey || !state) return null;
  const [payload, sig] = String(token).split(".");
  if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", doc.syncKey).update(payload).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!claims || claims.c !== doc.channel || !safeEqual(claims.s || "", state) || !(claims.e > Date.now())) return null;
  return claims;
}

function signModoSession(data) {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${crypto.createHmac("sha256", `modo:${SESSION_SECRET}`).update(payload).digest("base64url")}`;
}

function readModoSession(req, channel) {
  const value = parseCookies(req.headers.cookie || "").modo || "";
  const [payload, sig] = value.split(".");
  if (!payload || !sig) return null;
  if (!safeEqual(sig, crypto.createHmac("sha256", `modo:${SESSION_SECRET}`).update(payload).digest("base64url"))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return data && data.c === channel && data.e > Date.now() ? data : null;
  } catch {
    return null;
  }
}

const MODO_KINDS = {
  montage: { label: "Montage", emoji: "\ud83c\udfac" },
  post: { label: "Poster", emoji: "\ud83d\udcf2" },
  autre: { label: "Autre", emoji: "\ud83d\udcdd" }
};

function renderModoPlanning(res, doc, viewer, live = {}, flash = {}) {
  const modo = doc.program?.modo || null;
  const today = planningToday();
  const rights = modoRights(viewer, live);
  const can = (kind) => rights[kind] === "view" || rights[kind] === "edit";
  // Meme numerotation que la page publique : numero de rooky-tv + rang du stream, annules sautes.
  const streams = planningTidyStreams(modo?.streams || [], today).filter((s) => s.date >= today && can("stream"));
  const tasks = (modo?.tasks || []).filter((t) => (t.date >= today || t.late) && can(t.kind));
  const last = modo?.to && modo.to >= today ? modo.to : planningAddDays(today, 27);
  const updated = doc.receivedAt
    ? new Date(doc.receivedAt).toLocaleString("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: PLANNING_PARIS })
    : "";

  const tag = (text, cls = "") => `<span class="md-tag${cls ? ` ${cls}` : ""}">${text}</span>`;
  const renderStream = (stream) => `
    <div class="md-stream${stream.cancelled ? " is-cancelled" : ""}">
      <div class="md-line">
        <span class="md-time">${stream.time ? escapeHtml(planningHour(stream.time)) : "?"}</span>
        <strong>\ud83d\udd34 Stream</strong>
        ${stream.cancelled ? tag("Annule", "bad") : ""}${stream.postponed ? tag("Reporte") : ""}${stream.quiet ? tag("Pas encore annonce") : ""}
      </div>
      ${stream.description ? `<p class="md-desc">${planningMarkdown(stream.description)}</p>` : ""}
      ${
        stream.items.length
          ? `<ul class="md-items">${stream.items
              .map(
                (item) => `<li>
                  ${item.thumbnail ? `<img src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : `<span class="md-noimg"></span>`}
                  <span>${escapeHtml(item.subject)}<small>${escapeHtml([item.time ? planningHour(item.time) : "", item.category].filter(Boolean).join(" \u00b7 "))}</small>
                  ${item.status === "planning" ? tag("Organisation") : ""}${item.imageOnly ? tag("Masque sur Discord") : ""}</span>
                </li>`
              )
              .join("")}</ul>`
          : `<p class="md-empty">Programme pas encore prepare</p>`
      }
    </div>`;
  const renderTask = (task) => `
    <div class="md-task">
      <span class="md-time">${task.time ? escapeHtml(planningHour(task.time)) : ""}</span>
      <span>${MODO_KINDS[task.kind].emoji} ${escapeHtml(task.title)}</span>
      ${tag(MODO_KINDS[task.kind].label)}${task.recurring ? tag("Repete") : ""}${task.late ? tag("En retard", "bad") : ""}
    </div>`;

  // Semaines du lundi au dimanche, de la semaine en cours jusqu'a la fin de ce que rooky-tv envoie.
  const weekday = planningDayParts(today).weekday;
  let monday = planningAddDays(today, -((weekday + 6) % 7));
  const weeks = [];
  while (monday <= last) {
    const days = [];
    for (let i = 0; i < 7; i++) {
      const date = planningAddDays(monday, i);
      if (date < today || date > last) continue;
      const dayStreams = streams.filter((s) => s.date === date);
      const dayTasks = tasks.filter((t) => t.date === date);
      const { name, short } = planningDayParts(date);
      days.push(`
        <section class="md-day${date === today ? " is-today" : ""}${dayStreams.length || dayTasks.length ? "" : " is-empty"}">
          <header><strong>${date === today ? "Aujourd'hui" : name}</strong> <span>${escapeHtml(short)}</span></header>
          ${dayStreams.map(renderStream).join("")}${dayTasks.map(renderTask).join("")}
          ${dayStreams.length || dayTasks.length ? "" : `<p class="md-empty">Rien de prevu</p>`}
        </section>`);
    }
    const end = planningAddDays(monday, 6);
    // Numero de semaine ISO (celui des calendriers francais) : la semaine du jeudi.
    const weekNumber = planningWeekNumber(monday);
    weeks.push(`
      <section class="md-week">
        <h2>Semaine ${weekNumber} <span class="md-week-dates">· du ${escapeHtml(planningDayParts(monday).short)} au ${escapeHtml(planningDayParts(end).short)}</span></h2>
        <div class="md-days">${days.join("")}</div>
      </section>`);
    monday = planningAddDays(monday, 7);
  }

  const editKinds = ["stream", "montage", "post", "autre"].filter((k) => rights[k] === "edit");
  const kindOptions = (kinds) => kinds.map((k) => `<option value="${k}">${MODO_ALL_KINDS[k]}</option>`).join("");
  const suggestions = Array.isArray(live.suggestions) ? live.suggestions : [];
  const suggestionStatus = { pending: "En attente du streamer", accepted: "Ajoutee au planning", refused: "Refusee" };
  const forms = `
    <section class="md-forms">
      <form method="post" action="/modo/action" class="md-form">
        <h2>Ajouter au planning</h2>
        <div class="md-form-row">
          <select name="kind" aria-label="Type">${kindOptions(editKinds.length ? editKinds : ["autre"])}</select>
          <input type="text" name="title" maxlength="120" placeholder="Titre" required />
        </div>
        <div class="md-form-row">
          <input type="date" name="date" min="${today}" value="${today}" required />
          <input type="time" name="time" value="12:00" required />
        </div>
        <textarea name="notes" maxlength="800" rows="2" placeholder="Notes (optionnel)"></textarea>
        <div class="md-form-row">
          ${editKinds.length ? `<button type="submit" name="action" value="add">Ajouter</button>` : ""}
          <button type="submit" name="action" value="suggest" class="secondary">Suggerer au streamer</button>
        </div>
        <p class="md-hint">${editKinds.length ? "Ajouter : directement dans le planning (et l'agenda Google de la chaine, sans compte Google a connecter). " : ""}Suggerer : le streamer recoit un MP du bot et accepte ou refuse.</p>
      </form>
      <div class="md-form">
        <h2>Suggestions</h2>
        ${
          suggestions.length
            ? `<ul class="md-sugg">${suggestions
                .map(
                  (sg) => `<li><span>${escapeHtml(MODO_ALL_KINDS[sg.kind] || sg.kind)} <strong>${escapeHtml(sg.title)}</strong><small>${escapeHtml(modoDateTime(sg.dueAt))} · par ${escapeHtml(sg.author || "?")}</small>${sg.notes ? `<small>${escapeHtml(sg.notes)}</small>` : ""}</span>${
                    live.canDecide && sg.status === "pending"
                      ? `<form method="post" action="/modo/suggestions/${Number(sg.id)}" class="md-decide"><button type="submit" name="decision" value="accept">Ajouter</button><button type="submit" name="decision" value="refuse" class="secondary">Refuser</button><button type="submit" name="decision" value="delete" class="danger" title="Supprimer la suggestion" onclick="return confirm('Supprimer cette suggestion ?')">🗑️</button></form>`
                      : `<span class="md-tag${sg.status === "refused" ? " bad" : sg.status === "accepted" ? " ok" : ""}">${suggestionStatus[sg.status] || sg.status}</span>${
                          live.canDecide
                            ? `<form method="post" action="/modo/suggestions/${Number(sg.id)}" class="md-decide"><button type="submit" name="decision" value="delete" class="danger" title="Supprimer la suggestion${sg.status === "accepted" ? " (la tâche reste dans le planning)" : ""}" onclick="return confirm('Supprimer cette suggestion ?${sg.status === "accepted" ? " La tâche ajoutée reste dans le planning." : ""}')">🗑️</button></form>`
                            : ""
                        }`
                  }</li>`
                )
                .join("")}</ul>`
            : `<p class="md-empty">Aucune suggestion en cours.</p>`
        }
      </div>
    </section>`;

  const content = `
    <style>
      ${MODO_CSS}
      .md { display: grid; gap: 10px; }
      /* Bandeau d'une seule ligne fine : la place va au planning. */
      .md-hero { background: rgba(22, 25, 34, 0.92); border: 1px solid var(--line); border-top: 0; border-radius: 0 0 10px 10px; padding: 3px 12px; display: flex; gap: 4px 10px; flex-wrap: wrap; align-items: baseline; }
      .md-hero h1 { margin: 0; font-size: 0.85rem; line-height: 1.3; }
      .md-hero p { margin: 0; color: var(--muted); font-size: 11px; }
      /* Bandeau colle tout en haut de la page (plus de marge au-dessus). */
      .app-main:has(> .md), main.shell:has(> .md) { margin-top: 0 !important; padding-top: 0 !important; }
      .md { gap: 8px; }
      .md-week h2 { font-size: 1.05rem; margin: 6px 0 10px; color: var(--ink); }
      .md-week-dates { color: var(--muted); font-weight: 400; }
      .md-days { display: grid; gap: 8px; }
      .md-day { background: rgba(22, 25, 34, 0.9); border: 1px solid var(--line); border-radius: 14px; padding: 12px 14px; display: grid; gap: 10px; }
      .md-day.is-today { border-color: var(--accent); }
      .md-day.is-empty { opacity: 0.55; padding: 8px 14px; display: flex; justify-content: space-between; align-items: center; }
      .md-day header span { color: var(--muted); font-size: 13px; margin-left: 6px; }
      .md-line, .md-task { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .md-time { font-weight: 800; color: #45e0d2; min-width: 48px; }
      .md-stream.is-cancelled .md-time { text-decoration: line-through; opacity: 0.6; }
      .md-tag { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: rgba(255, 255, 255, 0.08); }
      .md-tag.bad { background: rgba(240, 85, 95, 0.18); color: var(--danger); }
      .md-desc { margin: 6px 0 0 56px; font-size: 13px; }
      .md-items { list-style: none; margin: 8px 0 0 56px; padding: 0; display: grid; gap: 6px; }
      .md-items li { display: flex; gap: 8px; align-items: center; font-size: 13px; }
      .md-items li > span { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; min-width: 0; overflow-wrap: anywhere; }
      .md-items small { color: var(--muted); }
      .md-items img, .md-noimg { width: 26px; height: 35px; border-radius: 4px; object-fit: cover; flex: 0 0 auto; background: rgba(255, 255, 255, 0.06); }
      .md-empty { margin: 0; color: var(--muted); font-size: 13px; font-style: italic; }
      .md-day.is-empty .md-empty { font-style: normal; }
      .md-foot { color: var(--muted); font-size: 13px; display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .md-foot a { color: var(--muted); }
      @media (max-width: 640px) { .md-desc, .md-items { margin-left: 0; } }
    </style>
    <main class="md">
      <section class="md-hero">
        <h1>Espace modo${doc.channel ? ` \u00b7 #${escapeHtml(doc.channel)}` : ""}</h1>
        <p>Connecte : ${escapeHtml(viewer.n || "")}${viewer.password ? " (mot de passe)" : viewer.admin ? " (admin, par Discord)" : viewer.r === "streamer" ? " (streamer)" : " (modo)"} \u00b7 visible seulement par l'equipe</p>
      </section>
      ${renderMessages(flash)}
      ${live.error ? `<div class="message error">rooky-tv : ${escapeHtml(live.error)}</div>` : ""}
      ${forms}
      ${!modo ? `<p class="md-empty">Rien recu de rooky-tv pour l'instant : le planning arrive au prochain changement.</p>` : weeks.join("")}
      <footer class="md-foot">
        <span>${updated ? `Mis a jour le ${escapeHtml(updated)}` : ""}</span>
        <a href="/planning">Page publique du planning</a>
      </footer>
    </main>
  `;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Espace modo", content, { wide: true, side: modoSide(viewer) }));
}

const MODO_ALL_KINDS = {
  stream: "\ud83d\udd34 Stream",
  montage: "\ud83c\udfac Montage",
  post: "\ud83d\udcf2 Poster",
  autre: "\ud83d\udcdd Autre"
};

// Droits affiches : ceux renvoyes en direct par rooky-tv, sinon ceux de la connexion (anciennes
// sessions : true = "view"). rooky-tv reverifie de toute facon chaque action.
function modoRights(viewer, live) {
  const level = (v) => (v === true ? "view" : v === "view" || v === "edit" ? v : "none");
  const source = live?.rights?.kinds || viewer.k || {};
  return Object.fromEntries(["stream", "montage", "post", "autre"].map((k) => [k, level(source[k])]));
}

function modoDateTime(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short", timeZone: PLANNING_PARIS });
}

/**
 * Appel a rooky-tv (pages/api/redirection/modo.js), signe avec la cle de liaison. La personne
 * connectee est transmise (id Discord, ou admin du site), rooky-tv verifie ses droits.
 */
async function modoApi(doc, viewer, action, extra = {}) {
  if (!doc.channel || !doc.syncKey || !doc.program?.modoUrl) throw new Error("Site pas encore relie a rooky-tv.");
  const endpoint = new URL("/api/redirection/modo", doc.program.modoUrl).toString();
  const body = JSON.stringify({
    ...extra,
    channel: doc.channel,
    site: modoSiteId(doc.syncKey),
    ts: Date.now(),
    action,
    user: viewer.admin ? { admin: true, ...(viewer.u ? { id: viewer.u } : {}), name: viewer.password ? "Admin du site" : viewer.n || "Admin" } : { id: viewer.u, name: viewer.n }
  });
  const signature = crypto.createHmac("sha256", doc.syncKey).update(body).digest("base64url");
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Modo-Signature": signature },
    body,
    signal: AbortSignal.timeout(10000)
  }).catch(() => null);
  if (!res) throw new Error("rooky-tv ne repond pas.");
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `rooky-tv a refuse (${res.status}).`);
  return data;
}

const MODO_CSS = `
  .md-forms { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
  .md-form { background: rgba(22, 25, 34, 0.9); border: 1px solid var(--line); border-radius: 16px; padding: 14px 16px; display: grid; gap: 8px; align-content: start; }
  .md-form h2 { margin: 0; font-size: 1.05rem; }
  .md-form-row { display: flex; gap: 8px; flex-wrap: wrap; }
  .md-form-row > * { flex: 1 1 120px; min-width: 0; }
  .md-form textarea { width: 100%; box-sizing: border-box; }
  .md-hint { margin: 0; font-size: 12px; color: var(--muted); }
  .md-sugg { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .md-sugg li { display: flex; justify-content: space-between; gap: 8px; align-items: center; font-size: 13px; }
  .md-sugg li > span:first-child { display: grid; min-width: 0; overflow-wrap: anywhere; }
  .md-sugg small { color: var(--muted); }
  .md-decide { display: flex; gap: 6px; flex: 0 0 auto; }
  .md-decide button { padding: 6px 10px; font-size: 13px; }
  .md-tag { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: rgba(255, 255, 255, 0.08); white-space: nowrap; }
  .md-tag.bad { background: rgba(240, 85, 95, 0.18); color: var(--danger); }
  .md-tag.ok { background: rgba(69, 224, 210, 0.15); color: #45e0d2; }
`;

// Menu lateral de l'espace modo selon la personne connectee.
function modoSide(viewer) {
  return {
    who: viewer.admin ? "admin" : viewer.r === "streamer" ? "streamer" : "modo",
    active: "modo",
    logout: viewer.admin || viewer.password ? "/logout" : "/modo/logout"
  };
}

/* ------------------------- Tickets : deplaces sur rooky-tv ------------------------- */

/** Page Tickets de rooky-tv ({ ticket, vue } facultatifs), "" si le site n'est pas encore relie. */
function rookyTicketsUrl(doc, params = {}) {
  if (!doc.program?.modoUrl) return "";
  const target = new URL("/tickets", doc.program.modoUrl);
  for (const [key, value] of Object.entries(params)) if (value) target.searchParams.set(key, value);
  return target.toString();
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// Anciens groupes locaux (qui voit quelle categorie de tickets). Fichier absent = aucun groupe ;
// fichier illisible = erreur, jamais « aucun groupe » (des categories reservees deviendraient visibles).
function readModoGroups() {
  let raw;
  try {
    raw = fs.readFileSync(MODO_GROUPS_FILE(), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const groups = JSON.parse(raw);
  if (!Array.isArray(groups)) throw new Error("modo-groups.json illisible.");
  return groups;
}

// Envoie une seule fois a rooky-tv les groupes locaux et les dernieres visites (rooky-tv ne remplace
// jamais des groupes deja la). Nouvelle liaison (autre cle) = nouvel envoi.
async function sendModoGroups() {
  const doc = readPlanning(planningSiteChannel());
  if (!doc.channel || !doc.syncKey || !doc.program?.modoUrl) return;
  const site = modoSiteId(doc.syncKey);
  const sent = readJsonFile(MODO_GROUPS_SENT_FILE(), {});
  if (sent.site === site && sent.channel === doc.channel) return;
  try {
    const users = readJsonFile(MODO_USERS_FILE(), []);
    const result = await modoApi(doc, { admin: true, password: true }, "groups.import", { groups: readModoGroups(), users: Array.isArray(users) ? users : [] });
    fs.writeFileSync(MODO_GROUPS_SENT_FILE(), `${JSON.stringify({ site, channel: doc.channel, at: Date.now() })}\n`, "utf8");
    console.log(`[tickets] groupes locaux de #${doc.channel} : ${result.imported ? `${result.count} envoye(s) a rooky-tv` : "deja sur rooky-tv"}`);
  } catch (error) {
    console.error(`[tickets] envoi des groupes locaux de #${doc.channel} a rooky-tv : ${error.message}`);
  }
}

function renderDocumentation(res, who, logout) {
  const lead = who === "admin" || who === "streamer";
  const section = (icon, title, items) => `
    <section class="card dc-card">
      <h2>${icon} ${title}</h2>
      <ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>
    </section>`;
  const parts = [
    section("\ud83d\udd11", "Se connecter", [
      "<strong>Acces modo</strong> (page de connexion) : connexion avec ton compte Discord par rooky-tv. Il faut faire partie de l'equipe de la chaine.",
      "La session dure 12 h. Tes droits viennent des groupes d'acces du planning sur rooky-tv (voir / modifier par activite).",
      ...(who === "admin" ? ["Le mot de passe du site reste possible. Le proprietaire et les admins de rooky-tv connectes par Discord ont aussi l'administration."] : [])
    ]),
    section("\ud83d\udcc5", "Planning", [
      "4 semaines de streams (numero de semaine) avec leur programme, et les taches Montage / Poster / Autre que tu as le droit de voir.",
      "<strong>Ajouter au planning</strong> : pour les activites ou tu as « Modifie » ; la tache part aussi dans l'agenda Google de la chaine, sans compte Google a connecter.",
      "<strong>Suggerer au streamer</strong> : il recoit un MP du bot et accepte ou refuse ; l'etat s'affiche sous Suggestions.",
      ...(lead ? ["Streamer / admins : boutons Ajouter / Refuser directement sur chaque suggestion (aussi sur rooky-tv, page Planning)."] : [])
    ]),
    section("\ud83c\udfab", "Tickets", [
      "Les tickets, l'equipe et les groupes locaux sont maintenant sur rooky-tv, page <strong>Tickets</strong>."
    ]),
    ...(who === "admin"
      ? [
          section("\u2699\ufe0f", "Administration du site", [
            "<strong>Redirections</strong>, <strong>Statistiques</strong>, <strong>Personnalisation</strong>, <strong>Monitoring</strong> : les liens et la page d'accueil du site.",
            "<strong>Planning</strong> : chaine du site, code de liaison a coller dans rooky-tv (Programme > Sites redirection) et image du programme sur Discord.",
            "<strong>Mon setup</strong> : telecharge le script, lance-le sur ton PC, clique « Copier le resultat » et colle le texte : ton materiel s'affiche sur la page publique /setup."
          ])
        ]
      : [])
  ];
  const content = `
    <style>
      .dc { display: grid; gap: 14px; max-width: 900px; }
      .dc-card h2 { margin: 0 0 10px; font-size: 1.1rem; }
      .dc-card ul { margin: 0; padding-left: 20px; display: grid; gap: 8px; color: var(--muted); line-height: 1.5; }
      .dc-card strong { color: var(--ink); }
    </style>
    <main class="dc">
      <h1 style="margin:0;">Documentation</h1>
      ${parts.join("")}
    </main>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Documentation", content, { wide: true, side: { who, active: "docs", logout } }));
}

/* ------------------------- Image du programme (Discord) ------------------------- */
// Le programme de la semaine dessine en image (meme grille que /planning) et publie par webhook dans
// un salon Discord. L'image suit le planning : a chaque programme recu de rooky-tv (et au changement
// de jour), le message est modifie sur place, sans notification. SVG -> PNG avec sharp (police
// DejaVu installee dans l'image Docker) ; jaquettes telechargees et integrees dans l'image.

const PLANNING_WEBHOOK = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const IMG = {
  width: 1600,
  pad: 40,
  gap: 12,
  font: "DejaVu Sans, Segoe UI, Arial, sans-serif",
  bg: "#0b0d12",
  panel: "#161922",
  panelSoft: "#11141b",
  line: "#262b38",
  ink: "#eef0f5",
  muted: "#939aad",
  accent: "#6d5ef7",
  cyan: "#45e0d2",
  rose: "#ff6b87",
  danger: "#f0555f"
};

const svgText = (value) => escapeHtml(value);
// Pas d'emoji dans l'image (police sans emoji) ; pas de mise en forme Discord.
function imagePlain(value) {
  return String(value || "")
    .replace(/\\([*_~`|\\])/g, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}‍️⃣]/gu, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

// Decoupe en lignes d'apres une largeur moyenne de caractere (DejaVu Sans ~0,6 em).
function imageWrap(text, maxWidth, size, maxLines, ratio = 0.6) {
  const maxChars = Math.max(4, Math.floor(maxWidth / (size * ratio)));
  const lines = [];
  for (const paragraph of imagePlain(text).split("\n")) {
    let line = "";
    for (let word of paragraph.split(" ").filter(Boolean)) {
      while (word.length > maxChars) {
        if (line) {
          lines.push(line);
          line = "";
        }
        lines.push(word.slice(0, maxChars));
        word = word.slice(maxChars);
      }
      if (!line) {
        line = word;
      } else if (line.length + 1 + word.length <= maxChars) {
        line += ` ${word}`;
      } else {
        lines.push(line);
        line = word;
      }
    }
    if (line) {
      lines.push(line);
    }
  }
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = `${kept[maxLines - 1].slice(0, Math.max(1, maxChars - 1))}…`;
    return kept;
  }
  return lines;
}

// Jaquettes telechargees pour l'image. Seules les reussites sont gardees : un echec (delai depasse,
// erreur passagere du CDN) n'est retenu que 5 min, sinon la jaquette manquait jusqu'au redemarrage.
const imageThumbCache = new Map();
const imageThumbFailed = new Map(); // url -> date de l'echec
const IMAGE_THUMB_RETRY_MS = 5 * 60_000;
async function fetchImageThumb(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "Mozilla/5.0 (planning)" } });
      const type = res.headers.get("content-type") || "";
      if (res.ok && /^image\/(png|jpeg|webp|gif)/.test(type)) {
        return `data:${type.split(";")[0]};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        return "";
      }
    } catch {
      // nouvelle tentative
    }
  }
  return "";
}
async function imageThumb(url) {
  if (!url) {
    return "";
  }
  if (imageThumbCache.has(url)) {
    return imageThumbCache.get(url);
  }
  if (Date.now() - (imageThumbFailed.get(url) || 0) < IMAGE_THUMB_RETRY_MS) {
    return "";
  }
  const data = await fetchImageThumb(url);
  if (!data) {
    imageThumbFailed.set(url, Date.now());
    return "";
  }
  imageThumbFailed.delete(url);
  if (imageThumbCache.size > 300) {
    imageThumbCache.clear();
  }
  imageThumbCache.set(url, data);
  return data;
}

function imagePill(x, y, label, fill, color) {
  const width = Math.round(label.length * 7.4 + 20);
  return {
    width,
    svg: `<rect x="${x}" y="${y}" width="${width}" height="24" rx="12" fill="${fill}"/><text x="${x + width / 2}" y="${y + 16.5}" font-size="12" font-weight="700" fill="${color}" text-anchor="middle" letter-spacing="0.6">${svgText(label)}</text>`
  };
}

// Ce que montre l'image : elle n'est regeneree / republiee que si ca change (ou au changement de jour).
function planningImageKey(doc) {
  const program = doc.program;
  return crypto
    .createHash("sha1")
    .update(JSON.stringify({ week: planningWeek(program).days, live: program?.live, schedule: program?.scheduleText, image: program?.imageUrl, channel: doc.channel }))
    .digest("hex");
}

// Vrai si la derniere image generee n'a pas pu recuperer toutes ses jaquettes : elle sera refaite.
let planningThumbsMissing = false;

// Titre montre dans le webhook (photo et messages) : tout, sauf un titre d'organisation masque sur Discord.
const planningWebhookItem = (item) => !(item.imageOnly && item.status === "planning");

async function buildPlanningSvg(doc) {
  const program = doc.program;
  const base = planningWeek(program);
  // Webhook (photo et messages des streams) : un titre Twitch « Masqué sur Discord » y reste (le
  // masquage ne vaut que pour « Programme du stream » de rooky-tv) ; un titre d'organisation masqué
  // en disparait. L'espace modo montre tout.
  const week = {
    ...base,
    days: base.days.map((day) => ({
      ...day,
      streams: day.streams.map((stream) => ({ ...stream, items: (stream.items || []).filter(planningWebhookItem) }))
    }))
  };
  // Jaquettes telechargees en parallele (le dessin les relit ensuite dans le cache).
  const thumbUrls = [...new Set(week.days.flatMap((day) => (day.streams || []).flatMap((s) => (s.items || []).map((i) => i.thumbnail))).filter(Boolean))];
  const thumbResults = await Promise.all(thumbUrls.map((url) => imageThumb(url)));
  planningThumbsMissing = thumbResults.some((data) => !data);
  // Meme affichage que la page /planning : un jour par ligne, le jour a gauche, les streams a droite
  // et les titres sur plusieurs colonnes.
  const { width, pad } = IMG;
  const rowGap = 10;
  const labelW = 200;
  const contentX = pad + 20 + labelW;
  const inner = width - pad - 24 - contentX;
  const itemGap = 22;
  // Colonnes de titres selon leur nombre : 4 -> une ligne de 4, 5-6 -> 2 lignes de 3, 7 et plus -> 4 par ligne.
  const itemColsFor = (count) => (count === 4 || count >= 7 ? 4 : 3);
  const out = [];
  let defs = "";
  let clipId = 0;

  // En-tete
  const first = planningDayParts(week.monday);
  const last = planningDayParts(week.lastDay);
  // Numero de semaine : celui du dernier jour (le week-end, samedi -> vendredi = la semaine qui arrive).
  const range = `Semaine ${planningWeekNumber(week.lastDay)} · du ${first.short.split(" ")[0]}${first.short.split(" ")[1] === last.short.split(" ")[1] ? "" : ` ${first.short.split(" ")[1]}`} au ${last.short}`;
  const scheduleLines = program?.scheduleText ? imageWrap(program.scheduleText, width - pad * 2 - 260, 20, 2, 0.55) : [];
  let y = pad;
  out.push(`<text x="${pad}" y="${y + 42}" font-size="42" font-weight="700" fill="${IMG.ink}">Programme de la semaine</text>`);
  out.push(
    `<text x="${pad}" y="${y + 78}" font-size="21" fill="${IMG.cyan}" font-weight="700">${svgText(doc.channel ? `twitch.tv/${doc.channel}` : "")}<tspan fill="${IMG.muted}" font-weight="400">${doc.channel ? "  ·  " : ""}${svgText(range)}</tspan></text>`
  );
  scheduleLines.forEach((line, i) => out.push(`<text x="${pad}" y="${y + 112 + i * 27}" font-size="20" fill="${IMG.muted}">${svgText(line)}</text>`));
  if (program?.live === true) {
    const pill = imagePill(0, 0, "EN DIRECT", "rgba(255,107,135,0.18)", IMG.rose);
    const px = width - pad - pill.width - 18;
    out.push(`<g transform="translate(${px},${y + 22})">${pill.svg.replace(`x="0"`, `x="0"`)}<circle cx="-12" cy="12" r="7" fill="${IMG.rose}"/></g>`);
  }
  y += 112 + Math.max(0, scheduleLines.length) * 27 + (scheduleLines.length ? 8 : -10);
  if (week.vacation) {
    out.push(`<rect x="${pad}" y="${y}" width="${width - pad * 2}" height="44" rx="12" fill="rgba(254,231,92,0.10)" stroke="rgba(254,231,92,0.35)"/>`);
    out.push(
      `<text x="${pad + 18}" y="${y + 28}" font-size="17" fill="#fee75c" font-weight="700">En vacances — retour le ${svgText(week.vacation.until.split("-").reverse().join("/"))}<tspan fill="${IMG.ink}" font-weight="400">${week.vacation.message ? `  ${svgText(imageWrap(week.vacation.message, width - 600, 17, 1)[0] || "")}` : ""}</tspan></text>`
    );
    y += 60;
  }
  const gridTop = y;

  // Lignes : contenu a des positions relatives (x = debut de la zone de droite).
  const rows = [];
  for (const day of week.days) {
    const parts = [];
    let cy = 0;
    // Lives prevus pour d'autres chaines (declaration de service, taches de l'espace modo) : pas sur
    // le planning public, seulement ici.
    const services = (program?.modo?.tasks || []).filter((t) => t.service && t.date === day.date && !t.late);
    for (const [si, stream] of day.streams.entries()) {
      if (si > 0) {
        parts.push({ y: cy, svg: (ox, oy) => `<line x1="${ox}" y1="${oy}" x2="${ox + inner}" y2="${oy}" stroke="${IMG.line}"/>` });
        cy += 16;
      }
      const timeText = stream.time ? planningHour(stream.time) : "Heure a venir";
      const timeColor = day.isPast || stream.cancelled ? IMG.muted : IMG.cyan;
      const timeW = timeText.length * 22;
      const pills = [];
      if (day.isToday && program?.live === true && !stream.cancelled) pills.push(["EN DIRECT", "rgba(255,107,135,0.18)", IMG.rose]);
      if (stream.cancelled) pills.push(["ANNULE", "rgba(240,85,95,0.18)", IMG.danger]);
      if (stream.past && !stream.cancelled) pills.push(["TERMINE", "rgba(255,255,255,0.08)", IMG.muted]);
      if (stream.postponed) pills.push(["REPORTE", "rgba(255,255,255,0.08)", IMG.ink]);
      parts.push({
        y: cy + 32,
        svg: (ox, oy) => {
          let px = ox + timeW + 16;
          const pillsSvg = pills
            .map(([label, fill, color]) => {
              const pill = imagePill(px, oy - 21, label, fill, color);
              px += pill.width + 6;
              return pill.svg;
            })
            .join("");
          return (
            `<text x="${ox}" y="${oy}" font-size="32" font-weight="700" fill="${timeColor}">${svgText(timeText)}</text>` +
            (stream.cancelled ? `<line x1="${ox}" y1="${oy - 11}" x2="${ox + timeW}" y2="${oy - 11}" stroke="${IMG.danger}" stroke-width="3"/>` : "") +
            pillsSvg
          );
        }
      });
      cy += 44;
      if (stream.description && !stream.cancelled) {
        const lines = imageWrap(stream.description, inner, 15, 3);
        lines.forEach((line, i) => parts.push({ y: cy + 16 + i * 21, svg: (ox, oy) => `<text x="${ox}" y="${oy}" font-size="15" fill="${IMG.ink}">${svgText(line)}</text>` }));
        cy += lines.length * 21 + 10;
      }
      if (!stream.cancelled) {
        if (!stream.items.length && !stream.past) {
          parts.push({ y: cy + 16, svg: (ox, oy) => `<text x="${ox}" y="${oy}" font-size="15" font-style="italic" fill="${IMG.muted}">Programme bientot annonce</text>` });
          cy += 28;
        }
        const items = [];
        const itemCols = itemColsFor(stream.items.length);
        const itemW = (inner - itemGap * (itemCols - 1)) / itemCols;
        for (const item of stream.items) {
          const thumb = await imageThumb(item.thumbnail);
          const subjectLines = imageWrap(item.subject, itemW - 60, 15, 3);
          const meta = [item.time ? planningHour(item.time) : "", item.category].filter(Boolean).join(" · ");
          const metaLine = imageWrap(meta, itemW - 60, 13, 1)[0] || "";
          const current = item.status === "current";
          const h = Math.max(62, subjectLines.length * 20 + (metaLine ? 19 : 0) + (current ? 18 : 0) + 4);
          items.push({ item, thumb, subjectLines, metaLine, current, h });
        }
        for (let r = 0; r < items.length; r += itemCols) {
          const line = items.slice(r, r + itemCols);
          const baseY = cy;
          line.forEach((entry, c) => {
            const id = `c${clipId++}`;
            parts.push({
              y: baseY,
              svg: (ox, oy) => {
                const x = ox + c * (itemW + itemGap);
                defs += `<clipPath id="${id}"><rect x="${x}" y="${oy}" width="46" height="62" rx="6"/></clipPath>`;
                const image = entry.thumb
                  ? `<image href="${entry.thumb}" x="${x}" y="${oy}" width="46" height="62" preserveAspectRatio="xMidYMid slice" clip-path="url(#${id})"/>`
                  : `<rect x="${x}" y="${oy}" width="46" height="62" rx="6" fill="rgba(255,255,255,0.06)"/>`;
                const tx = x + 58;
                const subjectColor = entry.current ? IMG.rose : IMG.ink;
                const subject = entry.subjectLines
                  .map((text, i) => `<text x="${tx}" y="${oy + 17 + i * 20}" font-size="15" font-weight="700" fill="${subjectColor}">${svgText(text)}</text>`)
                  .join("");
                const metaY = oy + 17 + entry.subjectLines.length * 20;
                const metaSvg = entry.metaLine ? `<text x="${tx}" y="${metaY}" font-size="13" fill="${IMG.muted}">${svgText(entry.metaLine)}</text>` : "";
                const currentSvg = entry.current
                  ? `<text x="${tx}" y="${metaY + (entry.metaLine ? 18 : 0)}" font-size="13" font-weight="700" fill="${IMG.rose}">En cours</text>`
                  : "";
                return `<g${entry.item.status === "done" ? ` opacity="0.55"` : ""}>${image}${subject}${metaSvg}${currentSvg}</g>`;
              }
            });
          });
          cy += Math.max(...line.map((entry) => entry.h)) + 12;
        }
      }
      cy += 4;
    }
    for (const [si, service] of services.entries()) {
      if (si > 0 || day.streams.length) {
        cy += 6;
      }
      const hours = `${planningHour(service.time)}${service.end ? ` - ${planningHour(service.end)}` : ""}`;
      const label = imageWrap(String(service.title || `Live #${service.service}`).replace(/^\S*\s*(?=Live)/u, ""), inner - 320, 15, 2);
      parts.push({
        y: cy + 24,
        svg: (ox, oy) => {
          const pill = imagePill(ox, oy - 18, "LIVE PRÉVU", "rgba(109,94,247,0.18)", "#b9b0ff");
          const hx = ox + pill.width + 14;
          return (
            `${pill.svg}<text x="${hx}" y="${oy}" font-size="22" font-weight="700" fill="#b9b0ff">${svgText(hours)}</text>` +
            label.map((text, i) => `<text x="${hx + hours.length * 13 + 18}" y="${oy - 1 + i * 19}" font-size="15" fill="${IMG.ink}">${svgText(text)}</text>`).join("")
          );
        }
      });
      cy += 24 + Math.max(1, label.length) * 19 + 6;
    }
    const hasContent = day.streams.length > 0 || services.length > 0;
    rows.push({ day, parts, hasContent, height: hasContent ? Math.max(84, cy + 32) : 54 });
  }
  let rowY = gridTop;
  for (const { day, parts, hasContent, height } of rows) {
    const stroke = day.isToday ? IMG.accent : hasContent && !day.isPast ? "rgba(69,224,210,0.45)" : IMG.line;
    const name = svgText(day.isToday ? "Aujourd'hui" : day.name);
    const nameColor = day.isToday ? IMG.accent : hasContent ? IMG.ink : IMG.muted;
    const label = hasContent
      ? `<text x="${pad + 22}" y="${rowY + 44}" font-size="23" font-weight="700" fill="${nameColor}">${name}</text>` +
        `<text x="${pad + 22}" y="${rowY + 68}" font-size="15" fill="${IMG.muted}">${svgText(day.short)}</text>`
      : `<text x="${pad + 22}" y="${rowY + 34}" font-size="18" font-weight="700" fill="${nameColor}">${name}<tspan dx="12" font-size="14" font-weight="400" fill="${IMG.muted}">${svgText(day.short)}</tspan></text>` +
        `<text x="${width - pad - 22}" y="${rowY + 33}" font-size="15" fill="${IMG.muted}" opacity="0.8" text-anchor="end">${svgText(day.emptyText)}</text>`;
    out.push(
      `<g${day.isPast ? ` opacity="0.62"` : ""}><rect x="${pad}" y="${rowY}" width="${width - pad * 2}" height="${height}" rx="16" fill="${hasContent ? IMG.panel : IMG.panelSoft}" stroke="${stroke}" stroke-width="${day.isToday ? 2 : 1}"${
        hasContent || day.isToday ? "" : ` stroke-dasharray="6 5"`
      }/>${label}${parts.map((part) => part.svg(contentX, rowY + 16 + part.y)).join("")}</g>`
    );
    rowY += height + rowGap;
  }
  const gridBottom = rowY - rowGap;

  // Pied
  const footY = gridBottom + 34;
  const updated = doc.receivedAt
    ? `Mis a jour le ${new Date(doc.receivedAt).toLocaleString("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: PLANNING_PARIS })}`
    : "";
  out.push(`<text x="${pad}" y="${footY}" font-size="15" fill="${IMG.muted}">${svgText(updated)}</text>`);
  if (doc.siteUrl) {
    out.push(`<text x="${width - pad}" y="${footY}" font-size="15" fill="${IMG.muted}" text-anchor="end">${svgText(`${doc.siteUrl.replace(/^https?:\/\//, "")}/planning`)}</text>`);
  }
  const height = footY + pad - 10;

  return `<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${IMG.font}">
<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#14112a"/><stop offset="0.45" stop-color="${IMG.bg}"/><stop offset="1" stop-color="#0c1512"/></linearGradient>${defs}</defs>
<rect width="${width}" height="${height}" fill="url(#bg)"/>
${out.join("\n")}
</svg>`;
}

async function renderPlanningImage(doc) {
  let sharp;
  try {
    sharp = require("sharp");
  } catch {
    throw new Error("La generation d'image n'est pas installee (module sharp) : redeploie le site.");
  }
  const svg = await buildPlanningSvg(doc);
  // Double resolution (density 144 = 2x) : Discord reduit puis agrandit l'image, a 1x le texte etait pixelise.
  return sharp(Buffer.from(svg), { density: 144 }).png({ compressionLevel: 9 }).toBuffer();
}

const planningImageThread = (url, threadId) => (threadId ? `${url}${url.includes("?") ? "&" : "?"}thread_id=${threadId}` : url);

// Efface la photo et les messages des streams postes par ce webhook (retrait ou changement de salon).
async function planningDeleteMessages(doc) {
  if (!doc.imageWebhookUrl) {
    return;
  }
  for (const id of [...(doc.imageDayIds || []), doc.imageMessageId].filter(Boolean)) {
    await planningImageCall(planningImageThread(`${doc.imageWebhookUrl}/messages/${id}`, doc.imageThreadId), "DELETE").catch(() => {});
  }
}

async function planningImageCall(url, method, payload, png) {
  let body;
  let headers = {};
  if (png) {
    body = new FormData();
    body.append("payload_json", JSON.stringify(payload));
    body.append("files[0]", new Blob([png], { type: "image/png" }), "programme.png");
  } else if (payload) {
    body = JSON.stringify(payload);
    headers = { "Content-Type": "application/json" };
  }
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20000) }).catch(() => null);
  const data = res ? await res.json().catch(() => null) : null;
  return { res, data };
}

function planningImageError(res, data) {
  if (!res) {
    return new Error("Discord ne repond pas.");
  }
  if (data?.code === 10015 || res.status === 401) {
    return new Error("Discord ne reconnait pas ce webhook : il a ete supprime ou son adresse est incomplete.");
  }
  return new Error(`Discord a refuse l'image (${res.status}${data?.message ? ` : ${data.message}` : ""}).`);
}

// Mention a la publication manuelle : "" (personne), "everyone", "here" ou l'id d'un role.
function planningImagePing(ping) {
  const value = String(ping || "").trim().replace(/^<@&(\d+)>$/, "$1").replace(/^@/, "");
  if (value === "everyone" || value === "here") {
    return { content: `@${value}`, allowed_mentions: { parse: ["everyone"] } };
  }
  if (/^\d{5,25}$/.test(value)) {
    return { content: `<@&${value}>`, allowed_mentions: { parse: [], roles: [value] } };
  }
  return { allowed_mentions: { parse: [] } };
}

// mode "new" : efface l'ancien message et en poste un nouveau (mention possible) ; "update" : modifie
// le message sur place sans notification (nouveau message s'il n'existe plus).
// Messages du programme de la semaine dans le salon (markdown Discord, 2000 caracteres par message) :
// un message par stream de la semaine (titre du jour, heure, jeux, etat, description, titres avec
// heure et 📌 organisation), dans l'ordre, puis le message de la photo (titre, phrase d'horaires,
// vacances, jours sans stream). Sans les titres masques sur Discord.
const PLANNING_TEXT_MAX = 2000;
const planningFit = (text, max = PLANNING_TEXT_MAX) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// Titre affiche tel quel dans Discord : le « * » (separateur jeu / accroche des titres rooky-tv)
// devient une espace, les autres caracteres de mise en forme sont echappes (sinon titre coupe en
// italique, barre, spoiler...).
const planningPlain = (text) => String(text || "")
  .replace(/\s*\*\s*/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .replace(/([\\_~`|>#[\]])/g, "\\$1");

function planningWeekMessages(program) {
  if (!program) {
    return { header: "## 📅 Programme de la semaine", days: [] };
  }
  const week = planningWeek(program);
  const header = ["## 📅 Programme de la semaine"];
  const schedule = String(program.scheduleText || "").replace(/\s+/g, " ").trim();
  if (schedule) {
    header.push(`-# ${schedule.slice(0, 300)}`);
  }
  if (week.vacation) {
    const [y, m, d] = week.vacation.until.split("-");
    header.push(`🌴 **En vacances** jusqu'au ${Number(d)}/${m}/${y}${week.vacation.message ? ` — ${week.vacation.message.slice(0, 200)}` : ""}`);
  }
  const empty = week.days.filter((day) => !day.streams.length).map((day) => day.name.toLowerCase());
  if (empty.length) {
    header.push(`-# Pas de stream : ${empty.join(", ")}`);
  }
  // Streams avec exactement les memes jeux (et la meme description) : un seul message, la liste
  // une fois, et en tete seulement les jours et les heures. Un stream annule ou reporte reste a part.
  const groups = [];
  const byKey = new Map();
  for (const day of week.days) {
    for (const stream of day.streams) {
      const items = (stream.items || []).filter(planningWebhookItem);
      const description = String(stream.description || "").replace(/\s+/g, " ").trim();
      const key = items.length && !stream.cancelled && !stream.postponed
        ? JSON.stringify([description, items.map((item) => [item.status === "planning", item.title || item.subject, item.category || ""])])
        : null;
      if (key && byKey.has(key)) {
        byKey.get(key).members.push({ day, stream });
        continue;
      }
      const group = { items, description, members: [{ day, stream }] };
      groups.push(group);
      if (key) {
        byKey.set(key, group);
      }
    }
  }
  const days = [];
  for (const { items, description, members } of groups) {
    const types = [...new Set(items.filter((item) => item.status !== "planning").map((item) => String(item.category || "").trim()).filter(Boolean))];
    const hour = (stream) => (stream.time ? planningHour(stream.time) : "heure à venir");
    const lines = [];
    if (members.length === 1) {
      const { day, stream } = members[0];
      const state = stream.cancelled ? "❌ *annulé*" : stream.postponed ? "⏩ *reporté*" : day.isPast ? "✅ *terminé*" : day.isToday ? "🔴 *aujourd'hui*" : "";
      lines.push(`### ${day.name} ${day.short} — ${hour(stream)}`);
      const info = [types.length ? `🎮 ${types.join(", ")}` : "", state].filter(Boolean).join(" · ");
      if (info) {
        lines.push(info);
      }
    } else {
      const names = [...new Set(members.map(({ day }) => day.name))];
      const joined = names.length > 1 ? `${names.slice(0, -1).join(", ")} et ${names[names.length - 1].toLowerCase()}` : names[0];
      lines.push(`### ${joined.charAt(0).toUpperCase()}${joined.slice(1).toLowerCase()} — même programme`);
      lines.push(
        `🗓️ ${members
          .map(({ day, stream }) => `**${day.name} ${day.short}** ${hour(stream)}${day.isPast ? " ✅" : day.isToday ? " 🔴" : ""}`)
          .join(" · ")}`
      );
      if (types.length) {
        lines.push(`🎮 ${types.join(", ")}`);
      }
    }
    if (description) {
      lines.push(`> ${planningPlain(description).slice(0, 600)}`);
    }
    // Heure de chaque titre : affichee seulement si elle est la meme pour tous les jours du groupe.
    const sameTimes = members.every(({ stream }) => {
      const other = (stream.items || []).filter(planningWebhookItem);
      return other.every((item, i) => (item.time || "") === (items[i]?.time || ""));
    });
    for (const item of items) {
      const icon = item.status === "planning" ? "📌 " : members.length > 1 ? "" : item.status === "current" ? "▶️ " : item.status === "done" ? "✅ " : "";
      const time = item.time && sameTimes ? `\`${planningHour(item.time)}\` ` : "";
      lines.push(`- ${time}${icon}${planningPlain(item.title || item.subject)}${item.category && item.status !== "planning" ? ` *(${planningPlain(item.category)})*` : ""}`);
    }
    days.push(planningFit(lines.join("\n")));
  }
  return { header: header.join("\n"), days: days.slice(0, 14) };
}

// mode "new" : nouveaux messages (mention possible sur le message de la photo), postes avant
// d'effacer les anciens (un envoi refuse ne laisse jamais le salon vide) ; "update" : modifie les
// messages sur place sans notification. Nombre de streams change ou message supprime a la main :
// la serie est reposte (sans mention) pour garder l'ordre (jours, puis photo en bas).
async function publishPlanningImage(doc, { mode = "update", ping = "", allowNew = true, photoOnly = true } = {}) {
  if (!doc.imageWebhookUrl) {
    throw new Error("Renseigne d'abord le webhook du salon.");
  }
  const png = await renderPlanningImage(doc);
  const { header, days } = planningWeekMessages(doc.program);
  const pingPart = mode === "new" ? planningImagePing(ping) : { allowed_mentions: { parse: [] } };
  const photo = {
    content: planningFit([pingPart.content || "", header].filter(Boolean).join("\n")),
    embeds: [{ color: 0x6d5ef7, image: { url: "attachment://programme.png" } }],
    attachments: [{ id: 0, filename: "programme.png" }]
  };
  const oldPhoto = doc.imageMessageId || "";
  const oldDays = Array.isArray(doc.imageDayIds) ? doc.imageDayIds.filter(Boolean) : [];
  let threadId = doc.imageThreadId || "";
  const messageUrl = (id, thread = threadId) => planningImageThread(`${doc.imageWebhookUrl}/messages/${id}`, thread);

  // Bouton lien « Aller voir le planning » sous la photo (webhook : ?with_components=true). Refuse par
  // Discord (formulaire invalide) : la photo part sans le bouton.
  const button = /^https?:\/\/\S+$/.test(doc.siteUrl || "")
    ? [{ type: 1, components: [{ type: 2, style: 5, label: "Aller voir le planning", url: `${doc.siteUrl}/planning` }] }]
    : null;
  const withComponents = (url) => `${url}${url.includes("?") ? "&" : "?"}with_components=true`;
  const photoCall = async (url, method, payload) => {
    if (button) {
      const first = await planningImageCall(withComponents(url), method, { ...payload, components: button }, png);
      const rejected = first.res && first.res.status === 400 && ![220001, 10003].includes(first.data?.code);
      if (!rejected) {
        return first;
      }
      console.error(`[planning] bouton refuse par Discord : ${first.data?.message || first.res.status}`);
    }
    return planningImageCall(url, method, { ...payload, components: [] }, png);
  };
  const textPayload = (content) => ({ content, embeds: [], allowed_mentions: { parse: [] } });

  // Mise a jour sur place : meme nombre de streams, tous les messages encore la.
  if (mode === "update" && oldPhoto && oldDays.length === days.length) {
    let intact = true;
    for (let i = 0; i < days.length && intact; i++) {
      const { res, data } = await planningImageCall(messageUrl(oldDays[i]), "PATCH", textPayload(days[i]));
      if (!res?.ok) {
        if (res && res.status === 404) {
          intact = false;
        } else {
          throw planningImageError(res, data);
        }
      }
    }
    if (intact) {
      const { res, data } = await photoCall(messageUrl(oldPhoto), "PATCH", { ...photo, allowed_mentions: { parse: [] } });
      if (res?.ok) {
        return { messageId: oldPhoto, dayIds: oldDays, threadId, edited: true };
      }
      if (!(res && res.status === 404)) {
        throw planningImageError(res, data);
      }
    }
  }

  // Pas modifiable sur place (nombre de streams change, ex. au passage de minuit) et nouvelle serie
  // pas permise maintenant : on attend (la republication de 08:00 la poste).
  // La photo, elle, est quand meme remplacee tout de suite (sur place, sans notification) : un stream
  // annule avant 08:00 se voit aussitot ; les messages des jours suivent a 08:00.
  if (!allowNew && oldPhoto) {
    if (!photoOnly) {
      return { deferred: true };
    }
    const { res } = await photoCall(messageUrl(oldPhoto), "PATCH", { ...photo, allowed_mentions: { parse: [] } });
    return { deferred: true, photoUpdated: !!res?.ok };
  }

  // Nouvelle serie : jours dans l'ordre, puis la photo ; salon forum : le 1er message ouvre le post.
  const base = `${doc.imageWebhookUrl}?wait=true`;
  const post = async (payload, withPng) => {
    const send = (url, body) => (withPng ? photoCall(url, "POST", body) : planningImageCall(url, "POST", body));
    let { res, data } = await send(planningImageThread(base, threadId), payload);
    // Salon forum : Discord exige un post (220001), ou le post connu a ete supprime (10003).
    if (res && !res.ok && (data?.code === 220001 || (threadId && data?.code === 10003))) {
      ({ res, data } = await send(base, { ...payload, thread_name: "Programme de la semaine" }));
      threadId = res?.ok && data?.channel_id ? String(data.channel_id) : "";
    }
    if (!res || !res.ok) {
      throw planningImageError(res, data);
    }
    return data?.id ? String(data.id) : "";
  };
  const previousThread = doc.imageThreadId || "";
  const dayIds = [];
  for (const content of days) {
    dayIds.push(await post(textPayload(content), false));
  }
  const messageId = await post({ ...photo, allowed_mentions: pingPart.allowed_mentions || { parse: [] } }, true);
  // Anciens messages retires une fois la nouvelle serie en place.
  for (const id of [...oldDays, oldPhoto].filter((id) => id && id !== messageId && !dayIds.includes(id))) {
    await planningImageCall(messageUrl(id, previousThread), "DELETE").catch(() => {});
  }
  return { messageId, dayIds, threadId, edited: false };
}

// Nom du webhook sur Discord : le renomme s'il porte un autre nom que celui choisi (vide = garder le
// sien). Renvoie le nom actuel.
async function planningEnsureWebhookName(url, wanted) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) }).catch(() => null);
  if (!res || !res.ok) {
    if (res && (res.status === 401 || res.status === 404)) {
      throw new Error("Discord ne reconnait pas ce webhook : il a ete supprime ou son adresse est incomplete.");
    }
    throw new Error(`Discord ne repond pas pour ce webhook${res ? ` (${res.status})` : ""}.`);
  }
  const info = await res.json().catch(() => ({}));
  const name = String(wanted || "").trim();
  if (!name || info.name === name) {
    return String(info.name || "");
  }
  const renamed = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(10000)
  }).catch(() => null);
  if (!renamed || !renamed.ok) {
    const data = renamed ? await renamed.json().catch(() => null) : null;
    throw new Error(`Discord a refuse de renommer le webhook${renamed ? ` (${renamed.status}${data?.message ? ` : ${data.message}` : ""})` : ""}.`);
  }
  return name;
}

// Une publication a la fois. mode "auto" : seulement si l'image a change (programme recu, nouveau jour).
let planningImageQueue = Promise.resolve();
function queuePlanningImage(mode = "auto", options = {}) {
  const run = planningImageQueue.catch(() => {}).then(async () => {
    const channel = planningSiteChannel();
    if (!channel) {
      return null;
    }
    const doc = readPlanning(channel);
    if (!doc.imageWebhookUrl) {
      return null;
    }
    try {
      // Nom du webhook remis a jour a chaque fois (renomme sur Discord si besoin).
      const webhookName = await planningEnsureWebhookName(doc.imageWebhookUrl, doc.imageWebhookName);
      // Un message garde le nom qu'il avait a sa publication : nom change -> nouveau message.
      const renamed = !!doc.imageMessageId && webhookName !== doc.imagePostedName;
      const key = planningImageKey(doc);
      if (mode === "auto" && doc.imageMessageId && doc.imageKey === key && !renamed) {
        if (webhookName !== doc.imageWebhookName) {
          writePlanning({ ...readPlanning(channel), imageWebhookName: webhookName });
        }
        return null;
      }
      const fresh = mode === "new" || renamed;
      // Mise a jour automatique avant 08:00 (Paris) : jamais de nouveau message dans le salon (pas de
      // republication a minuit) ; si elle ne peut pas se faire sur place, elle attend 08:00.
      const parisHour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).find((x) => x.type === "hour").value);
      const allowNew = mode !== "auto" || parisHour >= 8;
      // Photo deja remplacee pour ce contenu (mise a jour reportee a 08:00) : pas de nouvel envoi.
      const result = await publishPlanningImage(doc, { mode: fresh ? "new" : "update", ping: mode === "new" ? options.ping : "", allowNew, photoOnly: doc.imagePhotoKey !== key });
      if (result.deferred) {
        if (result.photoUpdated) {
          writePlanning({ ...readPlanning(channel), imagePhotoKey: key });
        }
        return null;
      }
      writePlanning({
        ...readPlanning(channel),
        imageWebhookName: webhookName,
        imagePostedName: webhookName,
        imageMessageId: result.messageId,
        imageDayIds: result.dayIds || [],
        imageThreadId: result.threadId,
        // Jaquette manquante : cle differente -> l'image est refaite au prochain passage automatique.
        imageKey: planningThumbsMissing ? `${key}|jaquettes` : key,
        imagePublishedAt: Date.now(),
        // Dernier nouveau message (pas une simple mise a jour) : republication de 08:00.
        ...(fresh ? { imageNewAt: Date.now() } : {}),
        imageError: ""
      });
      return result;
    } catch (error) {
      console.error(`[planning:${channel}] image : ${error.message}`);
      writePlanning({ ...readPlanning(channel), imageError: error.message });
      if (mode !== "auto") {
        throw error;
      }
      return null;
    }
  });
  planningImageQueue = run;
  return run;
}

// Anciens groupes locaux pas encore arrives sur rooky-tv : copie a importer a la main.
function renderModoGroupsCard(doc) {
  const sent = readJsonFile(MODO_GROUPS_SENT_FILE(), {});
  if (!fs.existsSync(MODO_GROUPS_FILE()) || (doc.syncKey && sent.site === modoSiteId(doc.syncKey) && sent.channel === doc.channel)) return "";
  return `
    <section class="card">
      <h2>Groupes locaux des tickets</h2>
      <p class="planning-hint">Les tickets sont maintenant sur rooky-tv. Tes groupes locaux y partent tout seuls des que ce site est relie (essai toutes les 10 minutes). Si ca ne marche pas : telecharge-les ici, puis importe le fichier sur rooky-tv, page Tickets &rarr; Groupes locaux.</p>
      <p style="margin:12px 0 0;"><a class="link-button secondary" href="/admin/groupes-tickets.json">Telecharger mes groupes</a></p>
    </section>`;
}

function renderPlanning(res, doc, flash, origin) {
  const messages = renderMessages(flash);
  const code = doc.channel && doc.syncKey ? `${origin}/api/planning/sync#${doc.syncKey}` : "";
  const received = doc.receivedAt
    ? new Date(doc.receivedAt).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short", timeZone: PLANNING_PARIS })
    : "";
  const today = planningToday();
  const lastDay = planningAddDays(today, 6);
  const upcoming = (doc.program?.days || []).filter((day) => day.date >= today && day.date <= lastDay);

  const content = `
    <style>
      .planning-steps { margin: 0; padding-left: 20px; color: var(--muted); line-height: 1.8; }
      .planning-steps strong { color: var(--ink); }
      .planning-code { display: flex; gap: 8px; }
      .planning-code input { font-family: ui-monospace, Consolas, monospace; font-size: 13px; }
      .planning-hint { font-size: 13px; color: var(--muted); margin: 0; }
      .planning-state { display: grid; gap: 6px; font-size: 14px; color: var(--muted); }
      .planning-state strong { color: var(--ink); }
      .planning-actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    </style>
    <header class="topbar">
      <div>
        <h1>Planning</h1>
        <p>Affiche le programme du stream de rooky-tv sur la page publique <a href="/planning" target="_blank" rel="noreferrer">/planning</a>.</p>
      </div>
    </header>
    ${messages}
    <section class="card">
      <h2>Comment ca marche</h2>
      <ol class="planning-steps">
        <li>Indique la <strong>chaine Twitch</strong> de ce site et enregistre.</li>
        <li>Copie le <strong>code de liaison</strong> ci-dessous.</li>
        <li>Sur <strong>rooky-tv</strong> : Programme &rarr; Programme sur Discord &rarr; <strong>Sites redirection</strong>, colle le code puis \u00ab Relier \u00bb.</li>
        <li>Le programme s'affiche sur <a href="/planning" target="_blank" rel="noreferrer">/planning</a> et se met a jour a chaque changement sur rooky-tv.</li>
      </ol>
    </section>
    ${renderModoGroupsCard(doc)}
    <form method="post" action="/admin/planning" class="card">
      <h2>Liaison</h2>
      <div class="form-grid">
        <label>
          <span>Chaine Twitch de ce site</span>
          <input type="text" name="channel" value="${escapeHtml(doc.channel)}" placeholder="ex : rooky" required />
        </label>
        ${
          code
            ? `<label>
                <span>Code de liaison (a coller dans rooky-tv, a garder pour toi)</span>
                <div class="planning-code">
                  <input type="text" id="planning-code" value="${escapeHtml(code)}" readonly />
                  <button type="button" class="secondary" id="planning-copy">Copier</button>
                </div>
              </label>`
            : ""
        }
        <div class="planning-actions">
          <button type="submit" name="action" value="save">Enregistrer</button>
          ${
            code
              ? `<button type="submit" name="action" value="newkey" class="secondary" onclick="return confirm('L\\'ancien code ne marchera plus : il faudra recoller le nouveau dans rooky-tv. Continuer ?')">Nouveau code</button>`
              : ""
          }
        </div>
      </div>
    </form>
    ${
      doc.channel
        ? `<form method="post" action="/admin/planning/image" class="card">
      <h2>Image sur Discord</h2>
      <p class="planning-hint" style="margin-bottom:14px;">Le programme de la semaine en image, publie par webhook dans un salon Discord. L'image <strong>suit le planning toute seule</strong> : a chaque changement sur rooky-tv (et chaque nouveau jour), le message est mis a jour sur place, sans notification.</p>
      <div class="form-grid">
        <label>
          <span>Webhook du salon ${doc.imageWebhookUrl ? "(enregistre ✔, vide = le garder)" : ""}</span>
          <input type="password" name="webhookUrl" autocomplete="off" placeholder="https://discord.com/api/webhooks/..." />
        </label>
        <label>
          <span>Nom du webhook sur Discord (vide = garder son nom actuel)</span>
          <input type="text" name="webhookName" value="${escapeHtml(doc.imageWebhookName)}" maxlength="80" placeholder="Nom du webhook" />
        </label>
        <label>
          <span>Mentionner quand tu cliques sur Republier (optionnel)</span>
          <input type="text" name="ping" placeholder="everyone, here ou ID d'un role" />
        </label>
        <div class="planning-actions">
          <button type="submit" name="action" value="save">${doc.imageWebhookUrl ? "Enregistrer" : "Enregistrer et publier"}</button>
          ${
            doc.imageWebhookUrl
              ? `<button type="submit" name="action" value="publish" class="secondary">Republier (nouveau message)</button>
                 <button type="submit" name="action" value="remove" class="danger" formnovalidate onclick="return confirm('Retirer le webhook et effacer l\\'image du salon ?')">Retirer</button>`
              : ""
          }
        </div>
        <div class="planning-state">
          <div>${
            doc.imageError
              ? `<span class="status-missing">Derniere publication en echec : ${escapeHtml(doc.imageError)}</span>`
              : doc.imagePublishedAt
                ? `<strong>Image a jour</strong> le ${escapeHtml(new Date(doc.imagePublishedAt).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short", timeZone: PLANNING_PARIS }))}`
                : "Pas encore publiee."
          }</div>
        </div>
        <details>
          <summary style="cursor:pointer;color:var(--muted);">Apercu de l'image</summary>
          <img src="/admin/planning/image.png?t=${Date.now()}" alt="Apercu du programme" loading="lazy" style="width:100%;margin-top:12px;border-radius:12px;border:1px solid var(--line);" />
        </details>
      </div>
    </form>`
        : ""
    }
    <section class="card">
      <h2>Etat</h2>
      <div class="planning-state">
        <div>${received ? `<strong>Dernier programme recu</strong> le ${escapeHtml(received)}` : "Aucun programme recu pour l'instant."}</div>
        ${
          upcoming.length
            ? `<div>${escapeHtml(
                `${upcoming.length} stream${upcoming.length > 1 ? "s" : ""} cette semaine : ${upcoming
                  .map((day) => `${planningDayParts(day.date).name} ${day.time ? planningHour(day.time) : ""}${day.cancelled ? " (annule)" : ""}`.trim())
                  .join(" \u00b7 ")}`
              )}</div>`
            : doc.receivedAt
              ? "<div>Aucun stream prevu dans les 7 prochains jours.</div>"
              : ""
        }
      </div>
    </section>
    <script>
      (function () {
        var button = document.getElementById("planning-copy");
        if (!button) return;
        button.addEventListener("click", function () {
          var input = document.getElementById("planning-code");
          input.select();
          var done = function () { button.textContent = "Copie !"; setTimeout(function () { button.textContent = "Copier"; }, 1500); };
          if (navigator.clipboard) navigator.clipboard.writeText(input.value).then(done, function () { document.execCommand("copy"); done(); });
          else { document.execCommand("copy"); done(); }
        });
      })();
    </script>
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Planning", content, { side: { who: "admin", active: "admin-planning" } }));
}

/* ------------------------------ Mon setup ------------------------------ */
// Le script PowerShell (setup/Mon-Setup-Twitch.ps1, telechargeable sur /setup/Mon-Setup-Twitch.ps1)
// detecte le materiel et donne un texte Markdown (le meme que pour le panneau Twitch) :
//   ## Ma configuration PC
//   - **Processeur:** [AMD Ryzen 7 5800X](https://www.amazon.fr/s?k=...)
// Ce texte est colle tel quel dans /admin/setup, garde brut dans setup.json et relu a l'affichage.

function readSetup() {
  const saved = readJsonFile(SETUP_FILE(), {});
  return {
    text: String(saved?.text || ""),
    title: String(saved?.title || ""),
    intro: String(saved?.intro || ""),
    updatedAt: Number(saved?.updatedAt) || 0
  };
}

function writeSetup(setup) {
  fs.mkdirSync(spaceDir(), { recursive: true });
  fs.writeFileSync(SETUP_FILE(), `${JSON.stringify(setup, null, 2)}\n`, "utf8");
}

const setupNorm = (value) => String(value || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");

// Le script ecrit sans accents : on remet ceux des intitules connus.
const SETUP_LABELS = {
  cartemere: "Carte mère",
  ecran: "Écran",
  entreeaudioaverifier: "Entrée audio",
  sortieaudioaverifier: "Sortie audio",
  boitier: "Boîtier",
  maconfigurationpc: "Ma configuration PC",
  mesperipheriquesstreaming: "Mes périphériques & streaming"
};
const setupLabel = (value) => SETUP_LABELS[setupNorm(value)] || value;

const SETUP_ICONS = {
  processeur: "🧠", cartegraphique: "🎮", cartemere: "🧩", ram: "⚡", stockage: "💾",
  alimentation: "🔌", boitier: "📦", refroidissement: "❄️", ecran: "🖥️",
  webcam: "📷", microphone: "🎙️", casque: "🎧", souris: "🖱️", clavier: "⌨️",
  manette: "🕹️", streamdeck: "🎛️", cartecapture: "📼", entreeaudioaverifier: "🎚️",
  sortieaudioaverifier: "🔊", enceintes: "🔊", lumiere: "💡", eclairage: "💡", chaise: "🪑", bureau: "🪑"
};

function setupLink(value) {
  try {
    const url = new URL(String(value || "").trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

function setupShop(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (/(^|\.)amazon\.|^amzn\./.test(host)) return "Amazon";
    if (/(^|\.)ldlc\./.test(host)) return "LDLC";
    return host;
  } catch {
    return "";
  }
}

// Texte colle -> { sections: [{ title, items: [{ cat, name, qty, url }] }], note, count }.
function parseSetupText(text) {
  const sections = [];
  let current = null;
  let note = "";
  let count = 0;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      current = { title: heading[1].replace(/\*\*/g, "").trim().slice(0, 80), items: [] };
      sections.push(current);
      continue;
    }
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    if (!bullet) {
      // Mention Amazon Partenaires (ajoutee par le script avec un identifiant) : affichee en bas.
      if (/partenaire|affili/i.test(line)) note = line.slice(0, 300);
      continue;
    }
    let rest = bullet[1].trim();
    let cat = "";
    const bold = rest.match(/^\*\*(.+?)\*\*\s*(.*)$/);
    const plain = !bold && rest.match(/^([^:[\]]{1,40}):\s*(.+)$/);
    if (bold) {
      cat = bold[1].replace(/:\s*$/, "").trim();
      rest = bold[2].replace(/^:\s*/, "").trim();
    } else if (plain) {
      cat = plain[1].trim();
      rest = plain[2].trim();
    }
    let name = rest;
    let url = "";
    const link = rest.match(/^\[(.+)\]\((\S+)\)$/);
    if (link) {
      name = link[1];
      url = setupLink(link[2]);
    }
    let qty = 1;
    const times = name.match(/\s*\(x(\d{1,3})\)\s*$/i);
    if (times) {
      qty = Math.max(1, Number(times[1]));
      name = name.slice(0, times.index);
    }
    name = name.trim().slice(0, 160);
    if (!name) continue;
    if (!current) {
      current = { title: "Mon setup", items: [] };
      sections.push(current);
    }
    current.items.push({ cat: cat.slice(0, 60), name, qty, url });
    if (++count >= 200) break;
  }
  return { sections: sections.filter((s) => s.items.length), note, count };
}

function renderSetupItem(item) {
  const icon = SETUP_ICONS[setupNorm(item.cat)] || "🔧";
  const shop = item.url ? setupShop(item.url) : "";
  return `
    <article class="su-item">
      <div class="su-ico" aria-hidden="true">${icon}</div>
      <div class="su-body">
        ${item.cat ? `<div class="su-cat">${escapeHtml(setupLabel(item.cat))}</div>` : ""}
        <div class="su-name">${escapeHtml(item.name)}${item.qty > 1 ? ` <span class="su-qty">x${item.qty}</span>` : ""}</div>
      </div>
      ${
        item.url
          ? `<a class="su-shop" href="${escapeHtml(item.url)}" target="_blank" rel="sponsored noopener noreferrer">${escapeHtml(shop || "Voir")} <span aria-hidden="true">↗</span></a>`
          : ""
      }
    </article>`;
}

const SETUP_CSS = `
  .su { max-width: 880px; margin: 48px auto 24px; display: grid; gap: 22px; }
  .su-hero { position: relative; overflow: hidden; text-align: center; padding: 36px 28px; border-radius: 28px; border: 1px solid var(--line); background: rgba(22, 25, 34, 0.92); box-shadow: 0 24px 50px rgba(0, 0, 0, 0.45); }
  .su-hero h1 { position: relative; margin: 0 0 8px; font-size: clamp(1.6rem, 4vw, 2.2rem); }
  .su-hero p { position: relative; margin: 0 auto; max-width: 560px; color: var(--muted); line-height: 1.5; white-space: pre-line; }
  .su-stats { position: relative; display: flex; justify-content: center; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  .su-stats span { padding: 6px 12px; border-radius: 999px; background: rgba(255, 255, 255, 0.05); border: 1px solid var(--line); font-size: 13px; color: var(--muted); }
  .su-section { padding: 22px; border-radius: 22px; border: 1px solid var(--line); background: rgba(22, 25, 34, 0.9); }
  .su-section h2 { display: flex; align-items: center; gap: 10px; margin: 0 0 16px; font-size: 1.15rem; }
  .su-section h2 small { margin-left: auto; font-size: 13px; font-weight: 600; color: var(--muted); }
  .su-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
  .su-item { display: flex; align-items: center; gap: 12px; padding: 14px; border-radius: 16px; border: 1px solid var(--line); background: rgba(255, 255, 255, 0.025); transition: border-color .15s ease, transform .15s ease; }
  .su-item:hover { border-color: rgba(109, 94, 247, 0.55); transform: translateY(-2px); }
  .su-ico { flex: 0 0 44px; height: 44px; display: grid; place-items: center; border-radius: 12px; background: rgba(109, 94, 247, 0.16); font-size: 22px; }
  .su-body { min-width: 0; flex: 1; }
  .su-cat { font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: #b6acff; }
  .su-name { margin-top: 2px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
  .su-qty { display: inline-block; margin-left: 4px; padding: 1px 7px; border-radius: 999px; background: rgba(61, 220, 132, 0.15); color: var(--success); font-size: 12px; }
  .su-shop { flex: 0 0 auto; padding: 8px 12px; border-radius: 10px; background: var(--accent); color: #fff; font-size: 13px; font-weight: 700; text-decoration: none; }
  .su-shop:hover { background: var(--accent-dark); }
  .su-note { text-align: center; font-size: 12px; color: var(--muted); margin: 0; }
  .su-empty { text-align: center; color: var(--muted); }
  @media (max-width: 560px) { .su { margin-top: 24px; } .su-section { padding: 16px; } .su-grid { grid-template-columns: 1fr; } }
`;

// Une ligne de chat (Twitch : 500 caracteres max) : "🖥️ Ma configuration PC : Processeur X · RAM Y | 🎙️ ... → site/setup".
// Trop long : les derniers elements sont retires (« … ») ; le lien vers /setup reste toujours.
function setupChatLine(setup, origin, max = 450) {
  const parsed = parseSetupText(setup.text);
  const link = `${origin.replace(/^https?:\/\//, "")}/setup`;
  if (!parsed.count) return `Le setup n'est pas encore en ligne.`;
  const sectionIcon = (title) => (/configuration|pc|config/i.test(title) ? "🖥️" : /peripher|stream/i.test(title) ? "🎙️" : "🧰");
  const clean = (value) => String(value).replace(/\s+/g, " ").trim();
  const sections = parsed.sections.map((section) => ({
    head: `${sectionIcon(section.title)} ${clean(setupLabel(section.title))} : `,
    items: section.items.map((item) => clean(`${item.cat ? `${setupLabel(item.cat)} ` : ""}${item.name}${item.qty > 1 ? ` x${item.qty}` : ""}`))
  }));
  const tail = ` → ${link}`;
  const build = (cut) => {
    const parts = sections.filter((s) => s.items.length).map((s) => s.head + s.items.join(" · "));
    return parts.join(" | ") + (cut ? " …" : "") + tail;
  };
  let line = build(false);
  let cut = false;
  // Retire un element a la fois, en partant de la fin, jusqu'a tenir dans la limite.
  while (line.length > max && sections.some((s) => s.items.length)) {
    const last = [...sections].reverse().find((s) => s.items.length);
    last.items.pop();
    cut = true;
    line = build(cut);
  }
  return line.length > max ? `Mon setup complet : ${link}` : line;
}

function renderSetupSections(parsed) {
  return parsed.sections
    .map((section) => {
      const icon = /configuration|pc|config/i.test(section.title) ? "🖥️" : /peripher|stream/i.test(section.title) ? "🎙️" : "🧰";
      return `
      <section class="su-section">
        <h2><span aria-hidden="true">${icon}</span>${escapeHtml(setupLabel(section.title))}<small>${section.items.length} élément${section.items.length > 1 ? "s" : ""}</small></h2>
        <div class="su-grid">${section.items.map(renderSetupItem).join("")}</div>
      </section>`;
    })
    .join("");
}

function renderPublicSetup(res, setup, origin) {
  const siteConfig = getSiteConfig();
  const parsed = parseSetupText(setup.text);
  const updated = setup.updatedAt
    ? new Date(setup.updatedAt).toLocaleDateString("fr-FR", { dateStyle: "long", timeZone: PLANNING_PARIS })
    : "";
  const title = setup.title || `Le setup de ${siteConfig.title}`;
  const content = `
    <style>${SETUP_CSS}</style>
    <main class="su">
      <header class="su-hero">
        <div class="hero-glow" aria-hidden="true"></div>
        ${siteConfig.logoUrl ? `<img class="profile-logo" src="${escapeHtml(siteConfig.logoUrl)}" alt="" />` : ""}
        <span class="hero-badge">Mon setup</span>
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(setup.intro || "Le matériel que j'utilise pour jouer et streamer.")}</p>
        ${
          parsed.count
            ? `<div class="su-stats"><span>${parsed.count} élément${parsed.count > 1 ? "s" : ""}</span>${updated ? `<span>Mis à jour le ${escapeHtml(updated)}</span>` : ""}</div>`
            : ""
        }
      </header>
      ${parsed.count ? renderSetupSections(parsed) : `<section class="su-section su-empty">Le setup n'est pas encore en ligne.</section>`}
      ${parsed.note ? `<p class="su-note">${escapeHtml(parsed.note)}</p>` : ""}
      <a href="/" class="link-button secondary back-home-link">Retour à l'accueil</a>
    </main>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage(title, content, {
    // /config affiche la meme page : l'adresse de reference est /setup.
    seo: parsed.count
      ? { url: `${origin}/setup`, description: setup.intro || `${title} : le matériel utilisé pour jouer et streamer.` }
      : null
  }));
}

// Script servi : setup/Mon-Setup-Twitch.ps1, copie exacte (octet pour octet, fins de ligne LF imposees par
// .gitattributes) du script de reference publie dans le depot public rooky0604/mon-setup-twitch, avec son
// empreinte SHA-256, ses versions (tags + releases) et une verification GitHub Actions. Le meme fichier
// sur tous les sites : l'adresse du site n'y est pas ecrite (la ligne PowerShell la donne en $SiteUrl,
// sinon le script la lit dans la marque de telechargement de Windows). Le workflow verify-setup-script.yml
// de ce depot verifie que la copie a la meme empreinte que le depot public.
const SETUP_GITHUB_REPO = process.env.SETUP_GITHUB_REPO || "rooky0604/mon-setup-twitch";
const SETUP_GITHUB_REPO_URL = `https://github.com/${SETUP_GITHUB_REPO}`;
const SETUP_GITHUB_HASH_URL = `https://raw.githubusercontent.com/${SETUP_GITHUB_REPO}/main/Mon-Setup-Twitch.ps1.sha256`;
const SETUP_GITHUB_HASH_PAGE_URL = `${SETUP_GITHUB_REPO_URL}/blob/main/Mon-Setup-Twitch.ps1.sha256`;
const SETUP_GITHUB_SCRIPT_PAGE_URL = `${SETUP_GITHUB_REPO_URL}/blob/main/Mon-Setup-Twitch.ps1`;
const SETUP_GITHUB_ACTIONS_URL = `${SETUP_GITHUB_REPO_URL}/actions/workflows/verify.yml`;
const SETUP_GITHUB_RELEASES_URL = `${SETUP_GITHUB_REPO_URL}/releases`;
const SETUP_GITHUB_COMMITS_URL = `${SETUP_GITHUB_REPO_URL}/commits/main`;

function setupScriptBody() {
  try { return fs.readFileSync(SETUP_SCRIPT_FILE); } catch { return null; }
}

// Empreinte publiee dans le depot public (gardee 10 min ; un echec est retente au bout d'1 min).
let setupGithubHashCache = { at: 0, hash: "", error: "" };
async function setupGithubHash() {
  const age = Date.now() - setupGithubHashCache.at;
  if (age < (setupGithubHashCache.hash ? 10 * 60_000 : 60_000)) return setupGithubHashCache;
  try {
    const response = await fetch(SETUP_GITHUB_HASH_URL, { signal: AbortSignal.timeout(8000), headers: { "Cache-Control": "no-cache" } });
    if (!response.ok) throw new Error(`GitHub a repondu ${response.status}`);
    const hash = (String(await response.text()).trim().split(/\s+/)[0] || "").toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(hash)) throw new Error("fichier .sha256 illisible");
    setupGithubHashCache = { at: Date.now(), hash, error: "" };
  } catch (error) {
    setupGithubHashCache = { at: Date.now(), hash: "", error: error.message };
  }
  return setupGithubHashCache;
}

// Tout ce qu'il faut pour verifier / lancer le script : empreinte du fichier servi, version, ligne PowerShell.
function setupScriptInfo(origin, github = {}) {
  const body = setupScriptBody();
  const hash = body ? crypto.createHash("sha256").update(body).digest("hex").toUpperCase() : "";
  const version = body ? (String(body).match(/^\$SetupVersion = '([^']+)'/m) || [])[1] || "" : "";
  const scriptUrl = `${origin}/setup/Mon-Setup-Twitch.ps1`;
  // ?run : servi en texte (pas en piece jointe) pour que irm le rende tel quel. La ligne lit l'empreinte
  // directement dans le depot public (pas sur ce site), la compare au script recu et ne le lance que si
  // elles sont identiques ; le script demande ensuite de valider l'operation.
  const command =
    `$SiteUrl = '${origin}'; $s = irm "${scriptUrl}?run"; $ref = ("$(irm '${SETUP_GITHUB_HASH_URL}')".Trim() -split '\\s+')[0]; ` +
    `if ($ref -and (Get-FileHash -InputStream ([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($s)))).Hash -eq $ref) { $SetupVerified = 'OK : empreinte identique a GitHub'; iex $s } ` +
    `else { Write-Host 'Empreinte differente de GitHub : script NON lance.' -ForegroundColor Red }`;
  const checkCommand = `Get-FileHash "$env:USERPROFILE\\Downloads\\Mon-Setup-Twitch.ps1" -Algorithm SHA256`;
  return { hash, version, command, checkCommand, github, same: Boolean(hash && github.hash && hash === github.hash) };
}

const SETUP_VERIFY_CSS = `
  .sa-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .sa-code { display: flex; gap: 8px; margin-top: 12px; }
  .sa-code input { font-family: ui-monospace, Consolas, monospace; font-size: 13px; min-width: 0; }
  .sa-hint { margin: 0; font-size: 13px; color: var(--muted); line-height: 1.55; }
  .sa-hint strong { color: var(--ink); }
  .sa-run { margin-top: 12px; padding: 14px; border-radius: 14px; border: 1px solid rgba(109, 94, 247, 0.45); background: rgba(109, 94, 247, 0.08); }
  .sa-run .sa-code { margin-top: 10px; }
  .sa-list { margin: 8px 0 0; padding-left: 20px; font-size: 13px; color: var(--muted); line-height: 1.7; }
  .sa-list strong { color: var(--ink); }
  .sa-state { margin: 10px 0 0; padding: 10px 12px; border-radius: 10px; font-size: 13px; line-height: 1.5; }
  .sa-state.ok { background: rgba(61, 220, 132, 0.12); color: var(--success); }
  .sa-state.ko { background: rgba(240, 85, 95, 0.12); color: #ff8a92; }
  .sa-state code { overflow-wrap: anywhere; }
  .sa-links { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .sa-links a { padding: 7px 12px; border-radius: 999px; border: 1px solid var(--line); background: rgba(255, 255, 255, 0.04); color: var(--ink); font-size: 13px; text-decoration: none; }
  .sa-links a:hover { border-color: var(--accent); }
`;

const SETUP_COPY_SCRIPT = `
    <script>
      (function () {
        document.querySelectorAll("[data-copy]").forEach(function (button) {
          button.addEventListener("click", function () {
            var input = document.getElementById(button.getAttribute("data-copy"));
            input.select();
            var label = button.getAttribute("data-label") || button.textContent;
            button.setAttribute("data-label", label);
            var done = function () { button.textContent = "Copié !"; setTimeout(function () { button.textContent = label; }, 1500); };
            if (navigator.clipboard) navigator.clipboard.writeText(input.value).then(done, function () { document.execCommand("copy"); done(); });
            else { document.execCommand("copy"); done(); }
          });
        });
      })();
    </script>`;

function renderSetupRunBlock(info) {
  return `<div class="sa-run">
        <p class="sa-hint"><strong>▶️ Pour exécuter le script</strong> : ouvre <strong>PowerShell</strong> (touche Windows, tape « PowerShell », Entrée), colle cette ligne (clic droit) puis appuie sur <strong>Entrée</strong>.</p>
        <div class="sa-code">
          <input type="text" id="sa-command" value="${escapeHtml(info.command)}" readonly />
          <button type="button" data-copy="sa-command">Copier</button>
        </div>
        <ul class="sa-list">
          <li>Elle télécharge le script et lit son empreinte SHA-256 <strong>directement dans le dépôt public GitHub</strong> (pas sur ce site).</li>
          <li>Empreintes identiques : le script démarre. Différentes : <strong>« script NON lancé »</strong>, rien n'est exécuté.</li>
          <li>Le script affiche ensuite « Vérification GitHub : OK », le lien du dépôt, la liste de ce qu'il va faire, et attend ta validation (<strong>O</strong>) ; toute autre réponse annule sans rien faire.</li>
          <li>Il lit seulement les infos du matériel et crée une page sur ton Bureau : il n'envoie rien, n'installe rien et ne change aucun réglage.</li>
        </ul>
      </div>`;
}

function renderSetupHashBlock(info) {
  if (!info.hash) return "";
  const github = info.github || {};
  const state = info.same
    ? `<p class="sa-state ok">✅ <strong>Identique au dépôt public GitHub</strong> : le script de ce site est exactement celui publié et vérifié dans <a href="${SETUP_GITHUB_REPO_URL}" target="_blank" rel="noreferrer">${escapeHtml(SETUP_GITHUB_REPO)}</a>.</p>`
    : github.hash
      ? `<p class="sa-state ko">⚠️ <strong>Différent du dépôt public</strong> (GitHub : <code>${escapeHtml(github.hash)}</code>). Juste après une mise à jour, GitHub peut mettre quelques minutes à suivre ; sinon, ne lance pas le script.</p>`
      : `<p class="sa-state ko">⚠️ GitHub injoignable pour l'instant (${escapeHtml(github.error || "inconnu")}) : compare toi-même avec le fichier du dépôt.</p>`;
  return `<div class="sa-run sa-hash">
        <p class="sa-hint"><strong>🔒 Sécurité GitHub</strong> : le script est le même sur tous les sites. Son code, son empreinte et l'historique de chaque version sont dans le <a href="${SETUP_GITHUB_REPO_URL}" target="_blank" rel="noreferrer">dépôt public ${escapeHtml(SETUP_GITHUB_REPO)}</a> ; une <a href="${SETUP_GITHUB_ACTIONS_URL}" target="_blank" rel="noreferrer">vérification GitHub Actions</a> contrôle à chaque modification que l'empreinte correspond bien au script.</p>
        <p class="sa-hint" style="margin-top:10px;">Empreinte SHA-256 du script servi par ce site${info.version ? ` (version <strong>${escapeHtml(info.version)}</strong>)` : ""} :</p>
        <div class="sa-code">
          <input type="text" id="sa-hash" value="${info.hash}" readonly />
          <button type="button" class="secondary" data-copy="sa-hash">Copier</button>
        </div>
        ${state}
        <p class="sa-hint" style="margin-top:10px;">Script téléchargé à la main ? Il compare lui-même son empreinte au dépôt au lancement. Pour vérifier toi-même, colle cette ligne dans PowerShell : la valeur <strong>Hash</strong> doit être identique à celle du <a href="${SETUP_GITHUB_HASH_PAGE_URL}" target="_blank" rel="noreferrer">fichier .sha256 du dépôt</a>.</p>
        <div class="sa-code">
          <input type="text" id="sa-check" value="${escapeHtml(info.checkCommand)}" readonly />
          <button type="button" class="secondary" data-copy="sa-check">Copier</button>
        </div>
        <div class="sa-links">
          <a href="${SETUP_GITHUB_REPO_URL}" target="_blank" rel="noreferrer">📦 Dépôt public</a>
          <a href="${SETUP_GITHUB_SCRIPT_PAGE_URL}" target="_blank" rel="noreferrer">📄 Code du script</a>
          <a href="${SETUP_GITHUB_HASH_PAGE_URL}" target="_blank" rel="noreferrer">🔑 Empreinte (.sha256)</a>
          <a href="${SETUP_GITHUB_RELEASES_URL}" target="_blank" rel="noreferrer">🏷️ Versions</a>
          <a href="${SETUP_GITHUB_COMMITS_URL}" target="_blank" rel="noreferrer">🕓 Historique</a>
          <a href="${SETUP_GITHUB_ACTIONS_URL}" target="_blank" rel="noreferrer">✅ Vérifications</a>
        </div>
      </div>`;
}

// Page publique : ce que fait le script, son empreinte comparee au depot public, comment le lancer et le
// verifier soi-meme. Le script affiche son adresse ($SiteUrl/setup/verification) au lancement.
function renderSetupVerification(res, origin, github) {
  const siteConfig = getSiteConfig();
  const info = setupScriptInfo(origin, github);
  const content = `
    <style>${SETUP_CSS}${SETUP_VERIFY_CSS}
      .sv-card { padding: 22px; border-radius: 22px; border: 1px solid var(--line); background: rgba(22, 25, 34, 0.9); }
      .sv-card h2 { margin: 0 0 12px; font-size: 1.15rem; }
      .sv-card ol, .sv-card > ul { margin: 0; padding-left: 20px; color: var(--muted); line-height: 1.8; }
      .sv-card li strong { color: var(--ink); }
      .sv-card .sa-run { margin-top: 0; }
      .sv-card .sa-run + .sa-run { margin-top: 12px; }
    </style>
    <main class="su">
      <header class="su-hero">
        <div class="hero-glow" aria-hidden="true"></div>
        ${siteConfig.logoUrl ? `<img class="profile-logo" src="${escapeHtml(siteConfig.logoUrl)}" alt="" />` : ""}
        <span class="hero-badge">Sécurité</span>
        <h1>🔒 Vérifier le script Mon setup</h1>
        <p>Le script qui détecte le matériel est public : son code, son empreinte SHA-256 et l'historique de chaque version sont sur GitHub. Tu peux vérifier que le fichier de ce site est exactement le même avant de le lancer.</p>
        ${
          info.hash
            ? `<div class="su-stats">${info.version ? `<span>Version ${escapeHtml(info.version)}</span>` : ""}<span>${info.same ? "✅ Identique au dépôt public" : "⚠️ À vérifier"}</span></div>`
            : ""
        }
      </header>
      <section class="sv-card">
        <h2>Ce que fait le script</h2>
        <ol>
          <li>Il vérifie son <strong>empreinte</strong> auprès du dépôt public GitHub et affiche le résultat.</li>
          <li>Il explique ce qu'il va faire et <strong>demande de valider l'opération</strong> (taper O) ; toute autre réponse annule sans rien faire.</li>
          <li>Il lit les informations du matériel du PC (processeur, carte graphique, carte mère, RAM, disques, écrans, périphériques USB, VoiceMeeter).</li>
          <li>Il crée la page <strong>Mon-Setup-Twitch.html</strong> sur le Bureau et l'ouvre.</li>
        </ol>
        <p class="sa-hint" style="margin-top:10px;">Il <strong>n'envoie rien</strong> sur Internet (seule l'empreinte du dépôt est lue), <strong>n'installe rien</strong> et <strong>ne modifie aucun réglage</strong>.</p>
      </section>
      <section class="sv-card">
        <h2>Empreinte et traçabilité</h2>
        ${renderSetupHashBlock(info) || `<p class="sa-hint">Script indisponible sur ce site pour l'instant.</p>`}
      </section>
      ${
        info.hash
          ? `<section class="sv-card">
        <h2>Lancer le script</h2>
        ${renderSetupRunBlock(info)}
        <div class="sa-row" style="margin-top:14px;">
          <a class="link-button secondary" href="/setup/Mon-Setup-Twitch.ps1" download>⬇️ Télécharger le script</a>
        </div>
      </section>`
          : ""
      }
      <a href="/setup" class="link-button secondary back-home-link">Retour au setup</a>
    </main>
    ${SETUP_COPY_SCRIPT}`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage(`Vérifier le script - ${siteConfig.title}`, content));
}

function renderAdminSetup(res, setup, flash, origin, github = {}) {
  const parsed = parseSetupText(setup.text);
  const info = setupScriptInfo(origin, github);
  const content = `
    <style>
      ${SETUP_CSS}
      ${SETUP_VERIFY_CSS}
      .sa-steps { margin: 0; padding-left: 20px; color: var(--muted); line-height: 1.9; }
      .sa-steps strong { color: var(--ink); }
      .sa-text { width: 100%; min-height: 260px; padding: 12px 14px; border-radius: 12px; border: 1px solid var(--line); background: rgba(255, 255, 255, 0.04); color: var(--ink); font: 13px/1.5 ui-monospace, Consolas, monospace; resize: vertical; }
      .sa-preview .su { margin: 0; max-width: none; }
      .sa-check { display: inline-flex; align-items: center; gap: 6px; font-size: 14px; color: var(--muted); cursor: pointer; }
      .sa-check input { width: auto; accent-color: var(--accent); }
    </style>
    <header class="topbar">
      <div>
        <h1>Mon setup</h1>
        <p>Ton matériel détecté par le script, affiché sur la page publique <a href="/setup" target="_blank" rel="noreferrer">/setup</a>. Page de vérification publique : <a href="/setup/verification" target="_blank" rel="noreferrer">/setup/verification</a>.</p>
      </div>
    </header>
    ${renderMessages(flash)}
    <section class="card">
      <h2>1. Détecter ton matériel</h2>
      <ol class="sa-steps">
        <li><strong>Lance le script</strong> sur ton PC de stream avec la ligne PowerShell ci-dessous (ou télécharge-le puis clic droit &rarr; <strong>Exécuter avec PowerShell</strong>).</li>
        <li>Le script vérifie son empreinte dans le dépôt public GitHub, t'explique ce qu'il va faire et te demande de <strong>valider l'opération</strong> : tape <strong>O</strong> puis Entrée.</li>
        <li>Une page s'ouvre avec ton matériel : décoche ce qui ne sert pas, choisis Amazon ou LDLC, ajoute ton identifiant Amazon Partenaires si tu en as un.</li>
        <li>Clique <strong>« Copier et ouvrir mon site »</strong> (ou « Copier le résultat ») puis colle le texte ci-dessous.</li>
      </ol>
      <div class="sa-row" style="margin-top:14px;">
        <a class="link-button" href="/setup/Mon-Setup-Twitch.ps1" download>⬇️ Télécharger le script</a>
      </div>
      ${renderSetupRunBlock(info)}
      ${renderSetupHashBlock(info)}
      <div class="sa-row" style="margin-top:14px;">
        <a class="link-button secondary" href="/setup" target="_blank" rel="noreferrer">Voir la page publique</a>
        <a class="link-button secondary" href="/setup/verification" target="_blank" rel="noreferrer">🔒 Page de vérification</a>
      </div>
    </section>
    <form method="post" action="/admin/setup" class="card">
      <h2>2. Coller le résultat</h2>
      <div class="form-grid">
        <label>
          <span>Titre de la page (vide = « Le setup de ${escapeHtml(getSiteConfig().title)} »)</span>
          <input type="text" name="title" value="${escapeHtml(setup.title)}" maxlength="80" />
        </label>
        <label>
          <span>Petit texte sous le titre (facultatif)</span>
          <input type="text" name="intro" value="${escapeHtml(setup.intro)}" maxlength="500" placeholder="Le matériel que j'utilise pour jouer et streamer." />
        </label>
        <label>
          <span>Résultat du script</span>
          <textarea class="sa-text" id="sa-text" name="text" placeholder="## Ma configuration PC&#10;&#10;- **Processeur:** [AMD Ryzen 7 5800X](https://www.amazon.fr/s?k=...)&#10;...">${escapeHtml(setup.text)}</textarea>
        </label>
        <p class="sa-hint">${parsed.count ? `${parsed.count} composant${parsed.count > 1 ? "s" : ""} en ligne.` : "Rien en ligne pour l'instant."} Tu peux aussi retoucher le texte à la main : une ligne <code>- **Catégorie:** [Modèle](lien)</code> par composant, <code>## Titre</code> pour une nouvelle partie.</p>
        <div class="sa-row">
          <button type="submit" name="action" value="save">Enregistrer</button>
          <button type="button" class="secondary" id="sa-panel-copy">📋 Copier pour le panneau Twitch</button>
          <label class="sa-check"><input type="checkbox" id="sa-panel-links" checked /> Avec les liens</label>
          ${setup.text ? `<button type="submit" name="action" value="clear" class="danger" onclick="return confirm('Effacer le setup de la page publique ?')">Effacer</button>` : ""}
        </div>
        <p class="sa-hint">Panneau Twitch : sur ta chaîne, <strong>À propos</strong> &rarr; <strong>Modifier les panneaux</strong> &rarr; ajoute un panneau, colle le texte dans <strong>Description</strong> (titres, gras et liens s'affichent). <span id="sa-text-count"></span></p>
      </div>
    </form>
    <section class="card">
      <h2>3. Commande Twitch !config</h2>
      <p class="sa-hint"><strong>Le plus simple : la commande envoie juste le lien.</strong> <a href="/config" target="_blank" rel="noreferrer">${escapeHtml(`${origin.replace(/^https?:\/\//, "")}/config`)}</a> ouvre ta page setup, toujours à jour. Marche avec n'importe quel bot (texte fixe).</p>
      <div class="sa-code">
        <input type="text" id="sa-cmd-link" value="${escapeHtml(`!commands add !config 🖥️ Ma config : ${origin}/config`)}" readonly />
        <button type="button" class="secondary" data-copy="sa-cmd-link">Copier</button>
      </div>
      <p class="sa-hint" style="margin-top:6px;"><strong>Bot rooky-tv</strong> : sur rooky-tv, <strong>Bandeau OBS &rarr; onglet Annonces chat &rarr; Commandes personnalisées</strong> &rarr; « + », déclencheur <code>!config</code>, réponse <code>${escapeHtml(`🖥️ Ma config : ${origin}/config`)}</code>, puis Enregistrer (la chaîne de cet onglet doit être la tienne, sinon le bot ne répond pas). <strong>Nightbot</strong> : tape la ligne ci-dessus dans ton chat (StreamElements : <code>!command add</code> au lieu de <code>!commands add</code>).</p>
      <p class="sa-hint" style="margin-top:16px;"><strong>Option : la config écrite dans le chat.</strong> Une adresse qui renvoie ta config sur une ligne de chat (500 caractères max sur Twitch), mise à jour toute seule dès que tu enregistres un nouveau résultat.</p>
      <div class="sa-code">
        <input type="text" id="sa-config-url" value="${escapeHtml(`${origin}/setup/config`)}" readonly />
        <button type="button" class="secondary" data-copy="sa-config-url">Copier</button>
      </div>
      <p class="sa-hint" style="margin-top:12px;"><strong>Ce que verra le chat :</strong></p>
      <p class="sa-state ok" style="color:var(--ink);overflow-wrap:anywhere;">${escapeHtml(setupChatLine(setup, origin))}</p>
      <p class="sa-hint" style="margin-top:12px;"><strong>Nightbot</strong> : tape dans ton chat</p>
      <div class="sa-code">
        <input type="text" id="sa-cmd-nightbot" value="${escapeHtml(`!commands add !config $(urlfetch ${origin}/setup/config)`)}" readonly />
        <button type="button" class="secondary" data-copy="sa-cmd-nightbot">Copier</button>
      </div>
      <p class="sa-hint" style="margin-top:12px;"><strong>StreamElements</strong> : tape dans ton chat</p>
      <div class="sa-code">
        <input type="text" id="sa-cmd-se" value="${escapeHtml(`!command add !config \${customapi.${origin}/setup/config}`)}" readonly />
        <button type="button" class="secondary" data-copy="sa-cmd-se">Copier</button>
      </div>
      <p class="sa-hint" style="margin-top:12px;">Autre bot : utilise sa variable « lire une URL / API personnalisée » avec l'adresse ci-dessus. Pour une ligne plus courte, ajoute <code>?max=300</code> à l'adresse (de 100 à 500 caractères ; 450 par défaut, pour garder une marge).</p>
    </section>
    ${
      parsed.count
        ? `<section class="card sa-preview">
      <h2>Aperçu</h2>
      <div class="su">${renderSetupSections(parsed)}${parsed.note ? `<p class="su-note">${escapeHtml(parsed.note)}</p>` : ""}</div>
    </section>`
        : ""
    }
    ${
      info.hash
        ? `<p class="su-note" style="margin:0 0 20px;"><a href="/setup/verification" target="_blank" rel="noreferrer" style="color:inherit;">🔒 Liste générée par un script public et vérifiable sur GitHub</a></p>`
        : ""
    }
    ${SETUP_COPY_SCRIPT}
    <script>
      (function () {
        var text = document.getElementById("sa-text");
        var count = document.getElementById("sa-text-count");
        var show = function () { var n = text.value.length; count.textContent = n ? n + " caractère" + (n > 1 ? "s" : "") + " (si Twitch refuse un texte trop long, répartis-le sur deux panneaux)." : ""; };
        text.addEventListener("input", show);
        show();
        // Panneau Twitch : avec ou sans les liens. Sans : [Modele](lien) -> Modele, et la mention Amazon
        // Partenaires (qui n'a plus lieu d'etre sans lien) est retiree.
        var button = document.getElementById("sa-panel-copy");
        var links = document.getElementById("sa-panel-links");
        var label = button.textContent;
        var panelText = function () {
          if (links.checked) return text.value;
          return text.value
            .replace(/\\[([^\\]]+)\\]\\((?:[^()\\s]|\\([^()\\s]*\\))+\\)/g, "$1")
            .split("\\n").filter(function (line) { return !/partenaire|affili/i.test(line); }).join("\\n")
            .replace(/\\n{3,}/g, "\\n\\n").trim();
        };
        button.addEventListener("click", function () {
          var value = panelText();
          var done = function () { button.textContent = links.checked ? "Copié avec les liens !" : "Copié sans les liens !"; setTimeout(function () { button.textContent = label; }, 1500); };
          var fallback = function () { var area = document.createElement("textarea"); area.value = value; document.body.appendChild(area); area.select(); document.execCommand("copy"); area.remove(); done(); };
          if (navigator.clipboard) navigator.clipboard.writeText(value).then(done, fallback);
          else fallback();
        });
      })();
    </script>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Mon setup", content, { side: { who: "admin", active: "admin-setup" } }));
}

const ICON_LINK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 14.5l5-5"/><path d="M8 16.5l-1.5 1.5a3 3 0 0 1-4.2-4.2L4 12"/><path d="M16 7.5l1.5-1.5a3 3 0 0 1 4.2 4.2L20 12"/></svg>';

const PLATFORMS = [
  {
    name: "Discord",
    color: "#5865F2",
    hosts: ["discord.com", "discord.gg"],
    keyword: "discord",
    icon:
      '<svg viewBox="0 0 24 24"><path fill="white" d="M8.5 12.5c0 .8-.6 1.5-1.3 1.5s-1.3-.7-1.3-1.5.6-1.5 1.3-1.5 1.3.7 1.3 1.5zm8.6 0c0 .8-.6 1.5-1.3 1.5s-1.3-.7-1.3-1.5.6-1.5 1.3-1.5 1.3.7 1.3 1.5z"/><path fill="white" d="M17.5 6.5C16.3 5.9 15 5.5 13.7 5.3c-.2.3-.3.6-.5 1-1.3-.2-2.7-.2-4 0-.1-.4-.3-.7-.5-1-1.3.2-2.6.6-3.8 1.2C2.6 9.7 2 13 2.3 16.2c1.5 1.1 3 1.8 4.6 2.3.4-.5.7-1.1 1-1.7-.6-.2-1.1-.5-1.6-.8.1-.1.3-.2.4-.3 3 1.4 6.3 1.4 9.3 0 .1.1.3.2.4.3-.5.3-1 .6-1.6.8.3.6.6 1.1 1 1.7 1.6-.5 3.1-1.2 4.6-2.3.4-3.7-.6-7-2.9-9.7z"/></svg>'
  },
  {
    name: "TikTok",
    color: "#010101",
    hosts: ["tiktok.com"],
    keyword: "tiktok",
    icon:
      '<svg viewBox="0 0 24 24"><path fill="white" d="M14.5 3h-2.7v11.6a2.6 2.6 0 1 1-1.9-2.5v-2.8a5.4 5.4 0 1 0 4.6 5.3V9.2a6.7 6.7 0 0 0 4 1.3V7.8a4 4 0 0 1-4-4.1z"/></svg>'
  },
  {
    name: "Instagram",
    color: "#d6249f",
    gradient: "linear-gradient(45deg, #feda75, #d62976, #4f5bd5)",
    hosts: ["instagram.com"],
    keyword: "instagram",
    icon:
      '<svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.6"><rect x="3.5" y="3.5" width="17" height="17" rx="5"/><circle cx="12" cy="12" r="4.2"/><circle cx="17.2" cy="6.8" r="1" fill="white" stroke="none"/></svg>'
  },
  {
    name: "YouTube",
    color: "#FF0000",
    hosts: ["youtube.com", "youtu.be"],
    keyword: "youtube",
    icon:
      '<svg viewBox="0 0 24 24"><rect x="2.5" y="5.5" width="19" height="13" rx="4" fill="white"/><path fill="#FF0000" d="M10.5 9.2v5.6l5-2.8z"/></svg>'
  },
  {
    name: "X (Twitter)",
    color: "#000000",
    hosts: ["twitter.com", "x.com"],
    keyword: "twitter",
    icon:
      '<svg viewBox="0 0 24 24"><path stroke="white" stroke-width="2.4" stroke-linecap="round" fill="none" d="M4 4l16 16M20 4L4 20"/></svg>'
  },
  {
    name: "Twitch",
    color: "#9146FF",
    hosts: ["twitch.tv"],
    keyword: "twitch",
    icon:
      '<svg viewBox="0 0 24 24" fill="white"><path d="M5 3l-2 4v12h5v2h3l2-2h4l4-4V3H5zm14 10l-3 3h-4l-2 2v-2H7V5h12v8z"/><rect x="12" y="7" width="1.6" height="4.5"/><rect x="16" y="7" width="1.6" height="4.5"/></svg>'
  },
  {
    name: "Kick",
    color: "#0b0e0f",
    hosts: ["kick.com"],
    keyword: "",
    icon:
      '<svg viewBox="0 0 24 24" fill="#53fc18"><path d="M4 3h6v4h2V5h2V3h6v6h-2v2h-2v2h2v2h2v6h-6v-2h-2v-2h-2v4H4z"/></svg>'
  },
  {
    name: "Telegram",
    color: "#26A5E4",
    hosts: ["t.me", "telegram.org", "telegram.me"],
    keyword: "telegram",
    icon:
      '<svg viewBox="0 0 24 24" fill="white"><path d="M21 4L3 11.5l6 2 2 6 2.5-4 4.5 3.5L21 4zM9.5 13l8-6.5-6.5 7.5-.3 3-1.2-4z"/></svg>'
  },
  {
    name: "WhatsApp",
    color: "#25D366",
    hosts: ["wa.me", "whatsapp.com"],
    keyword: "whatsapp",
    icon:
      '<svg viewBox="0 0 24 24" fill="white"><path d="M12 3a9 9 0 0 0-7.8 13.5L3 21l4.7-1.2A9 9 0 1 0 12 3zm0 16.2a7.2 7.2 0 0 1-3.7-1l-.3-.2-2.8.7.7-2.7-.2-.3A7.2 7.2 0 1 1 12 19.2zm4-5.4c-.2-.1-1.3-.6-1.5-.7-.2-.1-.4-.1-.5.1-.2.2-.6.7-.7.9-.1.2-.3.2-.5.1-.7-.3-1.4-.7-2-1.3-.5-.5-1-1.1-1.4-1.7-.1-.2 0-.4.1-.5.1-.1.2-.3.4-.4.1-.1.2-.3.2-.4.1-.2 0-.3 0-.5-.1-.1-.5-1.3-.7-1.7-.2-.5-.4-.4-.5-.4h-.5c-.2 0-.5.1-.7.3-.2.2-.9.9-.9 2.2s1 2.5 1.1 2.7c.1.2 2 3 4.8 4.2.7.3 1.2.5 1.6.6.7.2 1.3.2 1.8.1.5-.1 1.3-.5 1.5-1 .2-.5.2-.9.1-1z"/></svg>'
  },
  {
    name: "Snapchat",
    color: "#FFFC00",
    dark: true,
    hosts: ["snapchat.com"],
    keyword: "snapchat",
    icon:
      '<svg viewBox="0 0 24 24" fill="#3c3c3c"><path d="M12 3c-3 0-5 2.3-5 5.5 0 1 .1 1.8.2 2.5-.7.3-1.7.6-2.2 1-.3.2-.2.6.1.8.5.3 1.3.6 1.8 1-.1.3-.3.6-.6.9-.3.3-.1.7.3.8.6.1 1.1.2 1.4.5.2.7.9 2 3 2.4.5.1 1-.2 1.5-.2h1.1c.5 0 1 .3 1.5.2 2.1-.4 2.8-1.7 3-2.4.3-.3.8-.4 1.4-.5.4-.1.6-.5.3-.8-.3-.3-.5-.6-.6-.9.5-.4 1.3-.7 1.8-1 .3-.2.4-.6.1-.8-.5-.4-1.5-.7-2.2-1 .1-.7.2-1.5.2-2.5 0-3.2-2-5.5-5-5.5z"/></svg>'
  },
  {
    name: "Spotify",
    color: "#1DB954",
    hosts: ["spotify.com"],
    keyword: "spotify",
    icon:
      '<svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.8" stroke-linecap="round"><path d="M6 15.5c3.5-1.2 8-1 11 .7"/><path d="M6.5 11.8c4-1.3 9-1 12 1"/><path d="M7 8.2c4.5-1.4 10-1.1 13.5 1.2"/></svg>'
  },
  {
    name: "Facebook",
    color: "#1877F2",
    hosts: ["facebook.com", "fb.com"],
    keyword: "facebook",
    icon:
      '<svg viewBox="0 0 24 24" fill="white"><path d="M14 8.5h2V5.7c-.3 0-1.3-.1-2.5-.1-2.5 0-4.2 1.5-4.2 4.3v2.3H6.8v3.2h2.5V21h3.3v-5.6h2.5l.4-3.2h-2.9V9.9c0-.9.2-1.4 1.4-1.4z"/></svg>'
  },
  {
    name: "LinkedIn",
    color: "#0A66C2",
    hosts: ["linkedin.com"],
    keyword: "linkedin",
    icon:
      '<svg viewBox="0 0 24 24" fill="white"><path d="M6.9 8.6H4V19h2.9V8.6zM5.4 4.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4zM20 12.6c0-3-1.6-4.4-3.8-4.4-1.7 0-2.5 1-2.9 1.6V8.6H10.4c0 .8 0 10.4 0 10.4h2.9v-5.8c0-.3 0-.6.1-.9.3-.6.9-1.3 1.9-1.3 1.3 0 1.9 1 1.9 2.5v5.5H20v-5.9z"/></svg>'
  },
  {
    name: "GitHub",
    color: "#181717",
    hosts: ["github.com"],
    keyword: "github",
    icon:
      '<svg viewBox="0 0 24 24" fill="white"><path d="M12 2.5a9.5 9.5 0 0 0-3 18.5c.5.1.6-.2.6-.5v-1.7c-2.7.6-3.2-1.2-3.2-1.2-.4-1.1-1-1.4-1-1.4-.9-.6.1-.6.1-.6.9.1 1.4 1 1.4 1 .9 1.5 2.3 1.1 2.8.8.1-.6.3-1.1.6-1.3-2.2-.2-4.4-1.1-4.4-4.9 0-1.1.4-1.9 1-2.6-.1-.2-.4-1.2.1-2.6 0 0 .8-.3 2.7 1a9.3 9.3 0 0 1 4.9 0c1.9-1.3 2.7-1 2.7-1 .5 1.4.2 2.4.1 2.6.6.7 1 1.5 1 2.6 0 3.8-2.2 4.7-4.4 4.9.3.3.6.8.6 1.7v2.5c0 .3.1.6.6.5A9.5 9.5 0 0 0 12 2.5z"/></svg>'
  },
  {
    name: "Steam",
    color: "#171a21",
    hosts: ["store.steampowered.com", "steamcommunity.com"],
    keyword: "steam",
    icon:
      '<svg viewBox="0 0 24 24" fill="white"><path d="M12 2a10 10 0 0 0-10 9.7l5.4 2.2a2.8 2.8 0 0 1 1.6-.5l2.4-3.5v-.1a3.6 3.6 0 1 1 3.6 3.6h-.1l-3.4 2.4a2.8 2.8 0 0 1-5.5.7l-3.9-1.6A10 10 0 1 0 12 2zm-2.4 15.3-1.2-.5a2.1 2.1 0 0 0 3.9-.4l-1.1-.5a1.2 1.2 0 0 1-1.6 1.4zm6.7-6.9a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8zm0-.9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>'
  }
];

const DEFAULT_PLATFORM = { name: "Lien", color: "#b04a2f", hosts: [], keyword: "", icon: ICON_LINK };

function detectPlatform(source, resolvedTarget) {
  let hostname = "";
  try {
    hostname = new URL(resolvedTarget).hostname.toLowerCase();
  } catch {
    hostname = "";
  }

  const byHost = PLATFORMS.find((platform) =>
    platform.hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))
  );
  if (byHost) {
    return byHost;
  }

  const label = source.toLowerCase();
  const byKeyword = PLATFORMS.find((platform) => platform.keyword && label.includes(platform.keyword));
  return byKeyword || DEFAULT_PLATFORM;
}

function isPubliclyVisible(item) {
  return Boolean(item.public) && !item.source.startsWith("*.");
}

// Adresse propre d'une chaine (Twitch, YouTube, TikTok, Kick), ou "" si le lien mene ailleurs
// (video, clip, categorie, autre site).
function channelUrlOf(target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return "";
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, "");
  const route = url.pathname.replace(/\/+$/, "");
  const isChannel =
    host === "twitch.tv"
      ? /^\/\w{3,25}$/.test(route) && !/^\/(directory|videos|settings|search|downloads|turbo|store|jobs|login|signup)$/i.test(route)
      : host === "youtube.com"
        ? /^\/(@[^/]+|(channel|c|user)\/[^/]+)$/.test(route)
        : host === "tiktok.com"
          ? /^\/@[^/]+$/.test(route)
          : host === "kick.com"
            ? /^\/[\w-]{3,25}$/.test(route) && !/^\/(browse|categories|category|search|following|clips)$/i.test(route)
            : false;
  return isChannel ? `https://www.${host}${route}`.replace("www.kick.com", "kick.com") : "";
}

// Lien signale a Google et aux IA : son propre reglage, sinon celui de sa categorie (non par defaut).
function isReferenced(item, seoGroups = getSiteConfig().seoGroups) {
  return item.seo === "on" || (item.seo !== "off" && seoGroups.includes((item.group || "").trim()));
}

// Pseudo du compte (Twitch, YouTube, TikTok, Kick, Instagram, X), ou "" s'il n'est pas dans l'adresse.
function accountHandleOf(target) {
  const channel = channelUrlOf(target);
  if (channel) return /\/channel\//.test(channel) ? "" : decodeURIComponentSafe(channel.split("/").pop());
  const match = /^https?:\/\/(?:www\.)?(?:instagram|x|twitter)\.com\/([\w.]{2,30})\/?(?:\?.*)?$/i.exec(target);
  return match && !/^(home|explore|reels?|p|i|intent|share|search)$/i.test(match[1]) ? `@${match[1]}` : "";
}

function detectedChannels(redirects) {
  return buildPublicLinks(redirects).filter((link) => link.channelUrl);
}

// Chaines mises en avant : celles des liens publics (sauf decochees dans Personnalisation), plus la
// chaine Twitch du planning si aucun lien public n'y mene deja.
function featuredChannels(publicLinks, siteConfig) {
  const all = publicLinks.filter((link) => link.channelUrl);
  const featured = all.filter((link) => !siteConfig.hiddenChannels.includes(link.source));
  const channel = planningSiteChannel();
  const url = channel ? `https://www.twitch.tv/${channel}` : "";
  if (url && !all.some((link) => link.channelUrl.toLowerCase() === url.toLowerCase())) {
    const platform = PLATFORMS.find((entry) => entry.name === "Twitch");
    featured.unshift({ source: "", href: url, channelUrl: url, handle: channel, label: platform.name, platform, customImageUrl: "" });
  }
  return featured;
}

function renderChannelRow(link) {
  const url = new URL(link.channelUrl);
  const handle = decodeURIComponentSafe(url.pathname.split("/").pop());
  // Les identifiants YouTube (/channel/UC...) ne disent rien au visiteur.
  const detail = url.pathname.startsWith("/channel/") ? "" : handle;
  const name = link.platform.name;
  const label = link.label.toLowerCase().includes(name.toLowerCase()) ? link.label : `${link.label} sur ${name}`;
  return `
    <a class="channel-row" href="${escapeHtml(link.href)}" target="_blank" rel="${link.seoHidden ? "nofollow noopener" : "me noopener"}" style="background:${link.platform.gradient || link.platform.color}">
      <span class="channel-icon" aria-hidden="true">${link.platform.icon}</span>
      <span class="channel-text"${link.seoHidden ? " data-nosnippet" : ""}><strong>${escapeHtml(label)}</strong>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</span>
      <span aria-hidden="true">&rsaquo;</span>
    </a>`;
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function buildPublicLinks(redirects) {
  const { seoGroups } = getSiteConfig();
  return redirects
    .filter(isPubliclyVisible)
    .map((item) => {
      const resolvedTarget = resolveRedirectTarget(item.target, redirects, new Set([item.source])) || item.target;
      const platform = detectPlatform(item.source, resolvedTarget);
      let targetHostname = "";
      try {
        targetHostname = new URL(resolvedTarget).hostname;
      } catch {
        targetHostname = "";
      }

      return {
        source: item.source,
        seoHidden: !isReferenced(item, seoGroups),
        channelUrl: channelUrlOf(resolvedTarget),
        handle: accountHandleOf(resolvedTarget),
        href: `/go?to=${encodeURIComponent(item.source)}`,
        label: item.publicLabel || platform.name,
        group: (item.group || "").trim(),
        platform,
        targetHostname,
        customImageUrl: item.customImageUrl || "",
        spotifyTitle: item.spotifyTitle || "",
        spotifyImage: item.spotifyImage || "",
        steamTitle: item.steamTitle || "",
        steamImage: item.steamImage || ""
      };
    });
}

function applyGroupOrder(items, groupOrder, keyOf = (item) => item) {
  if (!groupOrder || !groupOrder.length) {
    return items;
  }
  const remaining = [...items];
  const ordered = [];
  for (const name of groupOrder) {
    const index = remaining.findIndex((item) => keyOf(item) === name);
    if (index !== -1) {
      ordered.push(remaining.splice(index, 1)[0]);
    }
  }
  return [...ordered, ...remaining];
}

function groupPublicLinks(publicLinks) {
  const groups = [];
  const byKey = new Map();

  for (const link of publicLinks) {
    const key = link.group || "_ungrouped";
    let entry = byKey.get(key);
    if (!entry) {
      entry = { label: link.group || "Autres", links: [] };
      byKey.set(key, entry);
      groups.push(entry);
    }
    entry.links.push(link);
  }

  return groups;
}

// Lien exclu du referencement : non suivi (nofollow) et texte non repris par Google (data-nosnippet).
function renderLinkRow(link) {
  const row = renderLinkCard(link);
  return link.seoHidden
    ? `<div data-nosnippet style="display:contents">${row.replace('rel="noreferrer"', 'rel="nofollow noreferrer"')}</div>`
    : row;
}

function renderLinkCard(link) {
  const isUnknownPlatform = link.platform === DEFAULT_PLATFORM;
  const autoFaviconUrl =
    isUnknownPlatform && link.targetHostname
      ? `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(link.targetHostname)}`
      : "";
  const overrideImageUrl = link.customImageUrl || autoFaviconUrl;

  const iconContent = overrideImageUrl
    ? `
        <span class="fallback-icon">${link.platform.icon}</span>
        <img class="favicon-img" src="${escapeHtml(overrideImageUrl)}" alt="" onerror="this.remove()" />
      `
    : link.platform.icon;

  const header = `
    <span class="link-row-main">
      <span class="link-row-icon" style="background:${link.platform.gradient || link.platform.color}">
        ${iconContent}
      </span>
      <span class="link-row-label">${escapeHtml(link.label)}</span>
      <span class="link-row-arrow" aria-hidden="true">&rsaquo;</span>
    </span>
  `;

  if (link.platform.name === "Spotify" && link.spotifyTitle) {
    const cover = link.customImageUrl || link.spotifyImage;
    return `
      <a class="link-row spotify-card" href="${escapeHtml(link.href)}" target="_blank" rel="noreferrer">
        <span class="spotify-preview">
          ${cover ? `<img class="spotify-cover" src="${escapeHtml(cover)}" alt="" />` : ""}
          <span class="spotify-text">
            <span class="spotify-track-title">${escapeHtml(link.spotifyTitle)}</span>
            <span class="spotify-subtitle">Ecouter sur Spotify</span>
          </span>
        </span>
      </a>
    `;
  }

  if (link.platform.name === "Steam" && link.steamTitle) {
    const banner = link.customImageUrl || link.steamImage;
    return `
      <a class="link-row steam-card" href="${escapeHtml(link.href)}" target="_blank" rel="noreferrer">
        ${banner ? `<img class="steam-cover" src="${escapeHtml(banner)}" alt="" />` : ""}
        <span class="steam-text">
          <span class="steam-title">${escapeHtml(link.steamTitle)}</span>
          <span class="steam-subtitle">Voir sur Steam</span>
        </span>
      </a>
    `;
  }

  return `
    <a class="link-row" href="${escapeHtml(link.href)}" target="_blank" rel="noreferrer">
      ${header}
    </a>
  `;
}

// side : onglets en colonne a gauche du contenu (pages d'administration) ; sinon en ligne (accueil).
// hash : chaque onglet a une ancre (#mes-jeux) mise dans l'URL au clic, et ouverte directement si presente.
function tabHashSlug(label) {
  return String(label || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function renderCssTabs(tabs, idPrefix, activeLabel = "", { side = false, hash = false } = {}) {
  if (tabs.length <= 1) {
    return tabs.length ? tabs[0].content : "";
  }

  const activeIndex = Math.max(
    0,
    tabs.findIndex((tab) => tab.label === activeLabel)
  );

  const inputs = tabs
    .map(
      (tab, index) =>
        `<input type="radio" name="${idPrefix}-group" id="${idPrefix}-${index}" class="tab-input"${hash ? ` data-hash="${escapeHtml(tabHashSlug(tab.label) || `onglet-${index + 1}`)}"` : ""} ${index === activeIndex ? "checked" : ""} />`
    )
    .join("");
  const hashScript = hash
    ? `<script>
        (function () {
          var inputs = Array.prototype.slice.call(document.querySelectorAll('input[name="${idPrefix}-group"][data-hash]'));
          function fromHash() {
            var slug = decodeURIComponent((location.hash || "").slice(1)).toLowerCase();
            if (!slug) return;
            var match = inputs.find(function (input) { return input.dataset.hash === slug; });
            if (match) match.checked = true;
          }
          inputs.forEach(function (input) {
            input.addEventListener("change", function () {
              if (input.checked) history.replaceState(null, "", "#" + input.dataset.hash);
            });
          });
          window.addEventListener("hashchange", fromHash);
          fromHash();
        })();
      </script>`
    : "";
  const labels = tabs
    .map((tab, index) => `<label for="${idPrefix}-${index}" class="tab-label">${escapeHtml(tab.label)}</label>`)
    .join("");
  const panels = tabs
    .map((tab, index) => `<div class="tab-panel" id="${idPrefix}-panel-${index}">${tab.content}</div>`)
    .join("");
  const visibilityRules = tabs
    .map(
      (tab, index) => `
        #${idPrefix}-${index}:checked ~ .tab-panels #${idPrefix}-panel-${index} { display: block; }
        #${idPrefix}-${index}:checked ~ .tab-labels label[for="${idPrefix}-${index}"] { background: var(--accent); color: #fff; }
      `
    )
    .join("");

  return `
    <div class="tabs${side ? " tabs-side" : ""}">
      ${inputs}
      <div class="tab-labels">${labels}</div>
      <div class="tab-panels">${panels}</div>
      <style>${visibilityRules}</style>
      ${hashScript}
    </div>
  `;
}

function renderLinksSection(publicLinks) {
  if (!publicLinks.length) {
    return "";
  }

  const rawGroups = groupPublicLinks(publicLinks);
  if (rawGroups.length <= 1) {
    return `<div class="links-list">${publicLinks.map(renderLinkRow).join("")}</div>`;
  }

  const groups = applyGroupOrder(rawGroups, getSiteConfig().groupOrder, (group) => group.label);

  const tabs = groups.map((tab) => ({
    label: tab.label,
    content: `<div class="links-list">${tab.links.map(renderLinkRow).join("")}</div>`
  }));

  return renderCssTabs(tabs, "home-tab", "", { hash: true });
}

/* ------------------------------ Referencement ------------------------------ */
// Adresse de reference du site : un espace ou un site principal qui a plusieurs domaines utilise
// toujours le premier, pour que Google ne voie pas de doublons.
function siteOrigin(req) {
  const origin = requestOrigin(req);
  const host = bareHost(req.headers.host);
  const domains = currentSpace()?.domains || MAIN_SITE_HOSTS;
  const known = domains.some((domain) => bareHost(domain) === host);
  return known ? `${origin.split("://")[0]}://${String(domains[0]).toLowerCase()}` : origin;
}

// /go reste explorable : c'est par la que Google suit les liens vers les chaines.
function renderRobots(res, origin) {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`User-agent: *\nDisallow: /admin\nDisallow: /modo\nDisallow: /api/\n\nSitemap: ${origin}/sitemap.xml\n`);
}

function indexablePages() {
  const pages = [{ path: "/", label: "Profil et liens officiels" }];
  const channel = planningSiteChannel();
  if (channel) pages.push({ path: "/planning", label: "Planning Twitch de " + channel, updated: readPlanning(channel).receivedAt });
  const setup = readSetup();
  if (parseSetupText(setup.text).count) pages.push({ path: "/setup", label: "Matériel et configuration de streaming", updated: setup.updatedAt });
  return pages;
}

function aboutParagraphs(about) {
  return about.split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean);
}

// Coupe entre deux mots, pour une meta description lisible.
function shortText(value, max) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
}

function renderLlms(res, origin) {
  const config = getSiteConfig();
  const links = buildPublicLinks(readRedirects());
  config.about = publicAbout(config, links);
  const channels = featuredChannels(links, config).filter((link) => !link.seoHidden);
  const clean = (value) => value.replace(/\s+/g, " ").trim().replace(/[\\[\]<>*_#`]/g, "\\$&");
  const lines = [
    "# " + clean(config.title), "", "> " + clean(config.tagline), "",
    ...(config.about ? ["## Activité", "", ...aboutParagraphs(config.about).flatMap((text) => [clean(text), ""])] : []),
    "## Pages publiques", "",
    ...indexablePages().map(page => `- [${clean(page.label)}](<${origin}${page.path}>)`)
  ];
  if (channels.length) {
    lines.push("", "## Chaînes officielles", "");
    for (const link of channels) {
      const label = link.label === link.platform.name ? link.label : link.platform.name + " — " + link.label;
      lines.push(`- [${clean(label)}](<${link.channelUrl}>)`);
    }
  }
  const otherLinks = links.filter(link => !link.channelUrl && !link.seoHidden);
  if (otherLinks.length) {
    lines.push("", "## Autres liens publics", "");
    for (const link of otherLinks) {
      lines.push(`- [${clean(link.label)}](<${origin}${link.href}>)`);
    }
  }
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(lines.join("\n") + "\n");
}

function renderSitemap(res, origin) {
  const pages = indexablePages();
  const urls = pages.map(({ path: page, updated }) => {
    const date = updated ? new Date(updated) : null;
    const lastmod = date && !Number.isNaN(date.getTime()) ? `<lastmod>${date.toISOString()}</lastmod>` : "";
    return `  <url><loc>${escapeHtml(origin + page)}</loc>${lastmod}</url>`;
  });
  res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`);
}

// Balises d'une page publique. Sans seo (admin, connexion, erreurs) : la page n'est pas indexee.
function renderSeoTags(title, seo) {
  if (!seo) return `<meta name="robots" content="noindex" />`;
  const config = getSiteConfig();
  const description = String(seo.description || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const home = new URL("/", seo.url).href;
  const structured = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    "@id": seo.url + "#page",
    url: seo.url,
    name: title,
    description,
    inLanguage: "fr",
    isPartOf: { "@type": "WebSite", "@id": home + "#site", url: home, name: config.title },
    about: { "@id": home + "#person", "@type": "Person", name: config.title, url: home },
    ...seo.jsonLd
  };
  const meta = (attr, name, value) => (value ? `<meta ${attr}="${name}" content="${escapeHtml(value)}" />` : "");
  return [
    meta("name", "description", description),
    `<link rel="help" type="text/plain" title="Guide du site pour les IA" href="${escapeHtml(home)}llms.txt" />`,
    `<link rel="canonical" href="${escapeHtml(seo.url)}" />`,
    meta("property", "og:type", "website"),
    meta("property", "og:locale", "fr_FR"),
    meta("property", "og:site_name", config.title),
    meta("property", "og:title", title),
    meta("property", "og:description", description),
    meta("property", "og:url", seo.url),
    meta("property", "og:image", config.logoUrl),
    meta("name", "twitter:card", "summary"),
    `<script type="application/ld+json">${JSON.stringify(structured).replace(/</g, "\\u003c")}</script>`
  ].filter(Boolean).join("\n      ");
}

function renderHome(res, redirects, origin) {
  const siteConfig = getSiteConfig();
  const publicLinks = buildPublicLinks(redirects);
  siteConfig.about = publicAbout(siteConfig, publicLinks);
  const channels = featuredChannels(publicLinks, siteConfig);
  const linksList = renderLinksSection(publicLinks.filter((link) => !channels.includes(link)));
  const channelsList = channels.length
    ? `<nav class="channels" aria-labelledby="channels-title">
        <h2 id="channels-title">Mes chaînes</h2>
        ${channels.map(renderChannelRow).join("")}
      </nav>`
    : "";
  // Seules les chaines referencees sont declarees a Google ; les autres restent juste affichees.
  const referenced = channels.filter((link) => !link.seoHidden);
  const platformNames = [...new Set(referenced.map((link) => link.platform.name))];
  const platformText = new Intl.ListFormat("fr", { type: "conjunction" }).format(platformNames);
  const pageTitle = platformNames.length
    ? `${siteConfig.title} - ${platformText} : liens officiels`
    : `${siteConfig.title} - Mes liens officiels`;
  // La description de l'activite, si elle est remplie, remplace le texte de presentation.
  const description = siteConfig.about
    ? shortText(siteConfig.about, 300)
    : platformNames.length
      ? `${siteConfig.title} sur ${platformText}. ${siteConfig.tagline}`
      : siteConfig.tagline;
  const aboutSection = siteConfig.about
    ? `<section class="about" aria-labelledby="about-title">
        <h2 id="about-title">À propos de ${escapeHtml(siteConfig.title)}</h2>
        ${aboutParagraphs(siteConfig.about).map((text) => `<p>${escapeHtml(text).replace(/\n/g, "<br />")}</p>`).join("")}
      </section>`
    : "";
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "ProfilePage",
    url: `${origin}/`,
    name: pageTitle,
    inLanguage: "fr",
    mainEntity: {
      "@id": origin + "/#person",
      "@type": "Person",
      name: siteConfig.title,
      url: `${origin}/`,
      description: siteConfig.about ? siteConfig.about.replace(/\s+/g, " ") : siteConfig.tagline,
      ...(siteConfig.logoUrl ? { image: siteConfig.logoUrl } : {}),
      ...(referenced.length ? { sameAs: [...new Set(referenced.map((link) => link.channelUrl))] } : {})
    }
  };
  const logoMarkup = siteConfig.logoUrl
    ? `<img class="profile-logo" src="${escapeHtml(siteConfig.logoUrl)}" alt="Logo de ${escapeHtml(siteConfig.title)}" />`
    : "";
  const content = `
    <section class="profile-card">
      <div class="hero-glow" aria-hidden="true"></div>
      ${logoMarkup}
      <span class="hero-badge">${escapeHtml(siteConfig.badge)}</span>
      <h1>${escapeHtml(siteConfig.title)}</h1>
      <p>${escapeHtml(siteConfig.tagline)}</p>
      ${channelsList}
      ${
        // Bouton vers la page publique du programme, des que le site a une chaine (page Planning).
        planningSiteChannel()
          ? `<a href="/planning" class="link-button" style="position:relative;display:flex;width:100%;margin:18px 0 6px;padding:14px 18px;font-weight:700;gap:8px;">📅 Programme de la semaine</a>`
          : ""
      }
      ${
        // Bouton vers la page publique du setup, des qu'un setup a ete colle (page Mon setup).
        parseSetupText(readSetup().text).count
          ? `<a href="/setup" class="link-button secondary" style="position:relative;display:flex;width:100%;margin:10px 0 6px;padding:14px 18px;font-weight:700;gap:8px;">🖥️ Mon setup</a>`
          : ""
      }
      ${linksList}
      ${
        // Email de contact (page Personnalisation) : ouvre la messagerie du visiteur ; le petit
        // bouton 📋 copie l'adresse (pratique sans messagerie configuree).
        siteConfig.contactEmail
          ? `<div style="display:flex;gap:8px;width:100%;margin:18px 0 6px;">
              <a href="mailto:${escapeHtml(siteConfig.contactEmail)}" class="link-button secondary" style="position:relative;display:flex;flex:1;min-width:0;margin:0;padding:14px 18px;font-weight:700;gap:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">✉️ Me contacter : ${escapeHtml(siteConfig.contactEmail)}</a>
              <button type="button" id="copy-contact-email" data-email="${escapeHtml(siteConfig.contactEmail)}" class="link-button secondary" title="Copier l'adresse" aria-label="Copier l'adresse email" style="position:relative;display:flex;align-items:center;justify-content:center;flex:0 0 auto;margin:0;padding:14px 16px;font-weight:700;cursor:pointer;">📋</button>
            </div>
            <script>
              (function () {
                var btn = document.getElementById("copy-contact-email");
                if (!btn) return;
                btn.addEventListener("click", function () {
                  var email = btn.getAttribute("data-email") || "";
                  var done = function () {
                    btn.textContent = "✅";
                    btn.title = "Adresse copiée";
                    setTimeout(function () { btn.textContent = "📋"; btn.title = "Copier l'adresse"; }, 1500);
                  };
                  var fallback = function () {
                    var area = document.createElement("textarea");
                    area.value = email;
                    document.body.appendChild(area);
                    area.select();
                    document.execCommand("copy");
                    area.remove();
                    done();
                  };
                  if (navigator.clipboard) navigator.clipboard.writeText(email).then(done, fallback);
                  else fallback();
                });
              })();
            </script>`
          : ""
      }
      ${aboutSection}
    </section>
    <footer class="site-footer">
      <a href="/admin" class="footer-link" rel="nofollow">Administration</a>
    </footer>
  `;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage(pageTitle, content, { seo: { url: `${origin}/`, description, jsonLd } }));
}

function renderNotFound(res, requestHost, pathname) {
  const requestedSource = formatSource(requestHost, pathname);
  res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(
    renderPage(
      "Non trouve",
      `
        <section class="card auth-card">
          <h1>404</h1>
          <p>Aucune redirection definie pour <code>${escapeHtml(requestedSource)}</code>.</p>
          <p><a href="/admin">Acceder a l'administration</a></p>
        </section>
      `
    )
  );
}

function renderRegister(res, identity, request, flash = {}) {
  const status = request?.status || "new";
  const isOwner = identity?.role === "owner";
  const steps = [
    [true, "Compte Discord lié à bot.rooky.fr"],
    [Boolean(identity), "Propriétaire du serveur Discord vérifié"],
    [Boolean(request), "Demande envoyée"],
    [status === "accepted", status === "refused" ? "Demande refusée" : "Validation par Rooky"]
  ];
  const content = `<section class="card auth-card" style="max-width:680px">
    <h1>Inscription du site</h1>${renderMessages(flash)}
    ${!identity ? `<p>La liaison est réservée au propriétaire du serveur Discord.</p><a class="link-button" href="https://bot.rooky.fr/liens">Lier avec bot.rooky.fr</a>` : `
      <p><strong>${escapeHtml(identity.guildName || identity.guildId)}</strong><br><span style="color:var(--muted)">${escapeHtml(identity.displayName || identity.userId)}</span></p>
      <div class="card" style="padding:16px">${steps.map(([done, label]) => `<p style="margin:8px 0;color:${done ? "var(--success)" : "var(--muted)"}">${done ? "✓" : "○"} ${escapeHtml(label)}</p>`).join("")}</div>
      ${status === "accepted" ? isOwner ? `<div class="message success">Demande acceptée. Ton code de liaison est déverrouillé.</div>${request.hosted ? `<p>Ton espace : <a href="${escapeHtml(request.siteUrl)}" target="_blank" rel="noreferrer"><strong>${escapeHtml(request.siteUrl)}</strong></a> — administration sur <a href="${escapeHtml(request.siteUrl)}/admin">${escapeHtml(request.siteUrl)}/admin</a> (connexion Discord).</p>` : ""}<label><span>Code de liaison — à garder pour toi</span><input value="${escapeHtml(request.linkCode || "")}" readonly onclick="this.select()"></label><p>Sur <strong>bot.rooky.fr</strong> : Absences &amp; programme → Programme sur Discord → Sites redirection → colle ce code puis clique sur « Relier ».</p>` : `<div class="message success">Le site a été accepté. Le code reste réservé au propriétaire Discord.</div>` : status === "pending" ? `<div class="message">La demande est en cours, veuillez patienter.</div><p>Étapes déjà terminées affichées ci-dessus.</p>` : status === "refused" ? `<div class="message error">La demande a été refusée.${isOwner ? " Tu peux corriger l’URL et la renvoyer." : ""}</div>` : !isOwner ? `<div class="message">Le propriétaire Discord n’a pas encore envoyé de demande.</div>` : ""}
      ${isOwner && status !== "accepted" ? `<form method="post" action="/register"><label><span>URL du site à déployer</span><input type="url" name="siteUrl" value="${escapeHtml(request?.siteUrl || "")}" placeholder="https://mon-site.fr" required></label><button type="submit">${request ? "Mettre à jour la demande" : "Envoyer la demande"}</button></form>` : ""}
    `}
  </section>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Inscription du site", content));
}

function renderSiteRequests(res, requests, flash = {}) {
  const cards = requests.length ? requests.slice().sort((a, b) => b.createdAt - a.createdAt).map((item) => `<section class="card">
    <h2>${escapeHtml(item.guildName || item.guildId)}</h2>
    <p>Propriétaire : <strong>${escapeHtml(item.ownerName || item.ownerId)}</strong> · Discord ${escapeHtml(item.ownerId)}</p>
    <p>Site : <a href="${escapeHtml(item.siteUrl)}" target="_blank" rel="noreferrer">${escapeHtml(item.siteUrl)}</a></p>
    <p>Statut : <strong>${item.status === "accepted" ? "Accepté" : item.status === "refused" ? "Refusé" : "En attente"}</strong></p>
    ${item.hosted ? `<p>Hébergé ici : <strong>${escapeHtml((readSpaces().find((sp) => sp.id === item.spaceId)?.domains || []).join(", ") || "espace retiré")}</strong> · administration sur ce domaine, connexion Discord du propriétaire.</p>
    <form method="post" action="/admin/requests" onsubmit="return confirm('Retirer cet espace ? Son domaine affichera l\\'espace principal.')"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><button class="secondary" name="action" value="unhost">Retirer l'espace</button></form>` : `
    <form method="post" action="/admin/requests" class="form-grid"><input type="hidden" name="id" value="${escapeHtml(item.id)}">
      <p style="margin:0;color:var(--muted)"><strong>Héberger ici</strong> : son domaine devient un espace de ce site (liens, planning, tickets, équipe séparés). Chaîne Twitch facultative : le planning est relié tout de suite et son code de liaison lui est donné.</p>
      <label><span>Chaîne Twitch (facultatif)</span><input name="channel" placeholder="streamerb"></label>
      <div><button name="action" value="host">Héberger ici</button></div>
    </form>
    <form method="post" action="/admin/requests" class="form-grid"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><label><span>Ou : code de liaison de son propre déploiement</span><input type="password" name="linkCode" placeholder="https://…/api/planning/sync#…"></label><div><button name="action" value="accept">Accepter et déverrouiller</button> <button class="secondary" name="action" value="refuse">Refuser</button></div></form>`}
  </section>`).join("") : `<section class="card"><p>Aucune demande pour le moment.</p></section>`;
  const content = `<header class="topbar"><div><h1>Demandes de sites</h1><p>Validation des propriétaires Discord et déverrouillage des codes de liaison.</p></div></header>${renderMessages(flash)}
    <details class="card"><summary style="cursor:pointer;font-weight:700;font-size:1.05rem">＋ Créer une demande pour un autre Discord</summary>
      <form method="post" action="/admin/requests" class="form-grid" style="margin-top:18px">
        <input type="hidden" name="action" value="create">
        <label><span>ID du serveur Discord</span><input name="guildId" inputmode="numeric" placeholder="123456789…" required></label>
        <label><span>Nom du serveur</span><input name="guildName" placeholder="Mon serveur"></label>
        <label><span>ID Discord du propriétaire</span><input name="ownerId" inputmode="numeric" placeholder="123456789…" required></label>
        <label><span>Nom du propriétaire</span><input name="ownerName" placeholder="Nom du streamer"></label>
        <label><span>URL prévue du site</span><input type="url" name="siteUrl" placeholder="https://mon-site.fr" required></label>
        <button type="submit">Créer la demande en attente</button>
      </form>
    </details>${cards}`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Demandes de sites", content, { wide: true, side: { who: "admin", active: "requests" } }));
}

function renderMessages(flash) {
  const parts = [];
  if (flash.error) {
    parts.push(`<div class="message error">${escapeHtml(flash.error)}</div>`);
  }
  if (flash.success) {
    parts.push(`<div class="message success">${escapeHtml(flash.success)}</div>`);
  }
  return parts.join("");
}

function renderTikTokExport(res, flash = {}) {
  const content = `
    <header class="topbar">
      <div>
        <h1>Export des publications TikTok</h1>
        <p>Récupère les URL et les descriptions d'un compte dans un fichier JSON prêt à être comparé par Rooky Bot.</p>
      </div>
    </header>
    ${renderMessages(flash)}
    <section class="card">
      <h2 style="margin-top:0">Créer un export</h2>
      <p style="color:var(--muted);line-height:1.55">Le traitement peut durer quelques minutes. Le fichier est téléchargé directement et n'est pas conservé sur le site.</p>
      <form method="post" action="/admin/tiktok-export" class="form-grid" id="tiktok-export-form">
        <label>
          <span>Compte ou URL du profil TikTok</span>
          <input type="text" name="account" required autocomplete="off" placeholder="@moncompte ou https://www.tiktok.com/@moncompte" />
        </label>
        <label>
          <span>Nombre maximal de publications</span>
          <input type="number" name="limit" min="1" max="500" value="200" required />
        </label>
        <label>
          <span>Format du fichier</span>
          <select name="format">
            <option value="json" selected>JSON (Rooky Bot)</option>
            <option value="csv">CSV (Google Sheets / Excel)</option>
          </select>
        </label>
        <button type="submit" id="tiktok-export-submit">Récupérer et télécharger le fichier</button>
      </form>
      <p id="tiktok-export-state" style="display:none;color:var(--muted);margin:14px 0 0">⏳ Lecture du profil TikTok et récupération des descriptions… Ne ferme pas cette page.</p>
    </section>
    <section class="card">
      <h2 style="margin-top:0">Contenu du fichier</h2>
      <ul style="line-height:1.65;color:var(--muted)">
        <li>identifiant stable <code>videoKey</code> utilisé pour détecter les doublons ;</li>
        <li>URL TikTok canonique et description complète ;</li>
        <li>auteur, date de publication, durée et statistiques disponibles ;</li>
        <li>version du format et empreinte SHA-256 pour vérifier le fichier.</li>
      </ul>
      <p style="color:var(--muted);line-height:1.55">Le format <strong>CSV</strong> contient une ligne par vidéo (clé, URL, description, date, durée, statistiques). Dans Google Sheets : <em>Fichier → Importer → Importer</em>, puis choisir le fichier.</p>
      <p style="margin-bottom:0;color:var(--muted)">Le bot devra comparer <code>videoKey</code> avec ses publications Instagram et YouTube déjà enregistrées, puis proposer uniquement les vidéos manquantes.</p>
    </section>
    <script>
      (function () {
        var form = document.getElementById("tiktok-export-form");
        var button = document.getElementById("tiktok-export-submit");
        var state = document.getElementById("tiktok-export-state");
        form.addEventListener("submit", function () {
          button.disabled = true;
          button.textContent = "Récupération en cours…";
          state.style.display = "block";
          setTimeout(function () { button.disabled = false; button.textContent = "Créer un nouvel export"; }, 120000);
        });
      })();
    </script>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(renderPage("Export TikTok", content, { side: { who: "admin", active: "admin-tiktok-export" } }));
}

// Menu lateral selon la personne connectee : side = { who: "admin" | "streamer" | "modo", active,
// logout }.
function renderSideNav(side) {
  const config = getSiteConfig();
  const a = side.active || "";
  const link = (key, href, ico, label, extra = "") =>
    `<div class="side-item"><a class="side-link${a === key ? " on" : ""}" href="${href}"${extra}><span class="side-ico">${ico}</span>${label}</a></div>`;
  const parts = [];
  if (side.who === "admin") {
    parts.push(`<div class="side-label">Site</div>`);
    parts.push(link("redirects", "/admin", "\ud83d\udd17", "Redirections"));
    if (!currentSpace()) parts.push(link("requests", "/admin/requests", "\ud83d\udce5", "Demandes de sites"));
    parts.push(link("preview", "/", "\ud83d\udc41\ufe0f", "Apercu", ` target="_blank" rel="noreferrer"`));
    parts.push(link("stats", "/admin/stats", "\ud83d\udcca", "Statistiques"));
    parts.push(link("site", "/admin/site", "\ud83c\udfa8", "Personnalisation"));
    parts.push(link("monitoring", "/admin/monitoring", "\ud83d\udce1", "Monitoring"));
    parts.push(link("admin-planning", "/admin/planning", "\ud83d\uddd3\ufe0f", "Planning"));
    parts.push(link("admin-tiktok-export", "/admin/tiktok-export", "\ud83c\udfac", "Export TikTok"));
    parts.push(link("admin-setup", "/admin/setup", "\ud83d\udda5\ufe0f", "Mon setup"));
    parts.push(`<div class="side-sep"></div><div class="side-label">Equipe</div>`);
  }
  parts.push(side.who === "modo" ? link("modo", "/modo", "\ud83d\udcc5", "Planning") : link("modo", "/modo", "\ud83d\udee1\ufe0f", "Espace modo"));
  return `<aside class="side" aria-label="Menu">
    <a class="side-brand" href="${side.who === "admin" ? "/admin" : "/modo"}">${config.logoUrl ? `<img src="${escapeHtml(config.logoUrl)}" alt="" />` : ""}<span>${escapeHtml(config.title)}</span></a>
    ${parts.join("")}
    <div class="side-foot"><div class="side-sep"></div>${link("docs", "/documentation", "\ud83d\udcd6", "Documentation")}${link("logout", side.logout || "/logout", "\ud83d\udeaa", "Deconnexion")}</div>
  </aside>`;
}

function renderPage(title, content, { wide = false, side = null, seo = null } = {}) {
  const faviconUrl = getSiteConfig().faviconUrl;
  return `<!doctype html>
  <html lang="fr">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>${escapeHtml(title)}</title>
      ${renderSeoTags(title, seo)}
      ${faviconUrl ? `<link rel="icon" href="${escapeHtml(faviconUrl)}" />` : ""}
      <style>
        :root {
          --bg: #0b0d12;
          --panel: #161922;
          --ink: #eef0f5;
          --muted: #939aad;
          --line: #262b38;
          --accent: #6d5ef7;
          --accent-dark: #5a4bd6;
          --danger: #f0555f;
          --success: #3ddc84;
        }
        * { box-sizing: border-box; }
        body {
          margin: 0;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          color: var(--ink);
          background:
            radial-gradient(circle at top left, rgba(109, 94, 247, 0.18) 0, transparent 32%),
            radial-gradient(circle at bottom right, rgba(61, 220, 132, 0.08) 0, transparent 40%),
            linear-gradient(160deg, #0b0d12 0%, #0d1017 55%, #0f1219 100%);
          min-height: 100vh;
        }
        .shell {
          width: min(980px, calc(100% - 32px));
          margin: 40px auto;
        }
        .shell-wide {
          width: min(1400px, calc(100% - 48px));
        }
        /* Menu lateral (administration, espace modo) . */
        .app { display: grid; grid-template-columns: 236px minmax(0, 1fr); min-height: 100vh; }
        .app-main { width: auto; margin: 28px 28px 40px; min-width: 0; }
        .side { position: sticky; top: 0; height: 100vh; display: flex; flex-direction: column; gap: 4px; padding: 18px 12px; border-right: 1px solid var(--line); background: rgba(12, 14, 20, 0.92); z-index: 20; }
        .side-brand { display: flex; gap: 10px; align-items: center; padding: 4px 10px 16px; font-weight: 800; font-size: 1.05rem; color: var(--ink); text-decoration: none; }
        .side-brand img { width: 30px; height: 30px; border-radius: 8px; object-fit: cover; }
        .side-sep { height: 1px; margin: 8px 10px; background: var(--line); }
        .side-label { padding: 6px 10px 2px; font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
        .side-item { position: relative; }
        .side-link { display: flex; gap: 10px; align-items: center; padding: 9px 10px; border-radius: 10px; color: var(--ink); text-decoration: none; font-weight: 600; font-size: 15px; border-left: 3px solid transparent; }
        .side-link:hover, .side-item:focus-within > .side-link { background: rgba(255, 255, 255, 0.05); }
        .side-link.on { background: rgba(109, 94, 247, 0.18); color: #b9b0ff; border-left-color: var(--accent); }
        .side-ico { width: 20px; text-align: center; flex: 0 0 auto; }
        .side-foot { margin-top: auto; }
        @media (max-width: 860px) {
          .app { grid-template-columns: 1fr; }
          .side { position: sticky; height: auto; flex-direction: row; align-items: center; overflow-x: auto; padding: 8px 10px; border-right: 0; border-bottom: 1px solid var(--line); gap: 2px; }
          .side-brand { padding: 0 8px 0 0; }
          .side-brand span, .side-label, .side-sep { display: none !important; }
          .side-link { white-space: nowrap; padding: 8px 10px; border-left: 0; }
          .side-foot { margin-top: 0; }
          .app-main { margin: 18px 16px 32px; }
        }
        .card {
          background: rgba(22, 25, 34, 0.9);
          border: 1px solid var(--line);
          border-radius: 18px;
          padding: 24px;
          box-shadow: 0 12px 30px rgba(0, 0, 0, 0.35);
          margin-bottom: 20px;
        }
        .auth-card {
          max-width: 460px;
          margin: 80px auto;
        }
        .back-home-link {
          display: block;
          width: fit-content;
          margin: 18px auto 0;
          background: transparent;
          color: var(--muted);
          font-size: 13px;
          padding: 4px 8px;
        }
        .back-home-link:hover {
          background: transparent;
          color: var(--accent);
          text-decoration: underline;
        }
        .profile-card {
          position: relative;
          overflow: hidden;
          max-width: 480px;
          margin: 90px auto 24px;
          padding: 44px 36px;
          text-align: center;
          background: rgba(22, 25, 34, 0.92);
          border: 1px solid var(--line);
          border-radius: 28px;
          box-shadow: 0 24px 50px rgba(0, 0, 0, 0.45);
          animation: hero-rise 0.6s ease-out;
        }
        .hero-glow {
          position: absolute;
          inset: -60% -40% auto -40%;
          height: 260px;
          background: radial-gradient(circle, rgba(109, 94, 247, 0.35), transparent 70%);
          filter: blur(10px);
          animation: hero-glow-move 8s ease-in-out infinite;
          pointer-events: none;
        }
        .profile-logo {
          position: relative;
          display: block;
          width: 84px;
          height: 84px;
          margin: 0 auto 16px;
          border-radius: 50%;
          object-fit: cover;
          border: 3px solid var(--line);
          box-shadow: 0 8px 20px rgba(0, 0, 0, 0.4);
        }
        .hero-badge {
          position: relative;
          display: inline-block;
          padding: 6px 14px;
          border-radius: 999px;
          background: rgba(109, 94, 247, 0.16);
          color: #b6acff;
          font-size: 12px;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          margin-bottom: 18px;
        }
        .profile-card h1 {
          position: relative;
          font-size: 2.1rem;
          margin-bottom: 10px;
        }
        .profile-card p {
          position: relative;
          margin: 0 auto 8px;
        }
        @keyframes hero-rise {
          from {
            opacity: 0;
            transform: translateY(12px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        @keyframes hero-glow-move {
          0%, 100% {
            transform: translateX(-8%) scale(1);
          }
          50% {
            transform: translateX(8%) scale(1.15);
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .profile-card,
          .hero-glow {
            animation: none;
          }
        }
        .channels { position: relative; display: grid; gap: 12px; margin: 24px 0 18px; text-align: left; }
        .channels h2 { margin: 0; font-size: 1.15rem; text-align: center; }
        .about { position: relative; margin: 24px 0 6px; text-align: left; }
        .about h2 { margin: 0 0 8px; font-size: 1.15rem; }
        .about p { margin: 0 0 10px; }
        .channel-row { display: flex; align-items: center; gap: 14px; padding: 16px 18px; border: 1px solid rgba(255, 255, 255, 0.18); border-radius: 16px; color: #fff; text-decoration: none; transition: transform 0.15s ease, box-shadow 0.15s ease; }
        .channel-row:hover { transform: translateY(-2px); box-shadow: 0 12px 24px rgba(0, 0, 0, 0.35); }
        .channel-icon { flex: 0 0 auto; width: 32px; height: 32px; }
        .channel-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
        .channel-text strong, .channel-text small { display: block; }
        .links-list {
          position: relative;
          display: flex;
          flex-direction: column;
          gap: 12px;
          margin-top: 28px;
          text-align: left;
        }
        .link-row {
          display: flex;
          flex-direction: column;
          gap: 10px;
          padding: 12px 16px;
          border-radius: 16px;
          background: rgba(255, 255, 255, 0.03);
          border: 1px solid var(--line);
          text-decoration: none;
          color: var(--ink);
          transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease, background 0.15s ease;
        }
        .link-row-main {
          display: flex;
          align-items: center;
          gap: 14px;
        }
        .spotify-preview {
          display: flex;
          align-items: center;
          gap: 16px;
          padding: 6px;
          border-radius: 12px;
          background: linear-gradient(135deg, rgba(29, 185, 84, 0.1), rgba(29, 185, 84, 0.02));
        }
        .spotify-cover {
          flex: 0 0 auto;
          width: 64px;
          height: 64px;
          border-radius: 10px;
          object-fit: cover;
          box-shadow: 0 6px 16px rgba(0, 0, 0, 0.18);
          transition: transform 0.2s ease;
        }
        .link-row:hover .spotify-cover {
          transform: scale(1.05);
        }
        .spotify-text {
          display: flex;
          flex: 1;
          flex-direction: column;
          gap: 2px;
          min-width: 0;
        }
        .spotify-track-title {
          font-size: 16px;
          font-weight: 700;
          color: var(--ink);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .spotify-subtitle {
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.02em;
          color: #1db954;
        }
        .steam-cover {
          width: 100%;
          aspect-ratio: 460 / 215;
          border-radius: 10px;
          object-fit: cover;
          box-shadow: 0 6px 16px rgba(0, 0, 0, 0.18);
          transition: transform 0.2s ease;
        }
        .link-row:hover .steam-cover {
          transform: scale(1.02);
        }
        .steam-text {
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .steam-title {
          font-size: 16px;
          font-weight: 700;
          color: var(--ink);
        }
        .steam-subtitle {
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.02em;
          color: #66c0f4;
        }
        .link-row:hover {
          transform: translateY(-2px) scale(1.01);
          box-shadow: 0 12px 24px rgba(0, 0, 0, 0.3);
          border-color: var(--accent);
          background: rgba(255, 255, 255, 0.05);
        }
        .link-row-icon {
          position: relative;
          flex: 0 0 auto;
          width: 38px;
          height: 38px;
          border-radius: 50%;
          display: flex;
          align-items: center;
          justify-content: center;
          overflow: hidden;
        }
        .favicon-img {
          position: absolute;
          inset: 0;
          margin: auto;
          width: 20px;
          height: 20px;
          border-radius: 4px;
          object-fit: cover;
          background: #fff;
        }
        .link-row-icon svg {
          width: 20px;
          height: 20px;
        }
        .link-row-label {
          flex: 1;
          font-size: 14px;
          font-weight: 600;
        }
        .link-row-arrow {
          flex: 0 0 auto;
          color: var(--muted);
          font-size: 18px;
          transition: transform 0.15s ease;
        }
        .link-row:hover .link-row-arrow {
          transform: translateX(3px);
          color: var(--accent);
        }
        .site-footer {
          text-align: center;
          margin: 0 0 40px;
        }
        .footer-link {
          font-size: 12px;
          color: var(--muted);
          text-decoration: none;
          opacity: 0.7;
        }
        .footer-link:hover {
          opacity: 1;
          text-decoration: underline;
        }
        .tabs {
          position: relative;
          margin-top: 28px;
        }
        .tab-input {
          position: absolute;
          opacity: 0;
          width: 0;
          height: 0;
          pointer-events: none;
        }
        .tab-labels {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          justify-content: center;
          margin-bottom: 18px;
        }
        .tab-label {
          padding: 6px 14px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.06);
          color: var(--muted);
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          transition: background 0.15s ease, color 0.15s ease;
        }
        .tab-panel {
          display: none;
        }
        /* Onglets lateraux (administration) : colonne a gauche, contenu a droite. */
        .tabs-side { display: grid; grid-template-columns: 210px minmax(0, 1fr); gap: 18px; align-items: start; margin-top: 8px; }
        .tabs-side .tab-labels { flex-direction: column; flex-wrap: nowrap; justify-content: flex-start; gap: 4px; margin: 0; position: sticky; top: 16px; padding: 8px; border: 1px solid var(--line); border-radius: 14px; background: rgba(12, 14, 20, 0.6); }
        .tabs-side .tab-label { border-radius: 10px; padding: 9px 12px; font-size: 14px; }
        .tabs-side .tab-panels { min-width: 0; }
        @media (max-width: 760px) {
          .tabs-side { grid-template-columns: 1fr; }
          .tabs-side .tab-labels { flex-direction: row; overflow-x: auto; position: static; }
          .tabs-side .tab-label { white-space: nowrap; }
        }
        h1, h2, p {
          margin-top: 0;
        }
        p {
          color: var(--muted);
          line-height: 1.5;
        }
        .topbar {
          display: flex;
          justify-content: space-between;
          gap: 16px;
          align-items: center;
          margin-bottom: 20px;
        }
        .topbar-actions {
          display: flex;
          gap: 10px;
          align-items: center;
          flex-wrap: wrap;
        }
        .section-title {
          margin: 8px 4px 12px;
        }
        .group-card h3 {
          margin-bottom: 14px;
          padding-bottom: 10px;
          border-bottom: 1px solid var(--line);
          color: var(--accent);
        }
        .add-redirect-summary {
          cursor: pointer;
          font-size: 1.1rem;
          font-weight: 700;
          color: var(--accent);
          list-style: none;
        }
        .add-redirect-summary::-webkit-details-marker {
          display: none;
        }
        .add-redirect-summary::before {
          content: "+";
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 22px;
          height: 22px;
          margin-right: 8px;
          border-radius: 50%;
          background: var(--accent);
          color: #fff;
          font-size: 16px;
          transition: transform 0.15s ease;
        }
        .add-redirect[open] .add-redirect-summary::before {
          content: "\\2212";
        }
        .add-redirect .form-grid {
          margin-top: 20px;
        }
        .form-grid {
          display: grid;
          gap: 16px;
        }
        label span {
          display: block;
          font-size: 14px;
          margin-bottom: 8px;
          color: var(--muted);
        }
        .checkbox-label {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .checkbox-label input {
          width: auto;
        }
        .checkbox-label span {
          margin-bottom: 0;
        }
        .switch {
          position: relative;
          display: inline-flex;
          align-items: center;
          flex: 0 0 auto;
        }
        .switch input {
          position: absolute;
          opacity: 0;
          width: 44px;
          height: 24px;
          margin: 0;
          cursor: pointer;
        }
        .switch-track {
          width: 44px;
          height: 24px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.15);
          position: relative;
          transition: background 0.2s ease;
          pointer-events: none;
        }
        .switch-thumb {
          position: absolute;
          top: 2px;
          left: 2px;
          width: 20px;
          height: 20px;
          border-radius: 50%;
          background: #fff;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
          transition: transform 0.2s ease;
        }
        .switch input:checked + .switch-track {
          background: var(--accent);
        }
        .switch input:checked + .switch-track .switch-thumb {
          transform: translateX(20px);
        }
        .switch input:focus-visible + .switch-track {
          box-shadow: 0 0 0 3px rgba(109, 94, 247, 0.35);
        }
        input, button, .link-button {
          border-radius: 12px;
          font: inherit;
        }
        input, select, textarea[name="about"] {
          width: 100%;
          padding: 12px 14px;
          border: 1px solid var(--line);
          background: rgba(255, 255, 255, 0.04);
          color: var(--ink);
        }
        textarea[name="about"] { border-radius: 12px; font: inherit; resize: vertical; }
        select option {
          background: var(--panel);
          color: var(--ink);
        }
        input:focus, select:focus {
          outline: none;
          border-color: var(--accent);
          box-shadow: 0 0 0 3px rgba(109, 94, 247, 0.25);
        }
        input[type="checkbox"], input[type="radio"] {
          accent-color: var(--accent);
        }
        button, .link-button {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border: 0;
          background: var(--accent);
          color: #fff;
          padding: 12px 18px;
          cursor: pointer;
          text-decoration: none;
        }
        button:hover, .link-button:hover {
          background: var(--accent-dark);
        }
        .danger {
          background: var(--danger);
        }
        .warning {
          background: #fee75c;
          color: #4a3b00;
        }
        .warning:hover {
          background: #f5d942;
        }
        .warning-large {
          padding: 16px 24px;
          font-size: 1.05rem;
          font-weight: 700;
        }
        .secondary {
          background: rgba(255, 255, 255, 0.08);
          color: var(--ink);
        }
        .secondary:hover {
          background: rgba(255, 255, 255, 0.14);
        }
        .form-actions,
        .actions-cell {
          display: flex;
          gap: 10px;
          align-items: center;
          flex-wrap: nowrap;
          white-space: nowrap;
        }
        .actions-cell form {
          margin: 0;
        }
        .move-button {
          padding: 8px 12px;
          min-width: 36px;
        }
        .clicks-cell {
          font-weight: 700;
          font-variant-numeric: tabular-nums;
        }
        .status-ok {
          color: var(--success);
          font-weight: 700;
        }
        .status-missing {
          color: var(--danger);
          font-weight: 700;
        }
        .drag-handle {
          width: 20px;
          cursor: grab;
          color: var(--muted);
          letter-spacing: -2px;
          user-select: none;
        }
        .draggable-row.dragging {
          opacity: 0.4;
        }
        .group-order-list {
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .group-order-row {
          display: flex;
          align-items: center;
          gap: 12px;
          padding: 10px 14px;
          border: 1px solid var(--line);
          border-radius: 12px;
          background: rgba(255, 255, 255, 0.03);
        }
        .group-order-row.dragging {
          opacity: 0.4;
        }
        .group-order-label {
          flex: 1;
          font-weight: 600;
        }
        .group-rename-form {
          display: flex;
          flex: 1;
          gap: 8px;
          align-items: center;
        }
        .group-rename-input {
          flex: 1;
          font-weight: 600;
        }
        .group-order-actions {
          display: flex;
          gap: 8px;
        }
        .move-button[disabled] {
          opacity: 0.35;
          cursor: not-allowed;
        }
        .message {
          padding: 12px 14px;
          border-radius: 12px;
          margin-bottom: 16px;
        }
        .message.error {
          background: rgba(240, 85, 95, 0.15);
          color: #ffb3b9;
        }
        .message.success {
          background: rgba(61, 220, 132, 0.15);
          color: #8ff0b8;
        }
        .table-scroll {
          overflow-x: auto;
        }
        table {
          width: 100%;
          border-collapse: collapse;
        }
        th, td {
          text-align: left;
          padding: 14px 10px;
          border-top: 1px solid var(--line);
          vertical-align: top;
        }
        code {
          background: rgba(255, 255, 255, 0.08);
          color: var(--ink);
          padding: 2px 6px;
          border-radius: 6px;
        }
        a {
          color: #a89bff;
        }
        @media (max-width: 720px) {
          .shell {
            width: min(100% - 20px, 980px);
            margin: 20px auto;
          }
          .card {
            padding: 18px;
          }
          .topbar {
            flex-direction: column;
            align-items: stretch;
          }
          table, thead, tbody, tr, td, th {
            display: block;
          }
          thead {
            display: none;
          }
          tr {
            border-top: 1px solid var(--line);
            padding: 10px 0;
          }
          td {
            border: 0;
            padding: 8px 0;
          }
        }
      </style>
    </head>
    <body>
      ${
        side
          ? `<div class="app">${renderSideNav(side)}<main class="shell shell-wide app-main">${content}</main></div>`
          : `<main class="shell${wide ? " shell-wide" : ""}">${content}</main>`
      }
    </body>
  </html>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderTargetCell(target) {
  const parsedTarget = parseAbsoluteTarget(target);
  if (parsedTarget) {
    return `<a href="${escapeHtml(parsedTarget.toString())}" target="_blank" rel="noreferrer">${escapeHtml(target)}</a>`;
  }

  return `<code>${escapeHtml(target)}</code>`;
}
