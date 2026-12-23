"use strict";
// ============================================================================
// M3U Multi-Importer
//   1. l'accueil : un champ, où l'on décrit une playlist à une IA ou colle sa liste ; un .m3u la remplit aussi
//   2. l'app cherche chaque titre sur le service choisi, et la pochette se remplit de ce qu'elle trouve
//   3. elle crée la playlist avec les titres laissés allumés
// Les gestes et les animations sont dans ui.js, les textes dans i18n.js
// ============================================================================

// >>> À REMPLIR : les « Client ID » sont publics, on peut les écrire ici.
// >>> Ne JAMAIS écrire de « Client Secret », de clé API ou de token : ce fichier est visible par tous.
const SPOTIFY_CLIENT_ID = "faf3d11b40a14a5abc4ca2e53fa4e264";
const GOOGLE_CLIENT_ID = "";

const PROXY = "https://multim3uimporter.ce-b57.workers.dev"; // pour Qobuz et le modèle IA gratuit
const FREE_MODEL = "openai/gpt-oss-120b";

// ---------------------------------------------------------------- Outils
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const copy = async text => !!navigator.clipboard && navigator.clipboard.writeText(text).then(() => true, () => false);
const paste = async () => navigator.clipboard ? navigator.clipboard.readText().catch(() => "") : "";

const disk = {
  read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
  write(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } }, // stockage plein ou bloqué
  remove(key) { try { localStorage.removeItem(key); } catch { /* idem */ } },
  keys(prefix) { try { return Object.keys(localStorage).filter(k => k.startsWith(prefix)); } catch { return []; } }
};

const SETTINGS_KEY = "m3u_settings";
const DEFAULTS = {
  lang: "", platform: "spotify", tracks: "", textAlbums: false, // le texte de l'accueil, et son mode album
  current: "", kin: "", gone: [], plName: "", albumMode: false, // la playlist à l'écran : sa clé dans « Mes playlists », ses jumelles, les lignes qu'elle a perdues, son nom
  spClientId: "", ytClientId: "", qToken: "", qAppId: "798273057", dzReady: false, // le favori de Deezer a déjà servi ici
  server: { qobuz: false, google: "" }, // ce que le serveur permet : askServer
  aiPrompt: "", aiCount: 30, aiSource: "free", claudeKey: "", aiModels: {}, aiEfforts: {},
  aiLines: {}, aiSpares: [] // ses lignes venues d'une IA, { la ligne : telle que l'IA l'a écrite }, et leurs titres de réserve ; false : venue de Spotify
};
const settings = Object.assign({}, DEFAULTS, disk.read(SETTINGS_KEY) || importOldSettings());
const save = changes => { Object.assign(settings, changes); disk.write(SETTINGS_KEY, settings); };

// Reprend la clé Qobuz et les autres réglages de l'ancienne version, une seule fois
function importOldSettings() {
  const old = {};
  for (const key of ["aiPrompt", "aiCount", "qToken", "qAppId", "spClientId", "ytClientId"]) {
    try { const v = localStorage.getItem("m3u_" + key); if (v) old[key] = v; } catch { /* stockage bloqué */ }
  }
  return old;
}

function t(key, vars = {}) {
  const find = k => (I18N[settings.lang] || I18N.FR)[k] || I18N.FR[k], text = (vars.n === 1 && find(key + "1")) || find(key) || key; // « create1 » : la forme de « create » pour un seul titre
  return text.replace(/\{(\w+)\}/g, (m, name) => name in vars ? vars[name] : m);
}

// À l'écran, un guillemet ou un « : » ne passe pas seul à la ligne
const neat = text => text.replace(/« /g, "«\u00a0").replace(/ (?=[»:;?!])/g, "\u00a0");

function show(box, message, kind = "") {
  box.hidden = !message;
  box.textContent = message || "";
  box.className = "status " + kind;
}
const status = (message, kind) => show($("status"), message, kind); // « calm » : dit à qui écoute l'écran, pas affiché

function progress(done, total) {
  $("progress").hidden = !total;
  if (total) { $("progress").max = total; $("progress").value = done; }
}

// Deux écrans : « home », où l'on écrit, colle ou importe ; « list », la playlist. La pochette glisse de l'un à l'autre.
const onHome = () => document.body.dataset.screen === "home";
const screenNow = () => rows.length || busy === "ai" ? "list" : "home";
function go(screen = screenNow()) {
  if (document.body.dataset.screen !== screen) glide($("cover"), () => { document.body.dataset.screen = screen; scrollTo(0, 0); });
  renderCount();
  trail();
}

// Le geste « retour » du téléphone ramène de la playlist à l'accueil, au lieu de quitter l'app : elle a sa place dans l'historique
let leaving = false; // l'app vient de rendre cette place elle-même
function trail() {
  const there = history.state === "list";
  if (leaving || onHome() !== there) return;
  if (there) { leaving = true; history.back(); } else history.pushState("list", "");
}
addEventListener("popstate", () => {
  if (location.hash.startsWith("#qobuz=")) return; // un lien Qobuz vient d'arriver : receiveQobuz le lit et l'ôte de l'adresse d'abord
  const open = document.querySelector("dialog[open]");
  if (leaving || onHome()) leaving = false;
  else if (open) open.close();
  else if (!busy) leave();
  trail();
});

// Une seule opération à la fois : évite les playlists en double si on appuie deux fois
let busy = ""; // "", "ai", "check", "create" ou "other"
let stopAsked = false, busySince = 0;
function setBusy(what) {
  busy = what;
  stopAsked = false;
  busySince = Date.now();
  document.body.toggleAttribute("data-running", !!what && what !== "other");
  document.querySelectorAll("[data-lock], #results input, #results select, #results button").forEach(node => { node.disabled = !!what; });
  if (!what) progress(0, 0);
  renderBar();
}

// La capsule du bas ne montre que l'étape suivante. « Continuer » passe avant « Créer », qui passe avant « Ouvrir »
let lastBar = "";
function renderBar() {
  const home = onHome(), idle = !busy || busy === "other", text = $("tracks").value.trim(), writing = home && idle && !!text, done = !busy && started(), todo = toSearch(), picked = chosenTracks(), n = leftTracks(picked).length, gone = droppedTracks(picked).length, update = n > 0 || gone > 0 || renamed();
  const shown = {
    btnStop: !idle, btnFile: home && idle && !text, btnClear: writing,
    btnCheck: idle && (home ? !!text : todo > 0), btnCreate: idle && rows.length > unsearched() && (update || (!made && !todo)),
    openPlaylist: done && !(todo && update), btnNew: done && !update
  };
  for (const id in shown) $(id).hidden = !shown[id];
  $("wish").hidden = !writing;
  $("btnExport").hidden = !rows.length;
  const chosen = picked.length, x = service().label, some = chosen > 0 && update, linked = isConnected(settings.platform);
  $("btnCheck").className = "go press" + (home && !linked ? " second" : ""); // la connexion passe avant
  $("btnCheck").textContent = home ? nextStep() : !linked ? t("connect", { x }) : unsearched() < rows.length ? t("resume", { n: todo }) : toCheck(todo);
  $("btnCreate").disabled = !!busy || !some;
  $("btnCreate").className = "go press" + (todo ? " second" : "");
  $("btnCreate").replaceChildren(...!some ? [t("create0")] : started() ? [t("update", { x })] : [t("create"), el("span", { textContent: t("nTracks", { n }) })]);
  $("openPlaylist").className = "go press" + (todo || update ? " second" : "");
  $("openPlaylist").lastElementChild.textContent = t("openIn", { x });
  if (started()) $("openPlaylist").href = made.url;
  // Sous le nom : ce que la playlist deviendra, puis où elle est
  const changes = [gone && t("toDrop", { n: gone }), n && t("toAdd", { n }), renamed() && t("toRename")].filter(Boolean).join(", "), all = rows.length ? counted(rows.length) : "";
  const doubt = inState("check"), missing = inState("none");
  const plan = [chosen && t("forX", { n: chosen, x }), doubt && t("doubt", { n: doubt }), missing && t("missing", { n: missing })].filter(Boolean).join(", ");
  $("summary").textContent = !linked && todo ? t("linkFirst", { x, n: all }) : started() && (update || !todo) ? changes || t("inX", { n: made.done.length, x }) : plan || all;
  $("summary").className = done && update ? "todo" : done && !todo ? "done" : "";
  const bar = Object.keys(shown).filter(id => shown[id]).join();
  if (lastBar && bar !== lastBar) { $("dock").classList.remove("beat"); void $("dock").offsetWidth; $("dock").classList.add("beat"); }
  lastBar = bar;
}

// Le bouton de l'accueil dit ce qu'il va faire
function nextStep() {
  if (!asks()) return toCheck(splitList($("tracks").value).length);
  return settings.aiSource === "plan" ? t("askMine") : t(albumsWanted() ? "generateAlbums" : "generateN", { n: aiCount() });
}
const toCheck = n => t(albumsWanted() ? "checkAlbums" : "checkN", { n });
const counted = n => t(albumsWanted() ? "nAlbums" : "nTracks", { n });

// code : le statut HTTP, 0 sans réponse. refused : le service refuse ce titre-là, les autres peuvent passer ;
// toute autre erreur arrête la recherche ou l'ajout, qui reprendra plus tard.
class ApiError extends Error {
  constructor(message, code, refused = false) { super(message); this.code = code; this.refused = refused; }
}
class Stopped extends Error {} // l'utilisateur a touché « Arrêter » pendant une attente

async function request(url, options) {
  try { return await fetch(url, options); }
  catch (e) { if (e.name === "AbortError") throw e; throw new ApiError(t("network"), 0); }
}

const httpError = (res, reason) => "HTTP " + res.status + (reason ? " : " + reason : "");

async function readBody(res) {
  const text = await res.text().catch(e => { if (e.name === "AbortError") throw e; throw new ApiError(t("network"), 0); });
  let data = {};
  try { data = JSON.parse(text) || {}; } catch { /* réponse vide ou en texte simple */ }
  const reason = (data.error && data.error.message) || data.message || text.slice(0, 200);
  return { data, reason: String(reason || "").replace(/<[^>]+>/g, "").trim() };
}

// ---------------------------------------------------------------- Connexions
// Aucun « Client Secret » ne passe par l'app. Un seul mot de passe y passe, celui de Qobuz, si le serveur le permet : loginQobuz.
//   Spotify et OpenRouter : code + PKCE. Google : token d'environ 1 h.
const LOGIN = {
  spotify: {
    url: "https://accounts.spotify.com/authorize", site: "Spotify", pkce: true, clientId: () => settings.spClientId || SPOTIFY_CLIENT_ID,
    query: () => ({ client_id: LOGIN.spotify.clientId(), redirect_uri: pageUrl(), scope: "playlist-modify-private", response_type: "code" }),
    async finish(get, pending) {
      await spotifyToken(pending.clientId, { grant_type: "authorization_code", code: get("code"), redirect_uri: pageUrl(), code_verifier: pending.verifier });
      // Spotify laisse se connecter un compte non inscrit, puis refuse tout : autant le savoir ici
      await api("spotify", SP + "/me").catch(e => { if (e.code === 403) { logout("spotify"); throw e; } });
    }
  },
  ytmusic: {
    url: "https://accounts.google.com/o/oauth2/v2/auth", site: "Google", ownId: true, clientId: () => settings.ytClientId || GOOGLE_CLIENT_ID || settings.server.google,
    get note() { return oneTap("ytmusic") ? "googleNote" : "googleIntro"; },
    query: () => ({ client_id: LOGIN.ytmusic.clientId(), redirect_uri: pageUrl(), scope: "https://www.googleapis.com/auth/youtube", response_type: "token" }),
    finish: get => disk.write(authKey("ytmusic"), { token: get("access_token"), exp: Date.now() + (Number(get("expires_in") || 3600) - 60) * 1000 })
  },
  openrouter: {
    url: "https://openrouter.ai/auth", site: "OpenRouter", pkce: true,
    // La clé OpenRouter dépense de l'argent : plafond et date de fin proposés, que chacun peut changer là-bas
    query: () => ({ callback_url: pageUrl(), key_label: "M3U Multi-Importer", limit: "5", expiration: "90-days" }),
    async finish(get, pending) {
      const res = await request("https://openrouter.ai/api/v1/auth/keys", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: get("code"), code_verifier: pending.verifier, code_challenge_method: "S256" })
      });
      const { data, reason } = await readBody(res);
      if (!res.ok || !data.key) throw new Error(reason || "HTTP " + res.status);
      disk.write(authKey("openrouter"), { token: data.key });
    }
  },
  // Une clé collée par la personne : key est le réglage, et le champ, où elle vit
  qobuz: { key: "qToken", get note() { return settings.server.qobuz ? "qobuzPassOnce" : "qobuzOnce"; } },
  // Relié tant que son onglet est ouvert : rien à garder
  deezer: { live: () => !!bridge && !bridge.page.closed, end: leaveDeezer, get note() { return settings.dzReady ? "deezerAgain" : "deezerNote"; }, go: () => settings.dzReady && openDeezer() },
  claude: { key: "claudeKey" }
};
const labelOf = name => SERVICES[name] ? SERVICES[name].label : LOGIN[name].site;
const PENDING_KEY = "m3u_login_pending";
const authKey = name => "m3u_auth_" + name;
// Doit être identique à l'adresse déclarée chez Spotify et Google, avec le « / » final
const pageUrl = () => location.origin + location.pathname.replace(/index\.html$/, "");

function isConnected(name) {
  if (LOGIN[name].live) return LOGIN[name].live();
  if (LOGIN[name].key) return !!settings[LOGIN[name].key];
  const auth = disk.read(authKey(name));
  return !!auth && (!!auth.refresh || !auth.exp || auth.exp > Date.now());
}

// Vrai quand le service peut se connecter d'un bouton, ou l'est déjà ; sinon, « openLink » montre comment le relier
const oneTap = name => !!LOGIN[name].clientId && !!LOGIN[name].clientId();
const direct = (name = settings.platform) => isConnected(name) || oneTap(name);

function randomString(length) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), b => chars[b % 64]).join("");
}

async function sha256url(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// next : ce que l'app reprend toute seule au retour, « check » ou « ai »
async function login(name, next = "") {
  const conf = LOGIN[name], state = randomString(32), verifier = randomString(64);
  disk.write(PENDING_KEY, { name, state, verifier, clientId: conf.clientId && conf.clientId(), next, at: Date.now() });
  const q = new URLSearchParams({ state, ...conf.query() });
  if (conf.pkce) { q.set("code_challenge_method", "S256"); q.set("code_challenge", await sha256url(verifier)); }
  location.assign(conf.url + "?" + q);
}

function logout(name) {
  const { key, end } = LOGIN[name];
  if (end) end(); else if (key) { save({ [key]: "" }); disk.remove("m3u_" + key); } else disk.remove(authKey(name)); // et la copie laissée par l'ancienne version
  renderAccount();
}

// Ouvre la page du service, ou montre comment le relier
const connect = (name, next) => {
  if (oneTap(name)) { login(name, next); return; }
  openLink(name, "", next);
  if (LOGIN[name].go) LOGIN[name].go(); // le favori est posé : il ne reste qu'à le cliquer là-bas
};

async function spotifyToken(clientId, params, oldRefresh) {
  const res = await request("https://accounts.spotify.com/api/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, ...params })
  });
  const { data, reason } = await readBody(res);
  if (!res.ok) throw Object.assign(new ApiError(data.error_description || reason || "HTTP " + res.status, res.status), { oauth: data.error });
  disk.write(authKey("spotify"), {
    clientId, token: data.access_token, refresh: data.refresh_token || oldRefresh, exp: Date.now() + (data.expires_in - 60) * 1000
  });
  return data.access_token;
}

// Un compte vient d'être relié : l'app le dit, et ce qui attendait la connexion repart
// Relié par un onglet : le fermer coupe tout
const linkedTo = name => t(LOGIN[name].live ? "connectedTab" : "connected", { x: labelOf(name) });
async function linked(name, next) {
  status(linkedTo(name), onHome() && name === settings.platform ? "calm" : ""); // l'accueil le montre déjà
  renderAccount();
  if (next === "ai") openAi();
  if (next === "check" && settings.platform === name && (rows.length || $("tracks").value.trim() && !asks())) await checkTracks(); // la playlist qui l'attendait a pu être quittée
}

async function finishLogin() {
  const q = new URLSearchParams(location.search), h = new URLSearchParams(location.hash.slice(1));
  const get = key => q.get(key) || h.get(key);
  if (!get("code") && !get("access_token") && !get("error")) return;
  const pending = disk.read(PENDING_KEY);
  disk.remove(PENDING_KEY);
  history.replaceState(null, "", pageUrl()); // retire le code ou le token de l'adresse
  if (!pending) { status(t("loginLost"), "bad"); return; } // partie d'ailleurs, par exemple de l'app de l'écran d'accueil
  try {
    if (get("error") === "access_denied") throw new Error(t("loginDenied")); // OpenRouter refuse sans rendre « state »
    if (pending.state !== get("state") || Date.now() - pending.at > 15 * 60000) throw new Error(t("loginExpired"));
    if (get("error")) throw new Error(get("error"));
    await LOGIN[pending.name].finish(get, pending);
  } catch (e) {
    status(e.code === 403 ? e.message : t("loginKo", { x: labelOf(pending.name), e: e.message }), "bad");
    return;
  }
  await linked(pending.name, pending.next);
}

// Spotify peut annuler l'ancien « refresh token » dès qu'il a servi : les recherches parallèles, et les autres onglets,
// partagent donc un seul renouvellement
let refreshing = null;
function refreshSpotify() {
  const renew = async () => {
    const auth = disk.read(authKey("spotify")) || {}; // un autre onglet vient peut-être de le renouveler
    if (auth.exp > Date.now()) return auth.token;
    return spotifyToken(auth.clientId, { grant_type: "refresh_token", refresh_token: auth.refresh }, auth.refresh);
  };
  refreshing = refreshing || (navigator.locks ? navigator.locks.request("m3u_refresh", renew) : renew()).finally(() => { refreshing = null; });
  return refreshing;
}

async function getToken(name) {
  const auth = disk.read(authKey(name));
  if (auth && (!auth.exp || auth.exp > Date.now())) return auth.token;
  if (auth && auth.refresh) {
    try { return await refreshSpotify(); }
    catch (e) {
      if (e.oauth !== "invalid_grant") throw e;
      const newer = disk.read(authKey(name)); // Safari montre avec retard ce qu'un autre onglet vient d'écrire
      if (newer && newer.token !== auth.token) return newer.token;
    }
  }
  logout(name);
  throw new ApiError(t("needLogin", { x: labelOf(name) }), 401);
}

// Un service qui demande de ralentir fait attendre toutes ses requêtes, pas seulement celle qu'il a refusée
const lanes = {};
async function turn(name) {
  const lane = lanes[name] = lanes[name] || { until: 0, gap: 0 };
  while (lane.until > Date.now()) {
    if (stopAsked) throw new Stopped();
    await sleep(Math.min(200, lane.until - Date.now()));
  }
  if (lane.gap > 20) lane.until = Date.now() + lane.gap;
  return lane;
}

// Envoie une requête à un service musical : attend et réessaie quand c'est sans risque, sinon traduit le refus.
// Un ajout (« write ») n'est jamais renvoyé après une erreur du serveur : il est peut-être déjà fait. Un retrait ou un nouveau
// nom, faits deux fois, ne changent rien de plus.
async function call(name, write, send) {
  const { label, quota, busyCodes = [], refusal = () => null } = SERVICES[name];
  for (let attempt = 0; ; attempt++) {
    const lane = await turn(name);
    const res = await send();
    const { data, reason } = await readBody(res);
    if (res.ok) { lane.gap *= 0.95; return data; }
    const why = JSON.stringify(data.error || ""), message = httpError(res, reason);
    if (quota && /QUOTA_EXCEEDED|quotaExceeded|dailyLimit/i.test(why)) throw new ApiError(t(quota), 429);
    const slow = res.status === 429 || /rateLimitExceeded/i.test(why) || busyCodes.includes(res.status);
    const after = res.headers.get("Retry-After"), wait = Number(after) || 2 ** attempt; // Spotify ne laisse pas toujours lire cet en-tête
    const tries = slow ? 4 : res.status >= 500 && !write ? 2 : 0;
    if (attempt < tries && wait <= 30) {
      if (slow) lane.gap = 500; // puis deux requêtes par seconde, et de plus en plus vite tant que le service suit
      lane.until = Math.max(lane.until, Date.now() + wait * 1000);
      if (busy && wait >= 2) status(t("waiting", { x: label, n: wait }));
      continue;
    }
    if (slow) throw new ApiError(after ? t("slow", { x: label, n: Math.max(1, Math.ceil(wait / 60)) }) : t("slowLater", { x: label }), 429);
    if (res.status >= 500) throw new ApiError(t("down", { x: label, e: message }), res.status);
    if (res.status === 401 && LOGIN[name].key) logout(name); // une clé morte ne laisse pas croire que le compte est relié
    const said = refusal(res, { why, reason, message });
    if (said) throw new ApiError(...said);
    if (res.status === 401) {
      logout(name);
      throw new ApiError(t("needLogin", { x: label }), 401);
    }
    throw new ApiError(message, res.status, [400, 404, 409, 422].includes(res.status));
  }
}

const api = (name, url, body, method = body ? "POST" : "GET") => call(name, method === "POST", async () => {
  const headers = { Authorization: "Bearer " + await getToken(name) };
  if (body) headers["Content-Type"] = "application/json";
  return request(url, { method, headers, body: body && JSON.stringify(body) });
});

const askQobuz = (path, params, post, token = settings.qToken, appId = settings.qAppId) => {
  const target = "https://www.qobuz.com/api.json/0.2" + path + (post ? "" : "?" + new URLSearchParams(params));
  const headers = { "X-App-Id": appId };
  if (token) headers["X-User-Auth-Token"] = token;
  if (post) headers["Content-Type"] = "application/x-www-form-urlencoded";
  return request(PROXY + "/?url=" + encodeURIComponent(target), { method: post ? "POST" : "GET", headers, body: post ? String(new URLSearchParams(params)) : undefined });
};
const qobuz = (path, params, post) => call("qobuz", post, () => askQobuz(path, params, post));

// ---------------------------------------------------------------- Le pont vers Deezer
// Deezer n'accepte plus aucune app. Un favori, cliqué sur son site, relaie donc les demandes d'ici : elles partent de la page de
// Deezer, avec la session de la personne, qui n'en sort jamais. Le pont tient tant que cet onglet reste ouvert.
const DEEZER = "https://www.deezer.com";
let bridge = null; // l'onglet de Deezer, et les demandes qui attendent sa réponse : { page, waiting: Map(numéro → { done, fail }), watch }
let lastAsk = 0;
const DEEZER_REFUSALS = { NEED_USER_AUTH_REQUIRED: 401, PERMISSION_ERROR: 410, ERROR_PERMS: 410, ERROR_DATA_EXISTS: 409, QUOTA_ERROR: 403 }; // tous arrivent en HTTP 200

// Rend ce que rendrait « fetch » : les attentes, les essais et les refus sont alors ceux des autres services
async function askDeezer(method, params, write) {
  if (!isConnected("deezer")) throw new ApiError(t("needLogin", { x: "Deezer" }), 401);
  const n = ++lastAsk, { page, waiting } = bridge;
  const late = setTimeout(loseDeezer, 30000);
  const { s, b } = await new Promise((done, fail) => {
    waiting.set(n, { done, fail });
    page.postMessage({ n, m: method, p: params }, DEEZER);
  }).catch(() => { throw new ApiError(t("deezerGone"), write ? 0 : 401); }) // 0 : peut-être fait
    .finally(() => { clearTimeout(late); waiting.delete(n); });
  if (!s) throw new ApiError(t("network"), 0);
  const [name, text] = Object.entries((b && b.error) || {})[0] || [];
  if (!name) return new Response(JSON.stringify({ results: b && b.results }), { status: s });
  const signedOut = name === "PERMISSION_ERROR" && /^0 /.test(text); // « 0 is not allowed… » : personne n'est connecté
  return new Response(JSON.stringify({ error: { message: name + " " + text } }), { status: signedOut ? 401 : DEEZER_REFUSALS[name] || 400 });
}
const deezer = async (method, params, write) => (await call("deezer", write, () => askDeezer(method, params, write))).results;
const deezerPlaylist = (id, nb = 1) => deezer("deezer.pagePlaylist", { playlist_id: id, lang: "fr", nb, start: 0, tab: 0, header: true });

// ---------------------------------------------------------------- Services musicaux
// Un titre : { id, title, artist }. ref() reconnaît un lien ou un ID et renvoie { kind, id }.
// drop() retire des titres d'une playlist ; un titre qui n'y est déjà plus n'est pas une erreur.
const SP = "https://api.spotify.com/v1", YT = "https://www.googleapis.com/youtube/v3";
const names = list => (list || []).map(a => a.name).join(", ");
const onSale = x => x.streamable !== false && x.displayable !== false; // Qobuz montre aussi des titres retirés
const unescapeHtml = s => new DOMParser().parseFromString(s, "text/html").documentElement.textContent;

// Chaque résultat porte l'adresse de sa pochette, « img », de 200 points de large ou plus quand le service en a une
const spotifyArt = images => { const by = (images || []).slice().sort((a, b) => a.width - b.width); return by.length ? { img: (by.find(x => x.width >= 200) || by[by.length - 1]).url } : {}; };
const qobuzArt = (x = {}) => { const { small, large } = x.image || {}; return small || large ? { img: small || large } : {}; };
const deezerArt = x => x.ALB_PICTURE ? { img: `https://cdn-images.dzcdn.net/images/cover/${x.ALB_PICTURE}/250x250-000000-80-0-0.jpg` } : {};
const deezerTrack = x => ({ id: String(x.SNG_ID), title: (x.SNG_TITLE + " " + (x.VERSION || "")).trim(), artist: (x.ARTISTS || []).map(a => a.ART_NAME).join(", ") || x.ART_NAME, ...deezerArt(x) });
const youtubeArt = (x = {}) => x.default ? { img: (x.medium || x.default).url } : {};

const artistField = artist => `artist:"${artist.replace(/"/g, "")}"`; // chercher dans le seul nom de l'artiste, chez Spotify et Deezer
// link : ce qu'un lien du service a donné ; number : la forme d'un numéro écrit seul
const refOf = (link, s, number) => link ? { kind: link[1].toLowerCase(), id: link[2] } : number.test(s) ? { kind: "track", id: s } : null;

const SERVICES = {
  spotify: {
    label: "Spotify", albums: true, quota: "spQuota",
    // « not registered » : un compte à ajouter ; toute autre raison se lit à la suite
    refusal: ({ status }, { reason, message }) => status === 403 && /scope/i.test(reason) ? [t("spotifyPublic"), 403] : status === 403 && [t("spotify403") + (/regist/i.test(reason) ? "" : ` (${message})`), 403],
    ref(s) {
      const m = s.match(/^spotify:(track|album):([A-Za-z0-9]{22})$/) || s.match(/^(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album)\/([A-Za-z0-9]{22})(?:[/?#]|$)/i);
      if (m) return { kind: m[1].toLowerCase(), id: m[2] };
      return /^[A-Za-z0-9]{22}$/.test(s) ? { kind: "track", id: s } : null;
    },
    async search(query, album) {
      const r = await api("spotify", SP + "/search?" + new URLSearchParams({ type: album ? "album" : "track", limit: 10, q: query.slice(0, 250) }));
      return ((r[album ? "albums" : "tracks"] || {}).items || []).filter(Boolean).map(x => ({ id: x.id, title: x.name, artist: names(x.artists), ...spotifyArt(album ? x.images : (x.album || {}).images) }));
    },
    byArtist: artistField,
    async albumTracks(id) {
      const out = [];
      for (let url = `${SP}/albums/${id}/tracks?limit=50`; url;) {
        const r = await api("spotify", url);
        out.push(...r.items.map(x => ({ id: x.id, title: x.name, artist: names(x.artists) })));
        url = r.next;
      }
      return out;
    },
    async create(name) {
      const r = await api("spotify", SP + "/me/playlists", { name, public: false });
      return { id: r.id, url: "https://open.spotify.com/playlist/" + r.id };
    },
    batch: 100,
    add: (playlist, ids) => api("spotify", `${SP}/playlists/${playlist}/items`, { uris: ids.map(id => "spotify:track:" + id) }),
    drop: (playlist, ids) => api("spotify", `${SP}/playlists/${playlist}/items`, { items: ids.map(id => ({ uri: "spotify:track:" + id })) }, "DELETE"),
    rename: (playlist, name) => api("spotify", `${SP}/playlists/${playlist}`, { name }, "PUT"),
    trackUrl: id => "https://open.spotify.com/track/" + id
  },

  ytmusic: {
    label: "YouTube Music", albums: false, artistInTitle: true, quota: "ytQuota", busyCodes: [409],
    refusal: (res, { why }) => /youtubeSignupRequired/.test(why) ? [t("ytSignup"), 403] : /playlistNotFound/.test(why) && [t("plGone", { x: "YouTube Music" }), 410],
    ref(s) {
      const m = s.match(/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?youtube\.com\/watch\?(?:[^#]*&)?v=([\w-]{11})(?:[&#]|$)/i) || s.match(/^(?:https?:\/\/)?youtu\.be\/([\w-]{11})(?:[/?#]|$)/i);
      if (m) return { kind: "track", id: m[1] };
      // Onze signes qui ne se lisent pas comme des mots (« Radioactive ») : le numéro d'une vidéo dans une liste ; seuls, plutôt une demande (« Eurodance90 »)
      return /^(?!(?:[A-Z]?[a-z]+|[A-Z]+)(?:[_-](?:[A-Z]?[a-z]+|[A-Z]+))*$)[\w-]{11}$/.test(s) ? { kind: "track", id: s, loose: true } : null;
    },
    async search(query) {
      const r = await api("ytmusic", YT + "/search?" + new URLSearchParams({ part: "snippet", type: "video", videoCategoryId: 10, maxResults: 10, q: query }));
      return (r.items || []).map(x => ({ id: x.id.videoId, title: unescapeHtml(x.snippet.title), artist: unescapeHtml(x.snippet.channelTitle).replace(/ - Topic$|VEVO$/, ""), bonus: / - Topic$/.test(x.snippet.channelTitle) ? 0.005 : 0, ...youtubeArt(x.snippet.thumbnails) }));
    },
    async create(name) {
      const r = await api("ytmusic", YT + "/playlists?part=snippet,status", { snippet: { title: name }, status: { privacyStatus: "private" } });
      return { id: r.id, url: "https://music.youtube.com/playlist?list=" + r.id };
    },
    batch: 1,
    add: (playlist, ids) => api("ytmusic", YT + "/playlistItems?part=snippet", { snippet: { playlistId: playlist, resourceId: { kind: "youtube#video", videoId: ids[0] } } }),
    async places(playlist) {
      const list = [];
      for (let pageToken = ""; pageToken !== undefined;) {
        const r = await api("ytmusic", YT + "/playlistItems?" + new URLSearchParams({ part: "snippet", playlistId: playlist, maxResults: 50, pageToken }));
        list.push(...(r.items || []).map(x => [x.snippet.resourceId.videoId, x.id]));
        pageToken = r.nextPageToken;
      }
      return list;
    },
    drop: (playlist, [place]) => api("ytmusic", YT + "/playlistItems?id=" + encodeURIComponent(place), null, "DELETE").catch(e => { if (e.code !== 404) throw e; }),
    async rename(playlist, title) { // la description, absente de l'envoi, s'effacerait
      const { items: [now] = [] } = await api("ytmusic", YT + "/playlists?" + new URLSearchParams({ part: "snippet", id: playlist }));
      if (!now) throw new ApiError(t("plGone", { x: this.label }), 410);
      await api("ytmusic", YT + "/playlists?part=snippet", { id: playlist, snippet: { title, description: now.snippet.description } }, "PUT");
    },
    trackUrl: id => "https://music.youtube.com/watch?v=" + id
  },

  qobuz: {
    label: "Qobuz", albums: true,
    refusal: ({ status, url }, { why, reason, message }) => status === 401 ? [t("qobuzKo"), 401]
      : /Host not allowed/.test(why) ? [t("proxyOld"), 403] // le serveur de l'app date d'avant ce geste
      : status === 404 && url.includes(encodeURIComponent("/playlist/")) ? [t("plGone", { x: "Qobuz" }), 410]
      : /app_id/i.test(reason) && [message, status], // refusé pour un titre, il l'est pour tous
    ref(s) {
      const m = s.match(/^(?:https?:\/\/)?(?:play|open|www)\.qobuz\.com\/(?:[a-z]{2}-[a-z]{2}\/)?(track|album)\/(?:[^/?#]+\/)*([A-Za-z0-9]+)(?:[?#]|$)/i);
      if (m) return { kind: m[1].toLowerCase(), id: m[2] };
      return /^\d{5,12}$/.test(s) ? { kind: "track", id: s } : null;
    },
    async search(query, album) {
      if (album) {
        const r = await qobuz("/album/search", { query, limit: 10 });
        return ((r.albums || {}).items || []).map(x => ({ id: String(x.id), title: x.title, artist: (x.artist || {}).name || "", ...qobuzArt(x) }));
      }
      const r = await qobuz("/track/search", { query, limit: 10 });
      return ((r.tracks || {}).items || []).filter(onSale).map(x => ({ id: String(x.id), title: x.title + (x.version ? ` (${x.version})` : ""), artist: (x.performer || {}).name || "", ...qobuzArt(x.album) }));
    },
    byArtist: artist => artist,
    async albumTracks(id) {
      const r = await qobuz("/album/get", { album_id: id });
      return ((r.tracks || {}).items || []).filter(onSale).map(x => ({ id: String(x.id), title: x.title, artist: (x.performer || r.artist || {}).name || "" }));
    },
    async create(name) {
      const r = await qobuz("/playlist/create", { name, description: "", is_public: "false", is_collaborative: "false" }, true);
      return { id: r.id, url: "https://play.qobuz.com/playlist/" + r.id };
    },
    batch: 50, noDoubles: true,
    // no_duplicate refuse tout le lot (409) si un seul titre y est déjà : seul, ce titre-là est donc bien en place
    add: (playlist, ids) => qobuz("/playlist/addTracks", { playlist_id: playlist, track_ids: ids.join(","), no_duplicate: "true" }, true),
    async places(playlist) {
      const list = [];
      for (let offset = 0, total = 1; offset < total; offset += 500) {
        const { tracks } = await qobuz("/playlist/get", { playlist_id: playlist, extra: "tracks", limit: 500, offset });
        total = tracks.total;
        list.push(...tracks.items.map(x => [String(x.id), x.playlist_track_id]));
      }
      return list;
    },
    drop: (playlist, places) => qobuz("/playlist/deleteTracks", { playlist_id: playlist, playlist_track_ids: places.join(",") }, true),
    rename: (playlist, name) => qobuz("/playlist/update", { playlist_id: playlist, name }, true),
    remove: playlist => qobuz("/playlist/delete", { playlist_id: playlist }, true),
    trackUrl: id => "https://play.qobuz.com/track/" + id
  },

  deezer: {
    label: "Deezer", albums: true,
    refusal: ({ status }, { reason }) => status === 410 ? [t("plGone", { x: "Deezer" }), 410] : status === 403 ? [t("plFull", { x: "Deezer" }), 403]
      : status === 400 && ["Deezer : " + reason, 400, true],
    ref(s) {
      return refOf(s.match(/^(?:https?:\/\/)?(?:www\.)?deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(track|album)\/(\d+)(?:[/?#]|$)/i), s, /^\d{5,12}$/);
    },
    async search(query, album) {
      const { data = [] } = await deezer("search.music", { query, filter: "ALL", output: album ? "ALBUM" : "TRACK", start: 0, nb: 10 });
      return data.map(x => album ? { id: String(x.ALB_ID), title: x.ALB_TITLE, artist: x.ART_NAME, ...deezerArt(x) } : deezerTrack(x));
    },
    byArtist: artistField,
    albumTracks: async id => (await deezer("song.getListByAlbum", { alb_id: id, nb: -1, start: 0 })).data.map(deezerTrack),
    async create(title) {
      const id = String(await deezer("playlist.create", { title, description: "", status: 1, songs: [] }, true)); // 1 : privée
      return { id, url: DEEZER + "/playlist/" + id };
    },
    batch: 100, noDoubles: true,
    // Comme Qobuz : un seul titre déjà là refuse tout le lot ; seul, il est donc bien en place. Pour tout autre refus, la
    // playlist a peut-être disparu : la lire le dit
    add: (playlist, ids) => deezer("playlist.addSongs", { playlist_id: playlist, songs: ids.map(id => [id, 0]), offset: -1 }, true).catch(async e => {
      if (e.code === 400) await deezerPlaylist(playlist);
      throw e;
    }),
    places: async playlist => (await deezerPlaylist(playlist, 10000)).SONGS.data.map(x => [String(x.SNG_ID), String(x.SNG_ID)]),
    drop: (playlist, ids) => deezer("playlist.deleteSongs", { playlist_id: playlist, songs: ids.map(id => [id, 0]) }),
    async rename(playlist, title) { // l'envoi remplace aussi ce qu'il ne dit pas
      const { DATA } = await deezerPlaylist(playlist);
      await deezer("playlist.update", { playlist_id: playlist, title, description: DATA.DESCRIPTION || "", status: DATA.STATUS });
    },
    remove: playlist => deezer("playlist.delete", { playlist_id: playlist }),
    trackUrl: id => DEEZER + "/track/" + id
  }
};
const service = () => SERVICES[settings.platform];
const SPOTIFY_LINK = /^(https?:\/\/open\.spotify\.com\/|spotify:)/i;
const isLink = s => /^(https?:\/\/|spotify:)/i.test(s);
const albumsWanted = () => service().albums && (rows.length ? settings.albumMode : settings.textAlbums);
const fullName = x => x.artist ? x.artist + " - " + x.title : x.title;

// ---------------------------------------------------------------- Lecture de la liste
// Une piste par ligne ; plusieurs par ligne seulement si ce sont toutes des liens ou des ID,
// pour ne pas couper « Earth, Wind & Fire - September »
function splitList(raw) {
  const out = [];
  for (const line of raw.split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    const parts = line.split(/[\s,;]+/).filter(Boolean);
    if (parts.every(p => service().ref(p))) out.push(...parts); else out.push(line);
  }
  return [...new Set(out)];
}

// Les IA et les pages web glissent des espaces et des tirets spéciaux, qui font rater la recherche
const plain = s => s.replace(/[\u00a0\u2007\u2009\u202f]/g, " ").replace(/[\u2010\u2011]/g, "-").replace(/[\u2018\u2019]/g, "'");
const cleanLine = s => plain(s).replace(/^\s*(?:[-*•]|\d{1,3}\s*[.)])\s+/, "").replace(/\*\*/g, "").replace(/\s+[–—-]\s+/g, " - ").trim();

const normalize = s => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['’`]/g, "").replace(/&/g, " and ");
const STOP = new Set(["the", "a", "and", "le", "la", "les", "de", "des", "du", "feat", "ft", "featuring", "with"]);
const ROMAN = new Map([["ii", "2"], ["iii", "3"], ["iv", "4"], ["vi", "6"], ["vii", "7"], ["viii", "8"], ["ix", "9"]]);
function words(s) {
  const all = normalize(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(w => ROMAN.get(w) || w);
  const useful = all.filter(w => !STOP.has(w));
  return useful.length ? useful : all.length ? all : normalize(s).split(/\s+/).filter(Boolean); // « ÷ » ou « ? » est un titre
}
const lineWords = line => line.split(" - ").flatMap(x => words(x));
function coverage(wanted, ...given) {
  const w = words(wanted), g = new Set(given.flatMap(x => words(x)));
  return w.length ? w.filter(x => g.has(x)).length / w.length : 0;
}
const numbers = s => words(s).filter(w => /^\d{1,2}$/.test(w)); // sans les années
const withoutExtras = s => s.replace(/\s*[([][^)\]]*[)\]]/g, "").replace(/\s(?:feat|ft|featuring)\b.*$/i, "").trim() || s;
// Le titre sans ce qui suit un tiret, « - Remastered 2011 » ; sur YouTube, l'artiste est souvent devant
const bareTitle = title => withoutExtras(service().artistInTitle ? title : title.replace(/\s+-\s+.*$/, ""));
// Les mots qui disent une autre version, dans les langues des catalogues ; le premier de chaque ligne vaut pour les autres
const VARIANTS = new Map([
  "live unplugged", "acoustic acoustique acustico acustica akustik", "instrumental instrumentale strumentale",
  "remix remixed rmx rework bootleg mashup", "cover tribute", "demo demos", "session sessions", "acapella",
  "karaoke", "extended", "reprise", "medley", "sped", "slowed", "nightcore", "reaction", "8d"
].flatMap(line => line.split(" ").map((w, i, all) => [w, all[0]])));
// « en concert » ou « a cappella » en disent une ; « Le Concert des Nations », « Vivo per lei » ou « Cappella Istropolitana », non
const LIVE = /\b(in|en|ao|al|dal) (concert|vivo|directo|directe)\b/g, ACAPELLA = /\ba cap+ella\b/g;
const variantsOf = s => {
  const found = words(normalize(s).replace(LIVE, "live").replace(ACAPELLA, "acapella")).map(w => VARIANTS.get(w)).filter(Boolean);
  return new Set(/originally performed|made famous|in the style of/i.test(s) ? [...found, "karaoke"] : found);
};
// Mots qu'un service ajoute au titre sans que ce soit un autre morceau
const NOISE = /^(\d+|pt|part|vol|no|remaster(ed)?|version|edit|mix|mono|stereo|original|single|radio|official|music|video|audio|lyrics?|hd|hq|4k)$/;

const sameWords = (a, b) => { const x = new Set(words(a)), y = new Set(words(b)); return x.size === y.size && [...x].every(w => y.has(w)); };
const isBy = (artist, found) => [found.artist, ...found.artist.split(/,\s*|\s+&\s+/)].some(a => sameWords(a, artist));

// Ressemblance de 0 à 1 entre la ligne demandée et un résultat ; à partir de SURE, c'est le bon titre
const SURE = 0.78, MAYBE = 0.4;
function score(line, found) {
  const { artistInTitle } = service(), cut = line.indexOf(" - "), all = [found.artist, found.title];
  let s;
  if (cut < 0) s = coverage(line, ...all);
  else {
    const left = line.slice(0, cut), right = withoutExtras(line.slice(cut + 3));
    // Un artiste nommé seulement dans le titre est souvent une reprise ; sur YouTube, c'est l'usage
    const artist = a => Math.max(coverage(a, found.artist), (artistInTitle ? 1 : 0.6) * coverage(a, ...all));
    const strict = (a, title) => 0.45 * artist(a) + 0.55 * coverage(title, found.title);
    s = Math.max(strict(left, right), strict(right, withoutExtras(left)) - 0.02); // au cas où l'ordre est « Titre - Artiste »
    if (!coverage(left, ...all) || !coverage(right, ...all)) s = Math.min(s, 0.45);
  }
  // « One » n'est pas « One Tree Hill », ni « The Unforgiven » « The Unforgiven II » ; mais « Oxygène » désigne souvent
  // « Oxygène, Pt. 4 », et le numéro d'une symphonie ou d'un opus ne dit rien
  const asked = new Set(lineWords(line)), core = words(bareTitle(found.title));
  const extra = core.filter(w => !asked.has(w) && !NOISE.test(w)).length / (core.length || 1);
  const got = numbers(found.title), want = numbers(line).filter(n => !numbers(found.artist).includes(n));
  const sequel = !extra && !want.length && coverage(withoutExtras(cut < 0 ? line : line.slice(cut + 3)), ...all) === 1 // tout le titre, plus un numéro
    && numbers(bareTitle(found.title)).some(n => !asked.has(n) && !numbers(found.artist).includes(n));
  const off = sequel ? (/\b(pts?|parts?)\b/i.test(found.title) ? 0.1 : 0.25) : 0.45 * extra;
  s = Math.max(s - off, Math.min(s, MAYBE + 0.02)); // un autre titre du bon artiste reste proposé
  if (want.some(n => !got.includes(n)) && got.some(n => !want.includes(n))) s -= 0.25; // « Pt. 4 » n'est pas « Pt. 2 »
  const wanted = variantsOf(line), given = variantsOf(all.join(" "));
  if ([...given].some(v => !wanted.has(v)) || [...wanted].some(v => !given.has(v))) s -= 0.25;
  return s + (found.bonus || 0);
}

// ---------------------------------------------------------------- Vérification
// Une ligne : { input, state, options, pick, on, note }
//   state    « todo » (pas encore cherchée), « ok », « check » (à vérifier) ou « none » (introuvable)
//   options  les résultats proposés, { label, album, tracks } ; pick : celui qui est choisi ; on : coché
//   note     [clé de texte, variables], ou le message du service tel quel
//   proposed ce que l'IA avait écrit, quand la ligne a reçu un vrai titre à la place
//   off      éteinte par la personne, avant d'être cherchée ailleurs : trouvée, elle le reste
let rows = [];
let made = null;   // la playlist déjà créée : { id, url, name, done: [ids ajoutés], refused: [ids refusés],
                   // sent: [ids envoyés, sans réponse] } ; id vide : supprimée, tout y était refusé
// line : la ligne telle qu'elle est entrée dans la playlist ; elle la suit d'un service à l'autre, même quand son titre change
const newRow = input => ({ input, line: input, state: "todo", options: [], pick: 0, on: false });
const fromAi = input => typeof settings.aiLines[input] === "string";
// Une IA ne reçoit que ce qu'une IA ou la personne a écrit : Spotify interdit de lui envoyer ses titres
const forAi = input => settings.aiLines[input] === false || isLink(input) ? "" : fromAi(input) ? settings.aiLines[input] : input;
// Les lignes de la playlist, telles qu'elle les garde et telles qu'une IA les a reçues
const knownLines = () => rows.flatMap(r => [r.input, forAi(r.input)]).map(l => l.trim());
const started = () => !!made && !!made.id;
const playlistName = () => settings.plName.trim() || t("plDefault");
const inState = state => rows.filter(r => r.state === state).length;
const unsearched = () => inState("todo");
// Les titres d'IA introuvables, tant qu'il reste des titres de réserve pour prendre leur place
const holes = () => settings.aiSpares.length ? rows.filter(r => r.state === "none" && fromAi(r.input)) : [];
const toSearch = () => unsearched() + holes().length;

// Les recherches faites restent trois jours sur l'appareil : se reconnecter ou attendre un quota ne les fait pas refaire
const CACHE_KEY = "m3u_cache", recent = at => Date.now() - at < 3 * 86400000;
const savedCache = disk.read(CACHE_KEY), oldCache = savedCache && recent(savedCache.at) ? savedCache : { at: Date.now(), items: [] };
const searchCache = new Map(oldCache.items);
let saving = 0, cacheChanged = false;
const writeFirst = (key, value) => disk.write(key, value) || (disk.remove(CACHE_KEY), disk.write(key, value)); // plein : la playlist passe avant le cache

// « Mes playlists » : chaque playlist y entre dès qu'elle a des titres, et y reste, sans limite de temps, avec ses lignes et leurs
// choix. Elle se rouvre telle quelle, sous la même clé avant et après son envoi.
const KEPT_KEY = "m3u_pl_";
// Le cas courant, une ligne et son titre, tient en six valeurs : la place est comptée sur l'appareil
const pack = r => {
  const [o, more] = r.options, [x, second] = (o && o.tracks) || [];
  return r.state !== "ok" || more || !x || second || o.album || r.note || r.name || r.line !== r.input ? r : [r.input, r.on, x.id, x.title, x.artist, x.img];
};
const unpack = r => {
  if (!Array.isArray(r)) return { line: r.input, ...r };
  const [input, on, id, title, artist, img] = r, track = { id, title, artist, img };
  return { ...newRow(input), state: "ok", on, options: [{ ...track, label: fullName(track), tracks: [track] }] };
};
const OWN = ["platform", "kin", "gone", "albumMode", "plName", "aiLines", "aiSpares"];
const own = from => Object.fromEntries(OWN.map(k => [k, k in from ? from[k] : DEFAULTS[k]]));
let keptOk = true; // la dernière copie a trouvé sa place
let lastKept = 0; // deux copies n'ont jamais la même date : la plus récente d'une même liste est celle qui se montre
function saveRows() {
  clearTimeout(saving); saving = 0;
  if (!rows.length) return;
  const now = lastKept = Math.max(Date.now(), lastKept + 1);
  if (!settings.current) save({ current: KEPT_KEY + now });
  if (!settings.kin) save({ kin: settings.current });
  const sent = started();
  keptOk = writeFirst(settings.current, { at: sent ? made.at : now, seen: now, n: sent ? made.done.length : chosenTracks().length || rows.length, cover: covers()[0],
    open: changed(), ...own(settings), made, rows: rows.map(pack) });
}
function saveWork() {
  saveRows();
  if (cacheChanged) disk.write(CACHE_KEY, { at: oldCache.at, items: [...searchCache].slice(-400) });
  cacheChanged = false;
}
const saveSoon = () => { saving = saving || setTimeout(saveRows, 500); }; // le cache, lourd, attend la fin de la recherche

// Ce qu'une ligne de « Mes playlists » en montre, sans retenir ses titres. La même liste préparée sur plusieurs services ne s'y
// montre qu'une fois, telle qu'on l'a quittée, et une fois de plus par service où elle a été envoyée ; asleep : celles qu'elle cache
function myPlaylists() {
  const all = disk.keys(KEPT_KEY).map(key => { const { at, seen, n, cover, open, platform, kin = key, plName, made } = disk.read(key) || {}; return { key, at, seen, n, cover, open, platform, kin, sent: !!(made && made.id), name: plName || (made && made.name) || t("plDefault") }; }).filter(p => SERVICES[p.platform]);
  const asleep = p => !p.sent && all.some(o => o.kin === p.kin && o.seen > p.seen);
  return all.filter(p => !asleep(p)).map(p => ({ ...p, asleep: all.filter(o => o.kin === p.kin && asleep(o)).map(o => o.key) })).sort((a, b) => b.at - a.at);
}
// En mémoire seulement : ce qui l'appelle écrit, ou non
function load(current, playlist) {
  rows = playlist.rows.map(unpack);
  made = playlist.made;
  Object.assign(settings, { current, ...own(playlist) });
}
function takeBack(current, playlist) {
  load(current, playlist);
  save({});
  saveRows(); // rouverte à l'instant : c'est elle que l'app remontrera
}
// Un autre onglet a changé la playlist à l'écran, l'a envoyée ou l'a retirée : celui-ci suit sans rien écrire, ni playlist
// ni réglage : les siens sont peut-être plus vieux
function follow(playlist) {
  clearTimeout(saving); saving = 0;
  if (playlist) load(settings.current, playlist); else load("", { platform: settings.platform, rows: [], made: null });
  go();
  fillFields();
  status("");
  render();
}
function openKept(key) {
  const playlist = disk.read(key);
  if (busy || !playlist) return;
  $("mineDialog").close();
  takeBack(key, playlist);
  go();
  fillFields();
  status("");
  render();
}

// Une playlist neuve, à l'écran ; celle d'avant est dans « Mes playlists ». Le texte de l'accueil, devenu playlist, s'efface.
function newList(lines, { name = "", aiLines = {}, aiSpares = [], keepText = !lines.length, names = {}, albumMode = lines.length > 0 && settings.textAlbums } = {}) {
  saveWork();
  rows = lines.map(l => names[l] ? { ...newRow(l), name: names[l] } : newRow(l));
  made = null;
  save({ current: "", kin: "", gone: [], plName: name, albumMode, aiLines, aiSpares, ...(!keepText && { tracks: "", textAlbums: false }) });
  fillFields();
  saveRows();
}
// Range la playlist à l'écran ; sans place pour elle, la personne choisit de la perdre ou de rester
const canLeave = () => { saveWork(); return !rows.length || keptOk || confirm(t("leaveFull")); };
function leave() {
  if (!canLeave()) return;
  newList([]);
  status("");
  go();
  render();
}
// Compte relié, la recherche part toute seule. Sinon, les titres se lisent et s'exportent déjà, et le bouton du bas dit la suite.
// hold : la personne a tout arrêté, rien ne part
async function showList(intro = "", kind = "", hold = false) {
  if (isConnected(settings.platform) && toSearch() && !hold) return checkTracks(intro);
  go();
  renderResults();
  status(intro, kind);
}

// Un autre service, choisi sur la playlist, cherche les mêmes titres. Chaque service garde la sienne, avec son nom et ses choix :
// y revenir la rend, avec les titres ajoutés entre-temps, sans ceux qu'on y avait enlevés.
function switchTo(platform) {
  if (!canLeave()) return;
  const { current, kin, albumMode } = settings, aiLines = { ...settings.aiLines };
  const textOf = p => p.rows.map(r => unpack(r).input).map(input => own(p).aiLines[input] || input).join("\n"), text = textOf({ rows, aiLines });
  const list = rows.map(r => {
    const input = abroad(r);
    if (aiLines[r.input] === false) aiLines[input] = false; // venu de Spotify : jamais envoyé à une IA
    return { ...newRow(input), line: r.line, off: turnedOff(r) };
  });
  save({ platform });
  status("");
  if (!rows.length) { render(); return; }
  const others = disk.keys(KEPT_KEY).filter(key => key !== current).map(key => ({ key, p: disk.read(key) })).filter(({ p }) => p && p.platform === platform);
  // Celles d'une version précédente n'ont pas de « kin » : leur texte les reconnaît
  const twin = others.find(({ p }) => p.kin === kin) || others.find(({ p }) => !p.kin && own(p).albumMode === albumMode && textOf(p) === text);
  if (twin) {
    load(twin.key, twin.p);
    const had = new Set([...rows.map(r => r.line), ...settings.gone]);
    if (twin.p.kin) rows.push(...list.filter(r => !had.has(r.line))); else rows.forEach((r, i) => { r.line = list[i].line; });
    save({ kin, aiLines: { ...aiLines, ...settings.aiLines } });
  } else {
    save({ current: "", gone: [], aiLines });
    rows = list;
    made = null;
  }
  saveRows();
  fillFields();
  renderPage();
  if (toSearch()) showList(); else renderResults();
}
// Un lien ou un numéro ne dit rien à un autre service : le nom écrit avec lui passe, sinon le lien, que l'app y dira illisible
function abroad({ input, name }) {
  const s = service(), ref = s.ref(input);
  return !ref ? input : name || (isLink(input) ? input : s.trackUrl(ref.id));
}

// Au démarrage : la playlist que l'app montrait, si elle s'est fermée depuis moins de trois jours
function restore() {
  const work = disk.read("m3u_work"), last = disk.read(settings.current); // « m3u_work » : la liste en cours, telle que la gardait une version précédente
  disk.remove("m3u_work");
  if (work && work.rows.length) {
    const { platform, album: albumMode, rows, made } = work;
    save({ tracks: "" });
    takeBack(made && made.id ? KEPT_KEY + platform + "_" + made.id : "", { ...own(settings), platform, albumMode, rows, made: made && { name: playlistName(), sent: [], at: work.at, ...made } });
  } else if (last && recent(last.seen)) takeBack(settings.current, last);
  else save({ current: "", kin: "", plName: "", albumMode: false, textAlbums: settings.textAlbums || !settings.current && settings.albumMode && !!settings.tracks });
  fillFields();
}

const inFlight = new Map(); // deux lignes qui cherchent la même chose au même moment partagent la requête
async function search(line, album) {
  const key = [settings.platform, album, line].join("|");
  if (searchCache.has(key)) return searchCache.get(key);
  if (!inFlight.has(key)) {
    inFlight.set(key, service().search(line.replace(/ - /g, " "), album).then(found => {
      searchCache.set(key, found); cacheChanged = true;
      return found;
    }).finally(() => inFlight.delete(key)));
  }
  return inFlight.get(key);
}

const openedAlbums = new Map(); // les pistes des albums déjà ouverts, le temps de la visite
async function albumTracks(id) {
  const key = settings.platform + "|" + id;
  if (!openedAlbums.has(key)) openedAlbums.set(key, await service().albumTracks(id));
  return openedAlbums.get(key);
}

const rank = (line, found) => found.map((r, i) => ({ r, s: score(line, r) - i * 0.01 }))
  .sort((a, b) => b.s - a.s).filter(x => x.s >= MAYBE);

// Une IA connaît mieux les artistes que les titres : à la place d'un titre inventé, un vrai titre du même artiste.
// « taken » : les titres de toute la liste, par numéro et par nom, car un morceau a souvent plusieurs numéros.
// Une liste tapée à la main n'est jamais remplacée ainsi.
let taken = new Set();
let claims = new Map(); // combien de lignes demandent chaque morceau : une ligne peut le recevoir, pas prendre celui d'une autre
function songKey(artist, title) {
  const by = words(artist);
  return by.join(" ") + "|" + [...words(bareTitle(title)).filter(w => !by.includes(w)), ...numbers(title)].join(" ");
}
const take = x => taken.add(x.id).add(songKey(x.artist, x.title));
function lineKey(line) {
  const [artist, ...title] = cleanLine(line).split(" - ");
  return songKey(artist, title.join(" - "));
}
const claim = line => claims.set(lineKey(line), (claims.get(lineKey(line)) || 0) + 1);
async function realTrack(line, found) {
  const s = service(), artist = line.slice(0, line.indexOf(" - ")), mine = lineKey(line), pick = list => {
    const one = list.find(r => {
      const key = songKey(r.artist, r.title);
      return isBy(artist, r) && !variantsOf(r.artist + " " + r.title).size && !taken.has(r.id) && !taken.has(key) && (claims.get(key) || 0) <= (key === mine ? 1 : 0);
    });
    if (one) take(one); // tout de suite : une autre ligne choisit peut-être dans la même liste
    return one;
  };
  return pick(found) || (s.byArtist && pick(await search(s.byArtist(artist), false)));
}

async function findRow(input, ai = fromAi(input)) {
  const s = service(), album = albumsWanted(), ref = s.ref(input);
  if (ref) {
    const tracks = ref.kind === "album" ? await albumTracks(ref.id) : [{ id: ref.id, title: input, artist: "" }];
    return { ...newRow(input), state: tracks.length ? "ok" : "none", options: tracks.length ? [{ label: input, title: input, tracks }] : [], on: tracks.length > 0 };
  }
  if (isLink(input)) return { ...newRow(input), state: "none", note: ["notTrack", { x: s.label }] };

  const line = cleanLine(input), found = await search(line, album), ranked = rank(line, found);
  const sure = ranked.length > 0 && ranked[0].s >= SURE && !(ai && taken.has(ranked[0].r.id));
  if (ai && !sure) {
    const cut = line.indexOf(" - "), other = !album && cut > 0 && await realTrack(line, ranked.map(x => x.r));
    if (other) {
      const label = other.artist + " - " + other.title; // la liste aussi reçoit le vrai titre, pour l'export et les autres services
      return { ...newRow(label), state: "ok", options: [{ label, ...other, tracks: [other] }], on: true, note: ["replaced", { x: line.slice(cut + 3) }], proposed: forAi(input) };
    }
  }
  if (!ranked.length) return { ...newRow(input), state: "none" };
  if (sure) take(ranked[0].r);
  const options = (sure ? ranked.slice(0, 1) : ranked).map(({ r }) => ({ ...r, label: r.artist + " - " + r.title, album: album ? r.id : null, tracks: album ? null : [r] }));
  if (album) options[0].tracks = await albumTracks(options[0].album);
  // Un doute se propose, sans être coché ; celui d'une IA laisse d'abord la place à un titre de réserve
  return { ...newRow(input), state: sure ? "ok" : ai ? "none" : "check", options, on: sure };
}

// Cherche les lignes qui ne l'ont pas encore été : le premier appui, ou « Continuer » après un arrêt
// intro : ce que l'app a déjà à dire, par exemple le coût d'une demande à une IA
async function checkTracks(intro = "") {
  if (busy) return;
  const fresh = !rows.length;
  if (fresh) {
    const lines = splitList($("tracks").value);
    if (!lines.length) { status(t("empty"), "bad"); return; }
    newList(lines);
  }
  if (!toSearch()) return;
  if (!isConnected(settings.platform)) { // elle se lit et s'exporte d'abord ; au retour de la connexion, elle est là
    showList();
    if (!fresh) connect(settings.platform, "check");
    return;
  }
  busy = "check"; // les lignes d'abord : setBusy ne met pas en page celles qui s'en vont
  renderResults();
  setBusy("check");
  go();
  taken = new Set();
  rows.flatMap(pickedTracks).forEach(take);
  claims = new Map();
  for (const r of rows) claim(r.input);
  const total = rows.length;
  let next = 0, failure = null;
  const tell = () => { const n = total - unsearched(); status(t("checking", { n, total })); progress(n, total); };
  tell();
  const worker = async () => {
    while (next < total && !failure && !stopAsked) {
      const i = next++;
      if (rows[i].state !== "todo") continue;
      try {
        const { input, line, name, off } = rows[i], row = await findRow(input);
        Object.assign(row, { line }, name && { name }, off && { on: false, off });
        if (row.input === input) rows[i] = row; else replaceRow(rows[i], row, true);
        arrive(row);
      } catch (e) {
        if (!e.refused) { failure = failure || e; return; }
        rows[i] = { ...rows[i], state: "none", note: e.message };
      }
      saveSoon();
      tell();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  // Un titre de réserve de l'IA prend la place de chaque artiste que le service ne connaît pas, trois à la fois
  for (let empty = holes(); !failure && !stopAsked && empty.length; empty = holes()) {
    const wave = settings.aiSpares.slice(0, Math.min(3, empty.length));
    wave.forEach(claim);
    const found = await Promise.all(wave.map(line => findRow(line, true).catch(e => { if (!e.refused) failure = failure || e; })));
    if (failure) break; // la réserve garde ces titres pour la reprise
    save({ aiSpares: settings.aiSpares.slice(wave.length) });
    for (const row of found) if (row && row.state === "ok") replaceRow(empty.shift(), row, true);
  }
  if (!holes().length) for (const r of rows) if (r.state === "none" && r.options.length) r.state = "check";
  const stopped = stopAsked;
  saveWork();
  busy = "";
  renderResults();
  setBusy("");
  if (failure && !stopped) status((intro && intro + "\n") + failure.message + (total > unsearched() ? "\n" + t("kept") : ""), "bad");
  else showSummary(stopped, intro);
  relink(failure);
}

function showSummary(stopped, intro = "") {
  const [ok, check, none] = ["ok", "check", "none"].map(inState);
  status((intro && intro + "\n") + (stopped ? t("stopped") + " " : "") + t("summary", { ok, check, none }), !(ok + check) ? "bad" : stopped || intro ? "" : "calm"); // les titres à regarder sont déjà en tête de la playlist
}

const turnedOff = r => !r.on && (!!r.off || r.state === "ok"); // par la personne ; un doute, lui, attend son choix
const pickedTracks = row => (row.on && row.options[row.pick] && row.options[row.pick].tracks) || [];
const chosenTracks = () => [...new Map(rows.flatMap(pickedTracks).map(x => [x.id, x])).values()];
const inPlaylist = x => !!made && made.done.includes(x.id);
const leftTracks = (chosen = chosenTracks()) => { const had = new Set(made ? [...made.done, ...made.refused] : []); return chosen.filter(x => !had.has(x.id)); };
// Ce que la personne a changé depuis l'envoi : des titres éteints ou ôtés de la liste, un autre nom
const droppedTracks = (chosen = chosenTracks()) => {
  if (!started() || !rows.length || unsearched()) return []; // un titre pas encore cherché n'est pas un titre ôté
  const wanted = new Set(chosen.map(x => x.id));
  return [...made.done, ...made.sent].filter(id => !wanted.has(id)); // envoyé sans réponse, il y est peut-être
};
const renamed = () => started() && made.name !== playlistName();
const changed = () => leftTracks().length > 0 || droppedTracks().length > 0 || renamed();
// Met une autre ligne à la place d'une ligne, ou l'enlève
function replaceRow(row, other, ai) {
  const twice = !ai && other && rows.some(r => r !== row && r.input === other.input); // corrigée en un titre déjà présent
  rows.splice(rows.indexOf(row), 1, ...(!other || twice ? [] : [other]));
  const aiLines = { ...settings.aiLines };
  delete aiLines[row.input];
  if (ai) aiLines[other.input] = other.proposed || other.input;
  if (!other || twice) save({ gone: [...settings.gone, row.line] }); else other.line = row.line; // la même place dans la playlist
  save({ aiLines });
  renderBar();
  saveSoon();
}

// La pochette : les images des neuf premiers titres gardés, dans leur ordre d'arrivée ; quatre, ou une seule, s'il y en a peu
const covers = () => [...new Set(rows.filter(r => r.on && r.options[r.pick]).map(r => r.options[r.pick].img).filter(Boolean))];
function renderCover() {
  const found = covers();
  const room = busy === "check" ? rows.length : found.length, side = room > 8 ? 3 : room > 3 ? 2 : 1, art = $("art");
  const fresh = found.filter(url => ![...art.children].some(node => node.dataset.url === url));
  const next = () => fresh.splice(0, 1).map(url => { const img = picture(url, paint); img.dataset.url = url; return img; });
  // Une image déjà là garde sa place ; celle d'un titre éteint laisse la sienne à la suivante
  for (const node of [...art.children]) if (!found.includes(node.dataset.url)) node.replaceWith(...next());
  while (art.children.length > side * side) art.lastChild.remove();
  while (fresh.length && art.children.length < side * side) art.append(...next());
  art.style.setProperty("--side", side);
  paint();
}

// La lumière de la page vient des trois premières pochettes
function paint() {
  const light = [...$("art").children].map(node => tones.get(node.dataset.url)).filter(Boolean);
  // Posées là où elles servent : sur la page entière, chaque couleur referait le style de toutes les lignes
  const [, a, b, c] = SLEEVES[front];
  for (const id of ["halo", "cover"]) for (const i of [0, 1, 2]) $(id).style.setProperty("--h" + (i + 1), light[i] || light[0] || [b, c, a][i]);
}

// Les pochettes du mur : un motif d'index.html et ses trois couleurs. Les trois premières vont aux suggestions de l'accueil
const SLEEVES = [
  ["waves", "#0c5a6b", "#083a47", "#bfeae2"], ["rings", "#c8452e", "#f3b33d", "#1f5b55"], ["sun", "#3b1d4a", "#5a2c6b", "#ffb39a"],
  ["hills", "#1d3557", "#0e6e62", "#ffd166"], ["quarters", "#efe3cf", "#e2673f", "#2b4a7d"], ["bars", "#22163a", "#7a5cff", "#ff8fb8"],
  ["bands", "#1a1414", "#8d1f2b", "#f0c9a8"]
];
let front = Math.floor(Math.random() * SLEEVES.length); // une autre à chaque ouverture
function drawn([motif, a, b, c]) {
  const box = el("div");
  box.innerHTML = `<svg class="drawn" viewBox="0 0 200 200" aria-hidden="true" style="--a:${a};--b:${b};--c:${c}"><use href="#p-${motif}"/></svg>`;
  return box.firstChild;
}
function showSleeve(i) {
  front = i;
  for (const id of ["sleeve", "label"]) $(id).replaceChildren(drawn(SLEEVES[i]));
  paint();
}

// Les titres à regarder d'abord ; l'ordre de la playlist, lui, reste celui de la liste
function renderResults() {
  const groups = [{ state: "check", title: t("gCheck"), hint: t("gCheckHint") }, { state: "ok", hint: !busy && t(inState("ok") ? "rowHint" : "todoHint") }, { state: "none", title: t("gNone", { x: service().label }), hint: t("gNoneHint") }]
    .map(g => ({ ...g, some: rows.filter(r => r.state === g.state || (r.state === "todo" && g.state === "ok")) })).filter(g => g.some.length);
  $("results").hidden = !groups.length;
  const shown = new Map([...$("results").querySelectorAll("li > img")].filter(img => tones.has(img.src)).map(img => [img.src, img]));
  $("results").replaceChildren(...groups.flatMap(({ state, title, hint, some }) => {
    const list = el("ul", { className: state }, ...some.map(row => renderRow(row, shown)));
    const head = title ? el("h2", {}, neat(`${title} (${some.length})`), el("small", { textContent: neat(hint) })) : hint && el("p", { className: "info", textContent: hint });
    return head ? [head, list] : [list];
  }), el("div", { id: "more" }, el("div", { className: "links" },
    pill(t(albumsWanted() ? "addOneAlbum" : "addOne"), addRow, { id: "btnOne", disabled: !!busy }), pill(t("addMore"), () => openAi(), { id: "btnMore", disabled: !!busy }))));
  renderCover();
  renderBar();
}

// L'accueil montre les trois dernières playlists, le panneau les montre toutes
let mineCount = 0;
function renderMine(panel = $("mineDialog").open) {
  const all = myPlaylists();
  mineCount = all.length;
  const line = p => {
    const x = labelOf(p.platform), when = new Date(p.at).toLocaleDateString(settings.lang, { day: "numeric", month: "short" });
    const facts = [x, t("nTracks", { n: p.n }), when, !p.sent ? t("notSent") : p.open && t("toUpdate")].filter(Boolean).join(", ");
    const open = el("button", { type: "button", className: "kept", onclick: () => openKept(p.key) },
      p.cover ? picture(p.cover, () => {}, { loading: "lazy" }) : drawn(SLEEVES[p.name.length % SLEEVES.length]), el("span", {}, el("b", { textContent: p.name }), el("small", { textContent: facts })));
    return { p, x, open };
  };
  $("mineList").replaceChildren(...all.slice(0, 3).map(p => el("li", {}, line(p).open)));
  if (!panel) return;
  $("mineAll").replaceChildren(...all.map(line).map(({ p, x, open }) => {
    const forget = el("button", { type: "button", className: "round press forget", ariaLabel: t("forget"), title: t("forget"), onclick: () => {
      const also = p.asleep.map(key => disk.read(key)).filter(d => d.rows.some(r => unpack(r).state !== "todo") || d.plName && d.plName !== p.name).map(d => labelOf(d.platform));
      if (!confirm(t(p.sent ? "forgetAsk" : "forgetDraft", { x }) + (also.length ? "\n\n" + t("forgetAlso", { x: [...new Set(also)].join(", ") }) : ""))) return;
      for (const key of [p.key, ...p.asleep]) disk.remove(key);
      renderMine();
      renderCount();
      if (!all[1]) $("mineDialog").close();
    } });
    forget.innerHTML = '<svg><use href="#i-x"/></svg>';
    return el("li", {}, open, forget);
  }));
}

const pill = (textContent, onclick, more) => el("button", { type: "button", className: "pill press", textContent, onclick, ...more });

const lineAt = n => $("results").querySelector(`li[data-n="${n}"]`);

// Pendant la recherche, un titre trouvé prend la place de sa ligne, sans redessiner les autres
function arrive(row) {
  if (row.state !== "ok") return;
  const item = renderRow(row), line = lineAt(item.dataset.n);
  item.classList.add("in");
  if (line) line.replaceWith(item);
  renderCover();
  renderBar();
}

// Sans pochette à lire, une couleur tirée du nom, toujours la même
const ownTone = s => `hsl(${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7)} 58% 52%)`;

// shown : les pochettes déjà chargées, par adresse. Reprises telles quelles, elles ne clignotent pas quand la liste se redessine
function renderRow(row, shown = new Map()) {
  const option = row.state !== "none" && row.options[row.pick], tracks = (option && option.tracks) || [], n = rows.indexOf(row) + 1;
  const refused = tracks.filter(x => made && made.refused.includes(x.id)), asked = row.name || cleanLine(row.input), cut = asked.indexOf(" - ");
  const face = !option || row.name ? cut > 0 && !isLink(asked) ? { artist: asked.slice(0, cut), title: asked.slice(cut + 3) } : { title: asked } : option.title ? option : { title: option.label };
  const item = el("li", { className: [row.state === "check" ? "check-row" : row.state, refused.length ? "refused" : "", row.on || !option ? "" : "off"].join(" ").trim() });
  item.dataset.n = n;
  const links = el("div", { className: "links" }), calm = row.state === "todo" || row.state === "ok" && !refused.length;
  const fill = () => {
    if (tracks.length) links.append(el("a", { className: "pill press", href: service().trackUrl(tracks[0].id), target: "_blank", rel: "noopener", textContent: t("listen") }));
    links.append(pill(t("fix"), () => askTitle(links, t("fix"), asked, lines => fixRow(row, lines))));
    if (!option) links.append(pill(t("remove"), () => removeRow(row))); // sans interrupteur pour l'éteindre
  };
  // Un titre trouvé, ou pas encore cherché, garde ses gestes repliés : le toucher les montre
  const name = [el("b", { textContent: face.title }), face.artist && el("span", { className: "by", textContent: face.artist })].filter(Boolean);
  const text = el("div", {}, ...(calm ? [el("button", { type: "button", className: "face", ariaExpanded: "false", disabled: !!busy, onclick: e => {
    if (!links.children.length) fill();
    if (links.isConnected) links.remove(); else text.append(links);
    e.currentTarget.ariaExpanded = String(links.isConnected);
  } }, ...name)] : name));
  const tag = textContent => text.append(el("small", { className: "tag", textContent }));
  if (option && tracks.length !== 1) text.append(el("small", { textContent: t("nTracks", { n: tracks.length }) }));
  if (row.state === "check") tag(t("asked", { x: row.input }));
  if (row.note) tag(Array.isArray(row.note) ? t(...row.note) : row.note);
  if (refused.length) tag(t("refused", { x: service().label }) + (tracks.length > 1 ? " : " + refused.map(x => x.title).join(", ") : ""));
  if (row.state === "check" && row.options.length > 1) {
    const choices = row.options.map((o, i) => el("option", { value: i, textContent: o.label, selected: i === row.pick }));
    text.append(el("select", { className: "field", ariaLabel: t("gCheck"), onchange: e => changePick(row, Number(e.target.value)) }, ...choices));
  }
  if (!calm) { fill(); text.append(links); }
  // La pochette donne sa couleur à l'interrupteur. Elle ne se charge qu'à l'approche de l'écran : une liste peut avoir mille titres
  const color = tone => item.style.setProperty("--on", tone || ownTone(face.artist || face.title));
  const url = option && option.img, again = shown.get(url);
  shown.delete(url); // une image n'a qu'une place
  color(tones.get(url));
  item.append(again || (url ? picture(url, color, { loading: "lazy", decoding: "auto" }) : el("span", { className: "blank" })), text);
  if (option) {
    const onchange = e => { row.on = e.target.checked; row.off = !row.on; item.classList.toggle("off", !row.on); saveWork(); renderCover(); renderBar(); };
    item.append(el("input", { type: "checkbox", role: "switch", className: "switch", ariaLabel: t("include") + " " + option.label, checked: row.on, disabled: !!busy, onchange }));
  }
  return item;
}

// Un champ, dans la playlist, pour écrire un titre à la main. spot : ce qu'il remplace ; use : ce qu'on fait des lignes écrites
function askTitle(spot, label, value, use) {
  const run = () => { const lines = splitList(field.value); if (!busy && lines.length) use(lines); };
  const field = el("input", { type: "text", className: "field", ariaLabel: label, value, placeholder: albumsWanted() ? "" : t("oneHint"), autocomplete: "off", enterKeyHint: "search", onkeydown: e => { if (e.key === "Enter") run(); } });
  spot.replaceWith(field, el("div", { className: "links" }, pill(t("search"), run)));
  field.focus({ preventScroll: true });
  showField();
  return field;
}

async function fixRow(row, [input]) {
  if (!isConnected(settings.platform)) { // il se cherchera avec les autres, une fois relié
    replaceRow(row, newRow(input), false);
    showList();
    return;
  }
  setBusy("other");
  status(t("checking", { n: 0, total: 1 }));
  try {
    replaceRow(row, await findRow(input, false), false);
    busy = "";
    renderResults();
    setBusy("");
    showSummary();
  } catch (e) { setBusy(""); status(e.message, "bad"); }
}

function removeRow(row) {
  replaceRow(row);
  if (rows.length) { showList("", "", true); return; } // une recherche arrêtée le reste
  if (!started()) disk.remove(settings.current);
  leave();
}

// Les titres neufs vont à la fin, un seul écrit ou toute une liste collée ; déjà là, ils se montrent seulement
function addRow() {
  const add = async lines => {
    rows.push(...lines.filter(input => !rows.some(r => r.input === input)).map(newRow));
    saveRows();
    await showList();
    const line = lineAt(rows.findIndex(r => r.input === lines[0]) + 1);
    if (line) line.scrollIntoView({ block: "center" });
  };
  askTitle($("more").firstChild, $("btnOne").textContent, "", add).onpaste = e => { // un champ d'une ligne collerait toute la liste bout à bout
    const lines = splitList(e.clipboardData.getData("text"));
    if (lines.length > 1) { e.preventDefault(); add(lines); }
  };
}

async function changePick(row, index) {
  const option = row.options[index];
  if (!option.tracks) {
    setBusy("other");
    try { option.tracks = await albumTracks(option.album); } catch (e) { status(e.message, "bad"); }
    setBusy("");
    if (!option.tracks) { renderResults(); return; }
  }
  row.pick = index; row.on = true; row.off = false;
  saveWork();
  renderResults();
}

// Crée la playlist, ou met celle qui existe déjà d'accord avec la liste : titres ôtés, titres neufs, nom
async function createPlaylist() {
  const s = service(), blank = !started() || !made.done.length;
  if (busy || !chosenTracks().length || !changed()) return;
  if (!isConnected(settings.platform)) { saveWork(); connect(settings.platform, "check"); return; }
  if (made) { // éteints depuis un envoi sans réponse : à retirer, qu'ils soient arrivés ou non
    const wanted = new Set(chosenTracks().map(x => x.id));
    made.done.push(...made.sent.filter(id => !wanted.has(id)));
    made.sent = made.sent.filter(id => wanted.has(id));
  }
  // Un envoi resté sans réponse : seule la personne peut voir s'il est arrivé. Qobuz, lui, refuse les doublons.
  if (made && made.sent.length && !s.noDoubles && confirm(t("sentConfirm", { x: s.label, n: made.sent.length }))) made.done.push(...made.sent);
  if (made) made.sent = [];
  const todo = leftTracks(), left = () => droppedTracks().length + leftTracks().length, work = left();
  setBusy("create");
  const added = () => chosenTracks().filter(inPlaylist).length;
  const tell = () => { const [n, total] = blank ? [added(), chosenTracks().length] : [work - left(), work]; status(t(blank ? "creating" : "updating", { n, total })); progress(n, total); };
  tell();
  const doubtful = made && !started() ? made.refused : []; // refusés quand le service refusait tout
  let failure = null, refusals = 0;
  // Un seul titre refusé fait échouer tout son lot : on coupe le lot en deux jusqu'à le trouver
  const add = async part => {
    if (stopAsked) throw new Stopped();
    made.sent = part.map(x => x.id);
    saveRows(); // l'app peut être fermée avant la réponse
    try {
      await s.add(made.id, made.sent).catch(e => { if (!s.noDoubles || e.code !== 409 || part.length > 1) throw e; }); // seul et refusé en double : il y est déjà
      made.done.push(...made.sent);
      made.sent = [];
      refusals = 0;
    } catch (e) {
      if (e.code === 0 || e.code >= 500) throw e; // peut-être ajoutés quand même
      made.sent = [];
      if (!e.refused) throw e;
      if (part.length > 1) { const half = part.length >> 1; await add(part.slice(0, half)); await add(part.slice(half)); return; }
      made.refused.push(part[0].id);
      if (++refusals === 10) throw e; // dix de suite : ce ne sont plus les titres
    }
    saveRows();
    tell();
  };
  const addAll = async list => { for (let i = 0; i < list.length; i += s.batch) await add(list.slice(i, i + s.batch)); };
  // D'abord : une coupure laisse alors une playlist trop courte, jamais des titres en trop
  const dropAll = async () => {
    let gone = droppedTracks();
    const list = gone.length && s.places ? await s.places(made.id) : null; // [titre, place] : certains services retirent par la place
    for (; gone.length; gone = droppedTracks()) {
      if (stopAsked) throw new Stopped();
      const part = gone.slice(0, s.batch), at = list ? list.filter(([id]) => part.includes(id)).map(([, place]) => place) : part;
      if (at.length) await s.drop(made.id, at);
      made.done = made.done.filter(id => !part.includes(id));
      saveRows();
      tell();
    }
  };
  const allowed = e => { if (e.code !== 403) throw e; failure = e; }; // ce geste-là n'est pas permis : les autres se font quand même
  try {
    if (!started()) made = { ...await s.create(playlistName()), name: playlistName(), done: [], refused: made ? made.refused : [], sent: [], at: Date.now() };
    if (!settings.plName.trim()) { save({ plName: made.name }); fillFields(); } // le nom donné d'office changerait avec la langue
    saveRows();
    await dropAll().catch(allowed);
    await addAll(todo);
    if (renamed()) await s.rename(made.id, playlistName()).then(() => { made.name = playlistName(); }, allowed);
    if (doubtful.length && made.done.length) { // il en accepte d'autres : ceux-là ont droit à un second essai
      made.refused = made.refused.filter(id => !doubtful.includes(id));
      refusals = 0;
      try { await addAll(leftTracks()); }
      catch (e) { if (!e.refused) throw e; made.refused.push(...leftTracks().map(x => x.id)); } // encore dix de suite : c'est bien eux
    }
  } catch (e) { failure = e; }
  const stopped = failure instanceof Stopped, refusedAll = started() && blank && !made.done.length && (!failure || failure.refused);
  if (made && failure && failure.code === 410) made = null; // supprimée entre-temps
  // Ne pas laisser une playlist vide dans le compte ; s'il reste des titres à essayer, ceux qui sont refusés restent connus
  else if (refusedAll && s.remove) await s.remove(made.id).then(() => { made = leftTracks().length ? { ...made, id: "" } : null; }, () => {});
  else if (made) made.at = Date.now();
  saveRows();
  busy = "";
  renderResults();
  setBusy("");
  renderMine();
  relink(failure);
  const lines = [], why = failure && !stopped ? failure.message : "";
  if (!started()) { status([refusedAll && t("noneAdded", { x: s.label }), why].filter(Boolean).join("\n"), "bad"); return; }
  const lost = chosenTracks().filter(x => made.refused.includes(x.id)), n = added(), total = chosenTracks().length;
  lines.push(!blank && changed() ? t("notDone") : t(blank ? "created" : "updated", { n, total }));
  if (lost.length) lines.push(t("refused", { x: s.label }) + " : " + lost.slice(0, 5).map(fullName).join(", ") + (lost.length > 5 ? "…" : ""));
  if (made.sent.length) lines.push(t("unsure", { x: s.label, n: made.sent.length }));
  if (why && (!made.sent.length || !isConnected(settings.platform))) lines.push(why);
  if (!keptOk) lines.push(t("mineFull"));
  status(lines.join("\n"), lines.length > 1 || n < total ? "bad" : "calm");
}

// ---------------------------------------------------------------- Fichiers .m3u
// Rend les lignes de la liste, avec, pour chacune, own : false si elle vient de Spotify ; name : le titre écrit avec un lien
function parseM3U(text) {
  const out = new Map(), add = (line, link, name = "") => { if (!out.has(line)) out.set(line, { own: !SPOTIFY_LINK.test(link), name }); };
  let title = "";
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^#EXTINF:/i.test(line)) { const comma = line.indexOf(","); title = comma < 0 ? "" : line.slice(comma + 1).trim(); continue; }
    if (!line || line.startsWith("#")) continue;
    if (service().ref(line) && (direct() || !title)) add(line, line, title); // lien du service choisi : le plus précis, si l'app peut le lire
    else if (title) add(title, line);
    else if (isLink(line)) add(line, line);
    else {
      // sans titre : nom du fichier, sans dossier, extension ni numéro de piste
      let name = line.split(/[\\/]/).pop();
      try { name = decodeURIComponent(name); } catch { /* « % » dans le nom */ }
      name = name.replace(/\.(mp3|flac|m4a|aac|wav|aiff?|ogg|opus|wma|alac)$/i, "").replace(/_/g, " ").replace(/^\d{1,3}\s*[-.)]\s*/, "").trim();
      if (name) add(name, line);
    }
    title = "";
  }
  if (title) add(title, "");
  return out;
}

async function openFile(file) {
  if (!file) return;
  const bytes = await file.arrayBuffer().catch(() => null);
  let text = "";
  if (bytes) {
    const [a, b] = new Uint8Array(bytes); // marque UTF-16, le format « Unicode » de Windows
    try { text = new TextDecoder(a === 255 && b === 254 ? "utf-16le" : a === 254 && b === 255 ? "utf-16be" : "utf-8", { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder("windows-1252").decode(bytes); } // anciens .m3u : sinon les accents sont cassés
  }
  const list = parseM3U(text);
  if (!list.size) { status(t("fileKo"), "bad"); return; }
  if (!canLeave()) return;
  newList([...list.keys()], { keepText: true, albumMode: false, name: file.name.replace(/\.(m3u8?|txt)$/i, ""), names: Object.fromEntries([...list].map(([line, { name }]) => [line, name])), aiLines: Object.fromEntries([...list].filter(([, { own }]) => !own).map(([line]) => [line, false])) });
  showList(t("fileOk", { n: list.size, f: file.name }));
}

// Le champ de l'accueil prend une demande ou une liste. Une seule ligne sans « Artiste - Titre », ni lien, ni numéro : une
// demande pour l'IA.
function asks() {
  const [line, ...others] = splitList($("tracks").value);
  if (!onHome() || !line || others.length || cleanLine(line).includes(" - ") || isLink(line)) return false;
  const ref = service().ref(line);
  return !ref || !!ref.loose;
}

function renderCount() {
  const any = !!$("tracks").value.trim(), ask = asks(), src = settings.aiSource;
  $("tracks").classList.toggle("lines", any && !ask);
  $("mine").hidden = !$("mineList").children.length;
  $("mine").classList.toggle("small", any); // sous un texte, il n'en reste que le bouton
  $("btnMineAll").textContent = any ? t("mine") : t("seeAll", { n: mineCount });
  $("tries").hidden = any || !$("mine").hidden;
  // Sous une demande, ce qui est réglé se lit et se touche
  for (const id of ["btnCount", "btnAi"]) $(id).hidden = !ask;
  $("btnCount").firstElementChild.textContent = counted(aiCount());
  $("tracks").enterKeyHint = ask ? "go" : "enter";
  $("btnAi").children[1].textContent = AI[src].name ? t(AI[src].name) : labelOf(src);
  growField();
  renderBar();
}

// Le champ de l'accueil a la hauteur de son texte. La mesure le rétrécit un instant : la page reste où elle était
function growField() {
  const field = $("tracks"), y = scrollY;
  field.style.height = "auto";
  if (field.scrollHeight) field.style.height = field.scrollHeight + "px";
  if (scrollY !== y) scrollTo(0, y);
}

// Où s'arrête ce qui se voit de la page : au haut de la capsule, ou du clavier quand elle est plus loin
const dockTop = () => Math.min(innerHeight, document.documentElement.hasAttribute("data-keys") ? visualViewport.height : Infinity, document.querySelector(".base").getBoundingClientRect().top);

// La capsule recouvre le bas d'un long texte : la ligne qu'on y tape remonte au-dessus. Un double invisible du champ, arrêté au
// mot du curseur, dit où elle est.
function showCaret() {
  const field = $("tracks"), box = field.getBoundingClientRect(), edge = dockTop();
  if (box.bottom <= edge || document.activeElement !== field) return;
  const end = field.selectionEnd, twin = el("div", { className: field.className + " twin", textContent: field.value.slice(0, end) + (field.value.slice(end).match(/^\S+/) || ["|"])[0] });
  twin.style.width = box.width + "px";
  field.after(twin);
  const hidden = box.top + twin.offsetHeight - edge;
  twin.remove();
  if (hidden > 0) scrollBy(0, hidden);
}

// Le clavier vient de s'ouvrir : le champ touché reste en vue. Sur la page, au-dessus de la capsule. Dans un panneau, qui s'est
// raccourci, au milieu de ce qui se voit entre la poignée et le pied ; s'il n'y tient pas, son haut d'abord.
function showField() {
  const field = document.activeElement, panel = field.closest("dialog"), box = field.getBoundingClientRect();
  if (panel) {
    const frame = panel.getBoundingClientRect(), foot = panel.querySelector(".foot"), top = frame.top + 20, bottom = Math.min(frame.bottom, foot ? foot.getBoundingClientRect().top : Infinity);
    if (box.top < top || box.bottom > bottom) panel.scrollTop += Math.min(box.top - top, (box.top + box.bottom - top - bottom) / 2);
  } else if (field.matches("#results input")) scrollBy(0, Math.max(0, Math.min(box.top - 8, field.nextElementSibling.getBoundingClientRect().bottom + 8 - dockTop()))); // avec son bouton, s'il y tient
  else showCaret();
}

// La flèche de l'accueil. Une IA payante, ou celle d'un abonnement, s'ouvre d'abord dans sa fenêtre : le prix se voit avant.
function send() {
  if (!asks()) { checkTracks(); return; }
  if (settings.aiSource !== "free") { openAi(); return; }
  save({ aiPrompt: $("tracks").value.trim() });
  generate();
}

// Toute la playlist, avant ou après la recherche, sans les titres éteints : le lien de ceux que le service a, le texte des autres
async function exportFile() {
  const s = service(), lines = rows.filter(r => !turnedOff(r)).flatMap(row => {
    const tracks = pickedTracks(row), ref = s.ref(row.input) || {}, link = isLink(row.input) ? row.input : ref.kind === "track" && s.trackUrl(ref.id);
    if (tracks.length && ref.kind !== "track") return tracks.flatMap(x => ["#EXTINF:-1," + fullName(x), s.trackUrl(x.id)]);
    return link ? [...(row.name ? ["#EXTINF:-1," + row.name] : []), link] : ["#EXTINF:-1," + cleanLine(row.input), cleanLine(row.input)];
  });
  const name = playlistName();
  const fileName = (name.replace(/[^\p{L}\p{N} _-]/gu, "").trim() || "playlist") + ".m3u";
  const file = new File(["#EXTM3U\n#PLAYLIST:" + name + "\n" + lines.join("\n") + "\n"], fileName, { type: "audio/x-mpegurl" });
  // Sur téléphone, la feuille de partage (« Enregistrer dans Fichiers ») est plus fiable qu'un téléchargement
  if (matchMedia("(pointer: coarse)").matches && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const url = URL.createObjectURL(file);
  el("a", { href: url, download: fileName }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------------------------------------------------------------- Génération par IA
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const modelLists = {}; // listes de modèles déjà chargées
// Tarifs Claude en dollars par million de tokens [entrée, sortie], vérifiés le 22.12.2026 :
// https://platform.claude.com/docs/en/about-claude/pricing
const CLAUDE_PRICES = { "claude-fable-5-2": [8, 40], "claude-opus-5-6": [4, 20], "claude-sonnet-5-6": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };
const dollars = c => new Intl.NumberFormat(settings.lang.toLowerCase(), {
  style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: 2, maximumFractionDigits: c < 0.01 ? 4 : 2
}).format(c);
let aiAbort = null;

// Les modèles connaissent bien les artistes et inventent des titres : le prompt fait partir des artistes, et
// l'app cherche ensuite chaque titre sur le service. En anglais, plus court ; la demande reste dans sa langue.
const aiRules = (n, albums) => `You are a music programmer picking released ${albums ? "albums" : "recordings"} for a playlist app. The app looks up every ${albums ? "album" : "track"} on a streaming service, so an invented title is useless.

Work in this order: first the artists that truly fit the request, then for each artist ${albums ? "an album" : "a track"} you are certain they released. Never build a title from the mood of the request. In doubt, take another ${albums ? "album" : "track"}, even a better known one.${albums ? " Give album titles, not songs." : " An album name is not a track title."}

- Exactly ${n} ${albums ? "albums" : "tracks"}, by at least ${Math.ceil(n * 0.6)} different artists, at most 2 per artist unless the request names one artist.
- As well known or as obscure as the request asks, across the years and regions it covers.
- Original studio recording: no live, remix or cover unless the request asks for it.
- Main artist only, spelled as on streaming services. No duplicates.

name: a short playlist name, in the language of the request.
Answer with JSON only: {"name":"","tracks":[{"artist":"","title":""}]}`;

// Sans maximum : au-delà de MANY, renderAiCount dit ce que risque la demande, selon l'IA
const MANY = 100;
const aiCount = () => Math.max(1, Math.round(Number(settings.aiCount)) || 30);
// n : le nombre voulu ; withSpares : un peu plus, pour remplacer les titres que le service ne connaît pas
function aiRequest() {
  const n = aiCount(), withSpares = n + Math.ceil(n / 5);
  const albums = albumsWanted(), avoid = rows.map(r => forAi(r.input)).filter(Boolean);
  return { n, withSpares, avoid, prompt: settings.aiPrompt.trim(), system: (count, more = []) => {
    const known = [...avoid, ...more].join("\n").slice(-memory());
    return aiRules(count, albums) + (known && "\n\nAlready in the playlist, do not give them again:\n" + known);
  } };
}

// Lit la réponse d'une IA, en JSON ou en lignes « Artiste - Titre » ; une réponse coupée garde ses titres entiers
function parseAnswer(text) {
  const items = [];
  for (const [json] of text.matchAll(/\{[^{}]*\}/g)) {
    try { const x = JSON.parse(json); if (x.artist && x.title) items.push(x); } catch { /* titre coupé en route */ }
  }
  const bare = l => cleanLine(l.replace(/["“”«»]|\s*\[\d+\]|https?:\S+/g, "")).replace(/^\|\s*|\s*\|$/g, ""); // sans guillemets, renvois, liens ni barres de tableau
  const lines = items.length ? items.map(x => cleanLine(x.artist + " - " + x.title))
    : text.split(/\r?\n/).filter(l => !/^\s*(\[\d+\]|https?:)/.test(l)).map(bare).filter(l => / - /.test(l) && l.length < 200 && !/:$/.test(l));
  const name = items.length && text.match(/"name"\s*:\s*"([^"\\]{1,80})"/);
  const once = new Map(); // un titre écrit deux fois ne compte qu'une fois
  for (const l of lines) { const key = lineWords(l).join(" "); if (!once.has(key)) once.set(key, l); }
  return { name: name ? plain(name[1]).trim() : "", lines: [...once.values()] };
}

// Lit une réponse envoyée au fur et à mesure. Sans cela, Safari coupe les longues réflexions.
async function readStream(res, onData) {
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read().catch(e => { if (e.name === "AbortError") throw e; throw new ApiError(t("network"), 0); });
    buffer += done ? "\n" : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const json = line.slice(5).trim();
      if (!json || json === "[DONE]") continue;
      const data = JSON.parse(json);
      if (data.error) throw new ApiError(data.error.message || t("unknown"), data.error.code);
      onData(data);
    }
    if (done) return;
  }
}

async function aiError(res) {
  const { reason } = await readBody(res);
  if (res.status === 401) return new ApiError(t("aiKeyKo"), 401);
  if (res.status === 402 || /credit balance/i.test(reason)) return new ApiError(t("aiCredit"), 402);
  return new ApiError(httpError(res, reason), res.status);
}

// Réserve de réponse : la réflexion du modèle compte dedans
// Les titres déjà donnés, rappelés à chaque envoi, en signes : le modèle gratuit n'a que 8 000 jetons par minute, tout compris
const memory = () => AI[settings.aiSource].paid ? 40000 : 6000;
const sendsFor = n => Math.ceil(n / AI[settings.aiSource].batch);
const answerRoom = (effort, max) => Math.min({ high: 32000, xhigh: 64000, max: 64000 }[effort] || 16000, max || Infinity);
const chosenEffort = model => model.efforts.length ? $("aiEffort").value : "";

const AI = {
  plan: { name: "viaPlan", many: "manyPlan", batch: Infinity }, // la personne envoie elle-même la demande

  free: {
    name: "viaFree", many: "manyFree",
    batch: 48, // quarante titres et leur réserve ; au-delà, ce modèle invente davantage, et sa réflexion peut remplir toute la réponse
    models: async () => [{ id: FREE_MODEL, name: "GPT-OSS 120B", efforts: ["low", "medium"], effort: "low" }], // mesuré avec ce prompt : autant de titres utilisables que « medium », deux fois plus vite
    async run({ system, prompt, effort, signal }) {
      const text = { type: "string" }, object = properties => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
      const schema = object({ name: text, tracks: { type: "array", items: object({ artist: text, title: text }) } });
      for (let attempt = 0; ; attempt++) {
        const res = await request(PROXY, {
          method: "POST", signal, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: FREE_MODEL, reasoning_effort: effort,
            max_completion_tokens: effort === "low" ? 3000 : 6500, // le service en permet 8000 par minute, pour tous les utilisateurs ensemble
            response_format: { type: "json_schema", json_schema: { name: "playlist", strict: true, schema } },
            messages: [{ role: "system", content: system }, { role: "user", content: prompt }]
          })
        });
        const { data, reason } = await readBody(res);
        if (res.ok) return { text: ((data.choices || [])[0] || { message: {} }).message.content || "" };
        if (data.error && data.error.failed_generation) return { text: data.error.failed_generation }; // JSON incomplet : ses titres entiers servent
        const [, h = 0, m = 0, s = 0] = reason.match(/try again in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/) || [];
        const wait = Math.ceil(h * 3600 + m * 60 + Number(s)) || 20;
        if (res.status !== 429 || attempt === 3 || wait > 60) throw new ApiError(res.status === 429 ? t("aiBusyLater") : httpError(res, reason), res.status);
        for (let left = wait; left > 0; left--) {
          status(t("aiBusy", { n: left }));
          await sleep(1000);
          signal.throwIfAborted();
        }
        status(t("thinking"));
      }
    }
  },

  openrouter: {
    many: "manyPaid", batch: 120, // cent titres et leur réserve
    paid: true, exactCost: true, // le prix vient de la facture, pas d'un calcul
    async models() {
      const res = await request("https://openrouter.ai/api/v1/models");
      const { data, reason } = await readBody(res);
      if (!res.ok) throw new ApiError(reason, res.status);
      const makers = { anthropic: "Claude", openai: "OpenAI", google: "Gemini", "x-ai": "Grok", perplexity: "Perplexity", mistralai: "Mistral", deepseek: "DeepSeek" };
      const kept = {};
      for (const m of data.data.slice().sort((a, b) => b.created - a.created)) {
        const maker = makers[m.id.split("/")[0]], a = m.architecture || {};
        // modèles de texte ouverts à tous ; on saute variantes, modèles réservés, modèles d'images ou de son, et celui dont le prix n'a pas de plafond
        if (!maker || /[:~]|cyber|mythos|image|audio|guard|codex|gemma|oss|deep-research/.test(m.id) || String(a.output_modalities) !== "text") continue;
        const list = kept[maker] = kept[maker] || [];
        if (list.length >= 8) continue;
        const r = m.reasoning;
        list.push({
          id: m.id, name: m.name.replace(/^[^:]+:\s*/, ""), group: maker,
          price: m.pricing && [m.pricing.prompt * 1e6, m.pricing.completion * 1e6, maker === "Perplexity" ? Number(m.pricing.web_search) || 0 : 0], // lui cherche toujours sur le web
          efforts: r && "supported_efforts" in r ? EFFORTS.filter(x => (r.supported_efforts || EFFORTS).includes(x) && !(r.mandatory && x === "none")) : [],
          effort: (r && r.default_effort) || "medium"
        });
      }
      return Object.values(makers).flatMap(maker => kept[maker] || []);
    },
    async run({ system, prompt, model, effort, room, signal, onText }) {
      const body = { model, stream: true, max_tokens: room, messages: [{ role: "system", content: system }, { role: "user", content: prompt }] };
      if (effort) body.reasoning = { effort };
      const res = await request("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST", signal, body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + await getToken("openrouter"), "X-Title": "M3U Multi-Importer" }
      });
      if (res.status === 401) logout("openrouter");
      if (!res.ok) throw await aiError(res);
      let text = "", cost = null;
      await readStream(res, d => {
        const delta = ((d.choices || [])[0] || {}).delta || {};
        if (delta.content) { text += delta.content; onText(text); }
        if (d.usage && d.usage.cost != null) cost = d.usage.cost;
      });
      return { text, cost };
    }
  },

  claude: {
    name: "srcClaude", many: "manyPaid", batch: 120,
    paid: true,
    headers: () => ({ "x-api-key": settings.claudeKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" }),
    async models() {
      const res = await request("https://api.anthropic.com/v1/models?limit=100", { headers: this.headers() });
      if (!res.ok) throw await aiError(res);
      const { data } = await readBody(res);
      return (data.data || []).filter(m => !m.lifecycle || m.lifecycle === "active").map(m => {
        const e = (m.capabilities || {}).effort || {};
        return { id: m.id, name: m.display_name || m.id, max: m.max_tokens, price: CLAUDE_PRICES[m.id], efforts: e.supported ? EFFORTS.filter(x => e[x] && e[x].supported) : [], effort: "medium" };
      });
    },
    async run({ system, prompt, model, effort, room, price, signal, onText }) {
      const body = { model, stream: true, max_tokens: room, system, messages: [{ role: "user", content: prompt }] };
      if (effort) body.output_config = { effort };
      const res = await request("https://api.anthropic.com/v1/messages", {
        method: "POST", signal, headers: { ...this.headers(), "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      if (!res.ok) throw await aiError(res);
      let text = "", tokensIn = 0, tokensOut = 0;
      await readStream(res, d => {
        if (d.type === "content_block_delta" && d.delta.type === "text_delta") { text += d.delta.text; onText(text); }
        if (d.type === "message_start") tokensIn = ((d.message || {}).usage || {}).input_tokens || 0;
        if (d.type === "message_delta" && d.usage) tokensOut = d.usage.output_tokens || tokensOut;
      });
      return { text, cost: price && tokensOut ? (tokensIn * price[0] + tokensOut * price[1]) / 1e6 : null };
    }
  }
};

const aiStatus = (message, kind) => show($("aiStatus"), message, kind);
const currentModel = () => (modelLists[settings.aiSource] || []).find(m => m.id === $("aiModel").value);

// Un réglage : le panneau se ferme, et le bouton de l'accueil lance
const onlySets = () => asks() && (settings.aiSource === "free" || $("aiDialog").dataset.part === "count");

function renderAi() {
  const src = settings.aiSource, plan = src === "plan";
  document.querySelectorAll('[name="aiSource"]').forEach(radio => {
    radio.checked = radio.value === src;
    if (radio.checked) radio.closest(".card").after($("aiDetails")); // les détails s'ouvrent sous l'option choisie
  });
  $("aiInfo").textContent = t("info" + src[0].toUpperCase() + src.slice(1));
  document.querySelectorAll("#aiDetails [data-src]").forEach(node => { node.hidden = node.dataset.src !== src; });
  $("btnOpenRouter").textContent = isConnected("openrouter") ? t("disconnect") : t("connect", { x: "OpenRouter" });
  // La demande s'écrit à un seul endroit : sur l'accueil. Ici, seulement pour compléter la playlist ouverte
  const here = !asks();
  const { part } = $("aiDialog").dataset, count = part === "count";
  $("aiTitle").textContent = t(count ? albumsWanted() ? "howManyAlbums" : "howMany" : part === "source" ? "whichAi" : !here && plan ? "askMine" : rows.length ? "addMore" : "aiTitle");
  if (AI[src].paid) $("aiPaid").open = true;
  $("aiPrompt").hidden = !here;
  renderAiCount();
  const usable = !plan && (!LOGIN[src] || isConnected(src));
  $("aiModelBox").hidden = !usable;
  $("aiCost").hidden = true;
  const loaded = usable && loadModels(src);
  // Safari iOS coupe un texte qui change dans un pied collé pendant que le contenu change de hauteur : la mise en page passe d'abord
  void $("aiDialog").offsetHeight;
  $("btnAiGo").textContent = t(onlySets() ? "aiDone" : plan ? "paste" : AI[src].paid ? "generatePaid" : "generate");
  $("btnAiGo").disabled = !onlySets() && src === "openrouter" && !isConnected("openrouter");
  return loaded;
}

function renderAiCount() {
  const n = aiCount(), src = settings.aiSource, slider = $("aiSlider"), many = $("aiMany");
  slider.value = n;
  slider.style.setProperty("--f", slider.value / slider.max * 100 + "%");
  many.hidden = n <= MANY;
  if (many.hidden) return;
  const risk = t(AI[src].many, { s: sendsFor(aiRequest().withSpares) });
  many.textContent = neat(risk + (settings.platform === "ytmusic" ? "\n" + t("manyYt") : ""));
}

// Plafond réel : la réponse ne peut pas dépasser la réserve demandée au service
function renderCost() {
  const m = currentModel();
  $("aiCost").hidden = !m || !AI[settings.aiSource].paid;
  if (!m) return;
  const ask = aiRequest();
  // Chaque envoi relit les titres déjà reçus, quarante signes chacun au plus
  const sends = sendsFor(ask.withSpares), again = sends > 1 ? Math.min(memory(), ask.withSpares * 40) : 0;
  const tokensIn = (ask.system(ask.withSpares).length + ask.prompt.length + again) / 3, room = answerRoom(chosenEffort(m), m.max);
  $("aiCost").textContent = m.price ? t("costMax", { c: dollars(sends * ((tokensIn * m.price[0] + room * m.price[1]) / 1e6 + (m.price[2] || 0))) }) : t("costUnknown");
}

// La clé Claude vient d'être saisie : la liste des modèles, demandée avec elle, dit si elle est bonne
async function tryClaude() {
  if ($("claudeKey").value.trim() !== settings.claudeKey) delete modelLists.claude;
  save({ claudeKey: $("claudeKey").value.trim() });
  aiStatus(settings.claudeKey ? "" : t("aiNoKey"), "bad");
  if (await renderAi()) aiStatus(t("keyOk"));
}

async function loadModels(src) {
  if (!modelLists[src]) {
    $("aiModel").replaceChildren(el("option", { textContent: "..." }));
    const { claudeKey } = settings, old = () => src === "claude" && settings.claudeKey !== claudeKey; // la réponse d'une clé remplacée depuis
    let list;
    try { list = await AI[src].models(); }
    catch (e) { if (settings.aiSource === src && !old()) { $("aiModelBox").hidden = true; aiStatus(e.message, "bad"); } return; }
    if (old()) return;
    modelLists[src] = list;
    if (settings.aiSource !== src) return;
  }
  const groups = new Map();
  for (const m of modelLists[src]) {
    const option = el("option", { value: m.id, textContent: m.name });
    if (!m.group) { groups.set(m.id, option); continue; }
    if (!groups.has(m.group)) groups.set(m.group, el("optgroup", { label: m.group }));
    groups.get(m.group).append(option);
  }
  $("aiModel").replaceChildren(...groups.values());
  $("aiModelChoice").hidden = modelLists[src].length < 2;
  // Par défaut, un modèle de prix moyen plutôt que le plus récent, souvent le plus cher
  const chosen = modelLists[src].find(m => m.id === settings.aiModels[src]) || modelLists[src].find(m => /sonnet/.test(m.id));
  if (chosen) $("aiModel").value = chosen.id;
  renderEfforts();
  return true;
}

function renderEfforts() {
  const m = currentModel(), efforts = m ? m.efforts : [];
  $("aiEffortBox").hidden = !efforts.length;
  $("aiEffort").replaceChildren(...efforts.map(e => el("option", { value: e, textContent: t("e_" + e) })));
  const wanted = settings.aiEfforts[settings.aiSource];
  $("aiEffort").value = efforts.includes(wanted) ? wanted : m && efforts.includes(m.effort) ? m.effort : efforts[0] || "";
  renderCost();
}

// part : ce que montre le panneau quand la demande s'écrit sur l'accueil. Sur une playlist, l'IA la complète.
function openAi(part = "ask") {
  if (asks()) save({ aiPrompt: $("tracks").value.trim() });
  $("aiDialog").dataset.part = asks() ? part : "";
  $("aiPrompt").value = settings.aiPrompt;
  $("aiCount").value = aiCount();
  $("claudeKey").value = settings.claudeKey;
  $("aiAnswer").value = "";
  aiStatus("");
  showAi();
}

// Un panneau fermé rend la main à ce qui l'avait avant : au champ, le clavier se rouvrirait
let openedAt = 0;
function openPanel(id) {
  if ($(id).open) return;
  $("tracks").blur();
  $(id).showModal();
  openedAt = performance.now();
}
// Un double appui ouvre le panneau, puis tombe dedans ou à côté : ce second appui ne compte pas
const settled = () => performance.now() - openedAt > 600;

function showAi() {
  openPanel("aiDialog");
  renderAi();
}

// Les titres complètent la playlist ouverte, ou en font une neuve ; ceux de trop restent en réserve
// problem : pourquoi il manque des titres. hold : la personne a touché « Arrêter », rien d'autre ne part
function acceptAnswer({ name, lines }, n, bill = "", problem = "", hold = false) {
  if (!lines.length) return false;
  const known = knownLines(), found = lines.filter(l => !known.includes(l)), used = found.slice(0, n);
  const aiLines = Object.fromEntries(used.map(l => [l, l])), aiSpares = found.slice(n);
  if (rows.length) {
    rows.push(...used.map(newRow));
    save({ aiLines: { ...settings.aiLines, ...aiLines }, aiSpares, plName: settings.plName.trim() ? settings.plName : name });
    fillFields();
    saveRows();
  } else newList(used, { name, aiLines, aiSpares });
  $("aiDialog").close();
  const intro = (used.length ? t("aiMade", { n: used.length }) : t("aiKnown")) + (bill && " " + bill) + (problem && "\n" + problem);
  showList(used.length && !bill && !problem && isConnected(settings.platform) ? "" : intro, problem || !used.length ? "bad" : "", hold); // sans coût ni problème, la playlist parle d'elle-même
  return true;
}

// La recherche se passe sur l'écran de la playlist, le disque en marche. Un échec ramène d'où l'on vient, la demande intacte.
let aiTurn = 0; // change quand le panneau se ferme : la demande qui attendait les modèles est abandonnée
async function generate() {
  const src = settings.aiSource, ask = aiRequest(), fromSheet = $("aiDialog").open;
  if (src === "plan") {
    let text = $("aiAnswer").value;
    if (!text.trim()) text = await paste();
    const answer = parseAnswer(withoutAsk(text));
    // Plus de titres que demandé : la personne en a voulu davantage dans son IA
    if (!acceptAnswer(answer, answer.lines.length > ask.withSpares ? answer.lines.length : ask.n)) aiStatus(t("pasteKo"), "bad");
    return;
  }
  if (!ask.prompt) { aiStatus(t("aiNoPrompt"), "bad"); $("aiPrompt").focus(); return; }
  if (src === "claude" && !settings.claudeKey) { aiStatus(t("aiNoKey"), "bad"); $("claudeKey").focus(); return; }
  if (busy) return;
  const turn = ++aiTurn, priced = !AI[src].paid || !$("aiCost").hidden && settled(); // rien ne se paie sans que le prix se soit vu
  setBusy("other"); // un second appui pendant que les modèles se chargent paierait deux fois
  await loadModels(src);
  if (turn !== aiTurn) return; // panneau fermé entre-temps, même s'il est rouvert : rien ne part sans un nouvel appui
  setBusy("");
  if (settings.aiSource !== src || !priced || (fromSheet && !$("aiDialog").open)) return;
  const model = currentModel();
  if (!model) return;
  const effort = chosenEffort(model);
  aiAbort = new AbortController();
  $("aiDialog").close();
  setBusy("ai");
  go();
  status(t("thinking"));
  const all = { name: "", lines: [] }, sends = AI[src].paid ? sendsFor(ask.withSpares) : Infinity; // ce que le prix affiché compte
  let sent = 0, cost = null, failure = null, partial = "", before;
  const add = text => {
    const { name, lines } = parseAnswer(text);
    return { name: all.name || name, lines: [...new Set([...all.lines, ...lines])] };
  };
  const tell = n => { status(t("generating", { n })); progress(Math.min(n, ask.n), ask.n); };
  try {
    // Le modèle gratuit répond par lots ; un lot qui n'apporte rien de neuf arrête la demande
    do {
      before = all.lines.length;
      const count = Math.min(ask.withSpares - before, AI[src].batch);
      const answer = await AI[src].run({
        system: ask.system(count, all.lines), prompt: ask.prompt, model: model.id, price: model.price,
        effort, room: answerRoom(effort, model.max), signal: aiAbort.signal, onText: text => { partial = text; tell(add(text).lines.length); }
      });
      Object.assign(all, add(answer.text));
      if (answer.cost != null) cost = (cost || 0) + answer.cost;
      tell(all.lines.length);
    } while (all.lines.length < ask.n && all.lines.length > before && ++sent < sends);
  } catch (e) { failure = e; Object.assign(all, add(partial)); } // ce qui est arrivé avant la coupure est peut-être payé
  aiAbort = null;
  setBusy("");
  const stopped = !!failure && failure.name === "AbortError", cut = AI[src].paid && (stopped || !!partial && !!failure); // l'envoi coupé peut être facturé
  const bill = cost != null ? t(cut ? "costCut" : AI[src].exactCost ? "costReal" : "costAbout", { c: dollars(cost) }) : cut ? t("costMaybe") : "";
  if (acceptAnswer(all, ask.n, bill, stopped ? t("stoppedAi") : failure ? failure.message : "", stopped)) return;
  const why = stopped ? bill : failure ? failure.message : t("aiEmpty");
  go();
  renderResults();
  status(fromSheet ? "" : why, "bad");
  if (fromSheet) { showAi(); aiStatus(why, "bad"); }
}

const askKey = () => albumsWanted() ? "askAlbums" : "askTracks";
const askText = ask => t(askKey(), { n: ask.withSpares, x: ask.prompt }) + (ask.avoid.length ? "\n" + t("askAvoid") + "\n" + ask.avoid.join("\n") : "");

// Enlève la demande, collée à la place de la réponse ou avec elle. La réponse, elle, peut redire un titre qu'elle cite.
function withoutAsk(text) {
  const [first, ...rules] = t(askKey(), { n: "#", x: "" }).split("\n").map(l => l.trim()), last = rules[rules.length - 1];
  const lines = text.split(/\r?\n/).map(l => l.trim()), starts = l => first.split("#").every(part => l.includes(part)); // le nombre a pu changer
  while (lines.includes(last)) {
    const end = lines.indexOf(last);
    let start = end;
    while (start >= 0 && !starts(lines[start])) start--;
    if (start < 0) start = end;
    lines.splice(start, end - start + 1);
    if (lines[start] !== t("askAvoid")) continue;
    const known = knownLines();
    do lines.splice(start, 1); while (known.includes(lines[start]));
  }
  return lines.filter(l => !rules.includes(l)).join("\n");
}

// Ouvre l'IA avec la demande, et la copie au cas où elle ne s'afficherait pas ou serait trop longue pour un lien
function openWithPlan(event) {
  const ask = aiRequest();
  if (!ask.prompt) { event.preventDefault(); aiStatus(t("aiNoPrompt"), "bad"); $("aiPrompt").focus(); return; }
  const text = askText(ask);
  copy(text);
  const { url, x, byHand } = event.currentTarget.dataset, query = encodeURIComponent(text);
  const filled = byHand === undefined && query.length < 4000; // Gemini ne prend pas la demande dans son adresse
  event.currentTarget.href = filled ? url + "?q=" + query : url;
  aiStatus(filled ? "" : t("planPaste", { x }));
}

// ---------------------------------------------------------------- Affichage
function renderAccount() {
  const name = settings.platform, { note, site } = LOGIN[name];
  $("account").hidden = isConnected(name);
  $("accountOk").hidden = !isConnected(name);
  $("accountOk").lastElementChild.textContent = linkedTo(name);
  $("btnAccount").lastElementChild.textContent = t("connect", { x: service().label });
  $("accountText").textContent = note ? t(note, { x: t("connect", { x: service().label }) }) : oneTap(name) ? t("loginNote", { x: site }) : "";
  document.querySelectorAll("[data-account]").forEach(box => {
    box.checked = isConnected(box.dataset.account);
    box.closest(".opt").querySelector("small").textContent = t(box.checked ? "accountOn" : "accountOff");
  });
  $("btnPass").hidden = !isConnected("qobuz");
  // YouTube Music ne se propose qu'une fois son identifiant Google posé : son onglet ne mènerait nulle part
  const ready = p => !LOGIN[p].ownId || direct(p) || settings.platform === p;
  document.querySelectorAll(".tab, [data-account]").forEach(node => { (node.closest(".opt") || node).hidden = !ready(node.dataset.p || node.dataset.account); });
  const tabs = choices($("services"));
  $("services").style.setProperty("--n", $("services").dataset.n = tabs.length);
  $("services").style.setProperty("--at", tabs.findIndex(tab => tab.dataset.p === settings.platform));
  renderBar(); // son bouton attend la connexion
}

function render() { renderResults(); renderPage(); }
// Tout sauf les lignes
function renderPage() {
  document.documentElement.lang = settings.lang.toLowerCase();
  document.querySelectorAll("[data-t]").forEach(node => { node.textContent = neat(t(node.dataset.t, { x: node.dataset.x })); });
  document.querySelectorAll("[data-label]").forEach(node => { node.setAttribute("aria-label", t(node.dataset.label)); if (node.tagName === "BUTTON") node.title = t(node.dataset.label); });
  document.querySelectorAll(".tab").forEach(tab => tab.setAttribute("aria-pressed", tab.dataset.p === settings.platform));
  document.querySelectorAll(".pageUrl").forEach(node => { node.textContent = pageUrl(); });
  $("lang").value = settings.lang;
  $("albumWrap").hidden = !service().albums;
  $("tracks").placeholder = t("hint");
  $("aiPrompt").placeholder = t("aiHint");
  $("plName").placeholder = t("plDefault");
  renderAccount();
  renderMine();
  renderCount();
}

// Le mode album vaut pour le texte écrit et la playlist qui en sort
function pickAlbums(textAlbums) {
  save({ textAlbums });
  fillFields();
  renderCount();
}

// Remet dans la page ce que les réglages gardent
function fillFields() {
  $("plName").value = settings.plName;
  $("tracks").value = settings.tracks;
  $("albumMode").checked = settings.textAlbums;
}

// ---------------------------------------------------------------- Relier un service sans bouton de connexion
// Qobuz ne donne pas d'identifiant aux petites apps. La personne se connecte donc sur le lecteur web de Qobuz, et un signet,
// lancé là-bas, ouvre l'app et lui donne sa propre session, d'une fenêtre à l'autre, une seule fois : l'app rechargée ne reprend
// pas un compte coupé. D'un appareil à l'autre, elle passe par l'adresse « #qobuz=… » : après le « # », le navigateur n'envoie
// rien à un serveur.
const QOBUZ = "https://play.qobuz.com";
const qobuzLink = () => pageUrl() + "#qobuz=" + encodeURIComponent(settings.qToken) + (settings.qAppId === DEFAULTS.qAppId ? "" : "&app=" + encodeURIComponent(settings.qAppId));
const quoted = (key, vars) => t(key, vars).replace(/'/g, "\\'");
const bookmark = () => "javascript:" + encodeURI(`(()=>{const q='${QOBUZ}',a=${JSON.stringify(pageUrl())},o='${location.origin}';let s,w;if(location.origin!==q){open(q+'/discover')||(location.href=q+'/discover');return}`
  + `try{s=JSON.parse(localStorage.getItem('localuser'))}catch(e){}if(!s||!s.token){alert('${quoted("qobuzFirst")}');location.href='https://www.qobuz.com/signin/oauth?ext_app_id=${DEFAULTS.qAppId}&redirect_url='+encodeURIComponent(q+'/discover');return}`
  + `w=open(a);if(!w){alert('${quoted("popup", { x: "play.qobuz.com" })}');return}onmessage=e=>{if(e.source===w&&e.origin===o){onmessage=null;w.postMessage({qobuz:s.token},o)}}})()`);

// Celui de Deezer. Il ne relaie que les gestes de playlist de l'app, et n'écoute qu'elle ; le jeton que Deezer demande avec chaque
// geste reste sur sa page. Rappelé toutes les secondes et demie, il retrouve l'app rechargée. Le changer oblige chacun à le glisser à
// nouveau : tout ce qui peut se décider dans l'app s'y décide.
const deezerBookmark = () => "javascript:" + encodeURI(`(()=>{const D='${DEEZER}',A=${JSON.stringify(pageUrl())},O='${location.origin}',I='m3uPont';if(location.origin!==D){open(D+'/',I);return}if(window.m3uEnd)m3uEnd();`
  + `const OK=/^(search\\.music|song\\.getListByAlbum|deezer\\.pagePlaylist|playlist\\.(create|addSongs|deleteSongs|update|delete))$/;let j='',app=opener,met,beat,bar;`
  + `const gw=async(m,p)=>{const r=await fetch(D+'/ajax/gw-light.php?input=3&api_version=1.0&cid=1&method='+m+'&api_token='+encodeURIComponent(j),{method:'POST',credentials:'include',body:JSON.stringify(p||{})});return{s:r.status,b:await r.json()}},`
  + `me=async()=>{j='';const{b:{results:r}}=await gw('deezer.getUserData');j=r.checkForm;return +r.USER.USER_ID},`
  + `say=x=>{if(app)app.postMessage(x,O)},bye=()=>say({deezer:'fin'}),`
  + `hear=async e=>{if(e.source!==app||e.origin!==O)return;const{n,m,p}=e.data;if(m==='fin')return m3uEnd();`
  + `if(m==='bonjour'){if(!met)app.focus();met=1;bar=bar||document.body.appendChild(document.createElement('div'));bar.id=I;bar.textContent=p;bar.style.cssText='position:fixed;z-index:2147483647;top:12px;left:50%;transform:translateX(-50%);max-width:80vw;padding:12px 20px;border-radius:24px;background:rgb(20,20,20);color:rgb(255,255,255);font:600 15px system-ui;box-shadow:0 4px 24px rgba(0,0,0,.5)';return}`
  + `if(!OK.test(m))return;try{let r=await gw(m,p);if((r.b.error||{}).VALID_TOKEN_REQUIRED)r=await me()?await gw(m,p):{s:401};say({n,...r})}catch(x){say({n,s:0})}};`
  + `window.m3uEnd=()=>{clearInterval(beat);removeEventListener('message',hear);removeEventListener('pagehide',bye);if(bar)bar.remove();window.m3uEnd=0};`
  + `me().then(id=>{if(!id){alert('${quoted("deezerFirst")}');location.href='https://account.deezer.com/login/';return}`
  + `const go=()=>{app=open(A);if(!app)alert('${quoted("popup", { x: "www.deezer.com" })}')},hi=()=>say({deezer:'pret',first:!met});if(!app)go();else setTimeout(()=>{if(!met)go()},1500);`
  + `addEventListener('message',hear);addEventListener('pagehide',bye);beat=setInterval(hi,1500);hi()},()=>alert('${quoted("deezerOdd")}'))})()`);
const openDeezer = () => open(DEEZER + "/", "m3uPont"); // toujours le même onglet, qui garde le lien avec celui-ci

function hearDeezer({ source, data }) {
  if (data.deezer === "pret") meetDeezer(source, data.first);
  else if (!bridge || source !== bridge.page) return;
  else if (data.deezer === "fin") loseDeezer();
  else if (bridge.waiting.has(data.n)) bridge.waiting.get(data.n).done(data);
}
// first : la personne vient de cliquer le favori ; sinon, c'est l'app qui s'est rechargée
function meetDeezer(page, first) {
  const hello = () => page.postMessage({ m: "bonjour", p: t("deezerStay") }, DEEZER);
  if (isConnected("deezer") && (page === bridge.page || busy)) {
    if (first && page === bridge.page) hello(); // le favori cliqué deux fois : sans réponse, il ouvrirait une seconde app
    return;
  }
  leaveDeezer();
  bridge = { page, waiting: new Map(), watch: setInterval(() => page.closed && loseDeezer(), 1000) }; // fermé, il ne dit pas toujours adieu
  hello();
  if (!first) { renderAccount(); return; }
  save({ dzReady: true });
  arrived("deezer");
}
function leaveDeezer() {
  if (!bridge) return;
  const { page, waiting, watch } = bridge;
  bridge = null;
  clearInterval(watch);
  page.postMessage({ m: "fin" }, DEEZER);
  for (const { fail } of waiting.values()) fail();
}
// Son onglet s'est fermé, rechargé, ou ne répond plus
function loseDeezer() {
  leaveDeezer();
  renderAccount();
  if (!busy && settings.platform === "deezer" && (!started() || changed())) status(t("deezerGone"), "bad"); // tout est envoyé : rien à refaire
}

// Un compte refusé en plein travail : Spotify et Google se reconnectent d'un bouton, le panneau s'ouvre pour les autres
const relink = failure => { if (failure && failure.code === 401 && !oneTap(settings.platform)) openLink(settings.platform, failure.message, "check"); };

// why : pourquoi la connexion est à refaire ; next : « check » pour reprendre la recherche une fois relié
function openLink(name, why = "", next = "") {
  const on = isConnected(name) && !why;
  disk.write(PENDING_KEY, { name, next, at: Date.now() }); // le signet reviendra dans une page neuve
  $("linkTitle").textContent = t("connect", { x: SERVICES[name].label });
  show($("linkStatus"), why, "bad");
  document.querySelectorAll("[data-link]").forEach(node => { node.hidden = node.dataset.link !== name; });
  $("qobuzOff").hidden = on;
  $("qobuzHome").hidden = !navigator.standalone; // l'app de l'écran d'accueil d'un iPhone a son propre rangement, à part de Safari
  $("qobuzOn").hidden = !on;
  show($("keyStatus"), "");
  show($("passStatus"), "");
  $("googleKey").open = !!settings.ytClientId;
  if (on && name === "qobuz") drawQr();
  $("btnCopyLink").textContent = t("copyLink");
  for (const p of ["qobuz", "deezer"]) {
    $(p + "Drag").textContent = neat(dragText());
    $(p + "Back").textContent = neat(t(p + "Back", { x: t("connect", { x: SERVICES[p].label }) }));
  }
  $("appIdBox").hidden = settings.qAppId === DEFAULTS.qAppId;
  $("qAppId").value = settings.qAppId;
  $("bookmark").href = bookmark();
  $("bookmarkDeezer").href = deezerBookmark();
  $("deezerFirst").hidden = settings.dzReady;
  $("deezerCarry").hidden = !rows.length;
  $("btnLostBookmark").hidden = !settings.dzReady;
  $("qToken").value = "";
  showWays();
  if (name === "qobuz") askServer(); // l'app d'un écran d'accueil reste ouverte des jours
  $("qToken").placeholder = t("qobuzHere");
  $("ytClientId").value = settings.ytClientId;
  openPanel("linkDialog");
}

// Relier Qobuz : le mot de passe d'abord, si le serveur le permet. Sans lui, l'autre façon est la seule : elle est ouverte
function showWays() {
  $("qobuzForm").hidden = !settings.server.qobuz;
  $("qobuzWays").open = !settings.server.qobuz || !!$("qToken").value;
}

// Une clé d'IA ou un mot de passe collés là par erreur ne partent nulle part
const isQobuzToken = text => /^(?!sk-|gsk_|gh[a-z]_|github_pat_|xai-|pplx-|hf_|AIza)[\w.~+/=-]{40,4000}$/.test(text);
// Une clé ne vaut qu'avec l'« App ID » de l'app qui l'a obtenue. Un lien porte le sien s'il diffère de celui d'ici ; une clé nue vient sans
function qobuzIn(text) {
  const [, inLink] = text.match(/#qobuz=([^&\s]+)/) || [];
  try {
    const token = inLink ? decodeURIComponent(inLink) : text.replace(/^[\s"']+|[\s"',]+$/g, "");
    return isQobuzToken(token) ? { token, appId: inLink && ((text.match(/&app=(\d+)/) || [])[1] || DEFAULTS.qAppId) } : {};
  } catch { return {}; }
}
const dragText = () => t("qobuzDrag", { x: /Mac/.test(navigator.platform) ? "Cmd" : "Ctrl" });

// Une clé n'est gardée qu'une fois acceptée par Qobuz, à qui l'app fait chercher un titre
let qobuzTurn = 0, passTurn = 0; // « Tout effacer » pendant la vérification l'annule ; passTurn : le tour du dernier mot de passe envoyé
const lockQobuz = on => { $("btnQobuz").disabled = $("btnQobuzPass").disabled = on; };
async function takeQobuz(token, appId = DEFAULTS.qAppId) {
  const turn = ++qobuzTurn;
  const here = $("linkDialog").open && !$("qobuzOff").hidden;
  const tell = (message, kind) => { if (here) show($("keyStatus"), message, kind); else status(message, kind); };
  lockQobuz(true);
  $("qobuzWays").open = true; // là où « tell » écrit
  show($("passStatus"), ""); // un mot de passe en attente cède la place
  tell(t("qobuzChecking"));
  const code = await askQobuz("/track/search", { query: "a", limit: 1 }, false, token, appId).then(res => res.status, () => 0);
  if (turn !== qobuzTurn) return;
  lockQobuz(false);
  if (code !== 200) {
    const refused = code === 401 || code === 400; // la clé, ou son « App ID »
    if (!here) {
      status("");
      openLink("qobuz", "", (disk.read(PENDING_KEY) || {}).next);
      $("qobuzOff").hidden = false; // un compte déjà relié le reste, et cacherait le refus
      $("qobuzOn").hidden = true;
      $("qobuzWays").open = true;
      $("qToken").value = token;
      $("qAppId").value = appId;
    }
    if (!here || refused) $("appIdBox").hidden = !refused;
    show($("keyStatus"), t(refused ? "qobuzBad" : "qobuzDown"), "bad");
    return;
  }
  save({ qToken: token, qAppId: appId });
  arrived("qobuz");
}

// Qobuz par e-mail et mot de passe. Il part une fois, dans le corps de la demande, et ne se garde nulle part. La clé vient de Qobuz
// lui-même : elle se garde sans autre vérification
async function loginQobuz() {
  const email = $("qEmail").value.trim(), password = $("qPass").value, box = $("passStatus"), appId = DEFAULTS.qAppId;
  if (!email || !password) { show(box, t("qobuzPassEmpty"), "bad"); return; }
  const turn = passTurn = ++qobuzTurn;
  lockQobuz(true);
  show(box, t("qobuzChecking"));
  const { code, token } = await askQobuz("/user/login", { email, password, app_id: appId }, true, "", appId)
    .then(async res => ({ code: res.status, token: (await readBody(res)).data.user_auth_token })).catch(() => ({}));
  if (turn !== qobuzTurn) return;
  lockQobuz(false);
  if (token) { save({ qToken: token, qAppId: appId }); arrived("qobuz"); return; }
  show(box, code === 429 ? t("slowLater", { x: "Qobuz" }) : t([400, 401].includes(code) ? "qobuzPassBad" : "qobuzPassDown"), "bad");
}

// Fermer le panneau, c'est renoncer au mot de passe envoyé ; la vérification d'une clé, elle, va à son terme
function leaveQobuz() {
  $("qPass").value = "";
  if (passTurn !== qobuzTurn) return;
  qobuzTurn++;
  lockQobuz(false);
}

// Ce que le serveur permet se règle chez lui : la connexion Qobuz par mot de passe, et l'identifiant Google, public, de YouTube
// Music. L'app suit sans nouvelle version. Muet, il ne change rien ; un serveur d'avant répond par du texte, et ne permet rien.
async function askServer() {
  const text = await fetch(PROXY + "/?reglages").then(res => res.ok ? res.text() : "").catch(() => "");
  if (!text) return;
  const { qobuz, google } = text.startsWith("{") ? JSON.parse(text) : {};
  const server = { qobuz: qobuz === true, google: /^[\w-]+\.apps\.googleusercontent\.com$/.test(google) ? google : "" };
  if (JSON.stringify(server) === JSON.stringify(settings.server)) return;
  save({ server });
  renderAccount();
  showWays();
}

// Un compte relié sans quitter l'app, ou par un favori : elle montre ce service, sauf au milieu d'un travail, et ce qui l'attendait repart
function arrived(name) {
  const pending = disk.read(PENDING_KEY) || {};
  disk.remove(PENDING_KEY);
  $("linkDialog").close();
  if (settings.platform !== name && !rows.length && !busy) save({ platform: name });
  renderPage();
  linked(name, pending.name === name && pending.next);
}

// N'importe qui peut fabriquer une adresse « #qobuz= » avec son propre compte, où iraient les playlists d'un autre :
// l'app demande toujours. Le message, lui, ne peut venir que du site de Qobuz.
function receiveQobuz() {
  if (!location.hash.startsWith("#qobuz=")) return;
  const { token, appId } = qobuzIn(location.hash);
  history.replaceState(null, "", pageUrl()); // la connexion ne reste pas dans l'adresse
  if (!token) status(t("qobuzNone"), "bad");
  else if (confirm(t("qobuzAsk"))) takeQobuz(token, appId);
}
function askOpener() {
  addEventListener("message", e => {
    if (e.origin === DEEZER && e.data) hearDeezer(e);
    if (e.origin !== QOBUZ || !e.data || !e.data.qobuz) return;
    if (isQobuzToken(e.data.qobuz)) takeQobuz(e.data.qobuz); else openLink("qobuz", t("qobuzOdd"));
  });
  if (opener) opener.postMessage("qobuz", QOBUZ);
}

function drawQr() {
  const code = qrCode(qobuzLink());
  $("qr").hidden = !code; // une clé trop longue pour un code se copie encore
  if (code) $("qr").innerHTML = `<svg viewBox="0 0 ${code.size} ${code.size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path d="${code.path}"/></svg>`;
}

function openSettings() {
  $("boxSpotifyId").hidden = !!SPOTIFY_CLIENT_ID;
  $("btnGoogleId").hidden = !!(GOOGLE_CLIENT_ID || settings.server.google) && !settings.ytClientId; // le sien passe avant : il doit pouvoir se corriger
  $("spClientId").value = settings.spClientId;
  openPanel("settingsDialog");
  renderAccount();
}

function wipe() {
  if (!confirm(t("wipeConfirm"))) return;
  leaveDeezer();
  newList([]);
  const { lang, server } = settings;
  qobuzTurn++;
  lockQobuz(false);
  disk.remove(SETTINGS_KEY); // d'abord : un autre onglet ouvert cesse alors d'écrire
  disk.keys("m3u_").forEach(k => disk.remove(k));
  try { sessionStorage.clear(); } catch { /* stockage bloqué */ }
  Object.assign(settings, DEFAULTS, { lang, server, aiModels: {}, aiEfforts: {} });
  delete modelLists.claude;
  searchCache.clear(); openedAlbums.clear(); cacheChanged = false;
  fillFields();
  $("qEmail").value = "";
  $("settingsDialog").close();
  go();
  render();
  status(t("wiped"));
}

// ---------------------------------------------------------------- Démarrage
function start() {
  if (!I18N[settings.lang]) {
    const wanted = (navigator.language || "fr").slice(0, 2).toUpperCase();
    settings.lang = I18N[wanted] ? wanted : "FR";
  }
  if (!SERVICES[settings.platform]) settings.platform = "spotify";

  const on = (id, event, fn) => $(id).addEventListener(event, fn);
  // Un bouton touché ne ferme pas le clavier : la page se remettrait en place, et le bouton partirait de sous le doigt
  addEventListener("mousedown", e => { if (document.activeElement === $("tracks") && e.target.closest("button, .wish label")) e.preventDefault(); });
  on("lang", "change", e => { save({ lang: e.target.value }); status(""); render(); });
  document.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => {
    if (tab.dataset.p !== settings.platform) switchTo(tab.dataset.p);
  }));
  on("btnAccount", "click", () => connect(settings.platform, $("tracks").value.trim() && !asks() ? "check" : "")); // la recherche part seule au retour
  document.querySelectorAll("[data-account]").forEach(box => box.addEventListener("change", () => {
    const name = box.dataset.account;
    if (!box.checked) {
      if (LOGIN[name].key && !confirm(t("unlinkAsk", { x: labelOf(name) }))) box.checked = true; else logout(name); // le relier est plus long
      return;
    }
    $("settingsDialog").close(); // « close » redessine tout : l'interrupteur s'allumera une fois le compte relié
    connect(name);
  }));
  on("plName", "input", e => { save({ plName: e.target.value }); renderBar(); saveSoon(); });
  on("plName", "change", saveRows);
  on("plName", "keydown", e => { if (e.key === "Enter") e.target.blur(); });
  on("tracks", "input", e => {
    save({ tracks: e.target.value });
    status("");
    if (!e.target.value.trim()) pickAlbums(false); else renderCount();
    showCaret();
  });
  on("tracks", "keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !busy && (asks() || e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } });
  const write = text => { $("tracks").value = text; $("tracks").dispatchEvent(new Event("input")); }; // comme si la personne l'avait tapé
  document.querySelectorAll("#tries button").forEach((button, i) => {
    button.addEventListener("click", () => { showSleeve(i); write(button.textContent); });
  });
  on("btnEdit", "click", leave);
  on("albumMode", "change", e => pickAlbums(e.target.checked));
  on("btnFile", "click", () => $("file").click());
  on("file", "change", async e => { const file = e.target.files[0]; await openFile(file); e.target.value = ""; });
  // Sur ordinateur, un .m3u se glisse aussi sur la page
  const dropped = e => { const file = e.dataTransfer.types.includes("Files"); if (file) e.preventDefault(); return file; };
  addEventListener("dragover", dropped);
  addEventListener("drop", e => { if (dropped(e) && !busy) openFile(e.dataTransfer.files[0]); });
  on("btnClear", "click", () => {
    if (!asks() && !confirm(t("clearConfirm"))) return;
    write("");
    scrollTo(0, 0);
    $("tracks").focus();
  });
  on("btnCheck", "click", () => { if (onHome()) send(); else checkTracks(); });
  on("btnStop", "click", () => { // « Arrêter » prend la place du bouton touché : un double appui n'arrête rien
    if (Date.now() - busySince < 600) return;
    if (aiAbort) aiAbort.abort(); else stopAsked = true;
  });
  on("btnNew", "click", leave);
  on("btnMineAll", "click", () => { renderMine(true); openPanel("mineDialog"); });
  on("btnCreate", "click", createPlaylist);
  on("btnExport", "click", exportFile);

  on("btnCount", "click", () => openAi("count"));
  on("btnAi", "click", () => openAi("source"));
  on("aiPrompt", "input", e => { save({ aiPrompt: e.target.value }); aiStatus(""); renderCost(); });
  on("aiCount", "click", e => e.target.select()); // le nombre tapé remplace l'ancien ; au « focus », Safari défait la sélection
  for (const id of ["aiCount", "aiSlider"]) {
    on(id, "input", e => { settings.aiCount = e.target.value; if (id === "aiSlider") $("aiCount").value = aiCount(); renderAiCount(); renderCost(); });
    on(id, "change", () => { save({ aiCount: aiCount() }); $("aiCount").value = aiCount(); renderCount(); });
  }
  on("aiSources", "change", e => {
    if (e.target.name !== "aiSource") return; // le même bloc contient aussi le modèle, l'effort et la clé
    save({ aiSource: e.target.value }); aiStatus(""); renderAi(); renderCount();
    e.target.closest(".card").scrollIntoView({ block: "nearest" });
  });
  on("aiModel", "change", e => { save({ aiModels: { ...settings.aiModels, [settings.aiSource]: e.target.value } }); renderEfforts(); });
  on("aiEffort", "change", e => { save({ aiEfforts: { ...settings.aiEfforts, [settings.aiSource]: e.target.value } }); renderCost(); });
  on("claudeKey", "change", tryClaude);
  on("claudeKey", "keydown", e => { if (e.key === "Enter") e.target.blur(); });
  on("claudeKey", "paste", e => setTimeout(() => e.target.blur()));
  on("btnClaude", "click", tryClaude);
  on("btnOpenRouter", "click", () => { if (isConnected("openrouter")) { logout("openrouter"); renderAi(); } else login("openrouter", "ai"); });
  document.querySelectorAll("#aiPlanBox a").forEach(a => a.addEventListener("click", openWithPlan));
  on("btnAiGo", "click", () => { if (onlySets()) $("aiDialog").close(); else generate(); }); // un réglage : le bouton de l'accueil lance

  for (const id of ["bookmark", "bookmarkDeezer"]) on(id, "click", e => { e.preventDefault(); show($("linkStatus"), dragText()); }); // il se glisse dans les favoris, et ne sert que sur le site du service
  on("openDeezer", "click", openDeezer);
  on("btnLostBookmark", "click", e => { $("deezerFirst").hidden = false; e.currentTarget.hidden = true; });
  // Un seul bouton : champ vide, il prend ce qui est copié ; collée au champ, la clé part toute seule
  const linkQobuz = async () => {
    const { token, appId = $("qAppId").value.trim() || DEFAULTS.qAppId } = qobuzIn($("qToken").value.trim() || await paste());
    if (token) takeQobuz($("qToken").value = token, appId); else show($("keyStatus"), t("qobuzNone"), "bad");
  };
  on("btnQobuz", "click", linkQobuz);
  on("qToken", "keydown", e => { if (e.key === "Enter") linkQobuz(); });
  on("qToken", "paste", () => setTimeout(linkQobuz));
  on("btnGoogle", "click", () => { if (oneTap("ytmusic")) login("ytmusic", (disk.read(PENDING_KEY) || {}).next); else $("ytClientId").focus(); });
  on("btnCopyLink", "click", async e => { const done = await copy(qobuzLink()); e.target.textContent = t(done ? "copied" : "copyKo"); });
  addEventListener("hashchange", () => { receiveQobuz(); trail(); });
  // Un autre onglet a relié Qobuz, saisi une clé ou tout effacé : celui-ci suit, au lieu de remettre l'ancien à son prochain réglage
  addEventListener("storage", e => {
    const now = disk.read(SETTINGS_KEY);
    if (now && e.key && e.key.startsWith(KEPT_KEY)) {
      if (!rows.length) { renderMine(); renderCount(); }
      else if (e.key === settings.current) {
        const theirs = e.newValue && disk.read(e.key), bare = text => JSON.stringify({ ...JSON.parse(text), at: 0, seen: 0 });
        if (busy) { if (theirs && busy !== "create") ({ made } = theirs); } // envoyée là-bas pendant qu'ici ça cherche : c'est la même
        else if (!theirs || !e.oldValue || bare(e.oldValue) !== bare(e.newValue)) follow(theirs);
      }
    }
    if (e.key !== SETTINGS_KEY) return;
    if (!now || !e.newValue) { // tout effacé : cet onglet n'écrit plus rien, même au milieu d'une recherche, et repart de zéro
      disk.write = () => true;
      leaveDeezer();
      for (const key of [settings.current, CACHE_KEY]) disk.remove(key);
      location.reload();
      return;
    }
    const { qToken = "", qAppId = DEFAULTS.qAppId, claudeKey = "" } = now, same = qToken === settings.qToken;
    if (claudeKey !== settings.claudeKey) delete modelLists.claude;
    Object.assign(settings, { qToken, qAppId, claudeKey });
    if ($("aiDialog").open) { $("claudeKey").value = claudeKey; renderAi(); }
    if (same) return;
    if ($("linkDialog").open) $("linkDialog").close(); else render();
  });
  for (const [id, name] of [["btnPass", "qobuz"], ["btnGoogleId", "ytmusic"]]) on(id, "click", () => { $("settingsDialog").close(); openLink(name); });
  on("btnSettings", "click", openSettings);
  on("settingsDialog", "close", renderAccount);
  on("aiDialog", "close", () => {
    if (busy === "other") { aiTurn++; setBusy(""); }
    save({ aiCount: aiCount() }); // au clavier, Safari ferme le panneau sans dire que le nombre a changé
    renderCount();
  });
  on("qobuzForm", "submit", e => { e.preventDefault(); loginQobuz(); });
  on("linkDialog", "close", () => { leaveQobuz(); $("qr").replaceChildren(); renderAccount(); });
  for (const id of ["spClientId", "ytClientId"]) on(id, "change", e => {
    save({ [id]: e.target.value.trim() || DEFAULTS[id] });
    disk.remove("m3u_" + id); // la copie laissée par l'ancienne version
  });
  addEventListener("resize", growField);
  addEventListener("keyboard", showField);
  // D'un champ d'un panneau à l'autre, le clavier reste ouvert et n'annonce rien
  addEventListener("focusin", e => { if (matchMedia("(pointer: coarse)").matches && e.target.matches("dialog .field:not(select), dialog textarea")) setTimeout(showField, 150); });
  addEventListener("pagehide", () => { if (saving || cacheChanged) saveWork(); });
  on("btnWipe", "click", wipe);

  restore();
  document.body.dataset.screen = screenNow();
  render();
  const asked = [...document.querySelectorAll("#tries button")].findIndex(button => button.textContent === $("tracks").value); // au retour d'une connexion, la même pochette
  showSleeve(asked < 0 ? front : asked);
  bend($("services"), "bendTop");
  bend($("dock"), "bendDock");
  if (made && made.sent.length) status(t("unsure", { x: service().label, n: made.sent.length }), "bad");
  else if (toSearch() && unsearched() < rows.length) status(t("kept"));
  askServer();
  receiveQobuz();
  askOpener();
  finishLogin();
  trail(); // une fois le code de connexion retiré de l'adresse
  if (matchMedia("(hover: hover) and (pointer: fine)").matches && onHome() && !document.querySelector("dialog[open]")) $("tracks").focus({ preventScroll: true });
}
start();
