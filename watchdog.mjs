// Watchdog Mulklick — tourne sur GitHub Actions (.github/workflows/watchdog.yml), indépendamment de
// la base et de l'hébergement du site. Lecture seule : il ne fait que des GET publics et envoie les
// alertes sur Telegram. Aucune clé d'API n'est nécessaire.
// DÉPÔT PUBLIC : aucun secret ni identifiant interne dans ce code, tout passe par les secrets GitHub.
//
// Pages d'accueil (30.12.2026) : mulklick.ch, www.mulklick.ch, maklor.ch, www.maklor.ch et mulklick-renov.ch sont lus
// COMME UN NAVIGATEUR (Sec-Fetch-Mode: navigate, via node:https : le fetch de Node le remplace par « cors »),
// redirections suivies : 200 final + texte de la marque, sinon URGENT avec son. La connexion MAKLOR est URGENT aussi.
//
// Quatre contrôles :
//   A — panne      : GET /api/health → 200 et db_ok=true, 3 essais espacés de 20 s.
//   B — page       : GET /fr/intelligence → les cartes nationales ont une donnée. Deux formats lus :
//                    NOUVEAU (data-card-state="value|reserved|empty" : une donnée masquée aux visiteurs
//                    non connectés compte comme présente) ou ANCIEN (courbes data-spark / « Aucune valeur
//                    actuelle »). Le watchdog reste anonyme : aucune session, aucun cookie, aucune clé.
//   C — fraîcheur  : age_hours (rendu par /api/health) ≤ seuil.
//   D — disque     : disk_level / disk_pct (rendus par /api/health), avec projection du remplissage.
//
// RÈGLE TELEGRAM (Yasir, 23.11.2026 — prioritaire sur toute autre consigne de message) :
//   « Je ne dois pas être dérangé. Je reçois uniquement : 1. URGENT, avec son : une panne en cours
//   (site, API, base, paiement). 2. IMPORTANT, sans son : un risque détecté AVANT la panne. 3. Le bilan
//   de la semaine, le lundi à 7h, sans son (celui du cockpit : ce dépôt n'envoie plus de résumé).
//   Rien d'autre. Un seul message par incident, puis un seul message « résolu » avec la durée et la
//   cause. Jamais de répétition. »
//   - Aucun message quand tout va bien.
//   - Ouverture : UN message (🔴 URGENT avec son, ou 🟠 IMPORTANT sans son), 3 lignes au plus :
//     ce qui se passe, gravité + « Depuis … UTC », action exacte.
//     Exception unique : un risque IMPORTANT qui devient une vraie panne donne UN message URGENT.
//   - Fin : UN message 🟢 RÉSOLU sans son (titre, durée, début → fin, cause = dernier symptôme mesuré),
//     après un retour à la normale continu d'1 h (anti yo-yo).
//   - Un problème qui revient APRÈS son « résolu » est un nouvel incident : ouverture normale.
//   - Exception du 29.11.2026 : une panne URGENT encore ouverte est rappelée AVEC son 6 h après son message
//     d'ouverture, puis toutes les 24 h (« TOUJOURS EN COURS depuis … »). Aucun rappel IMPORTANT.
//   - Interdits : autre rappel, aggravation, amélioration, « REGROUPÉ », plafond de
//     sons, résumé, digest, message de test.
//   - Regroupement : les symptômes d'une même cause donnent UN message (base injoignable + page vide).
//   - Son : seulement une panne en cours (page, API, base). Tout le reste est un risque : sans son.
//   - Preuve de vie sans message : un arrêt du watchdog de plus de 2 h est signalé à la reprise (IMPORTANT,
//     hors mode secours) ; un contrôleur de vie externe facultatif (secret HEARTBEAT_URL) reçoit un
//     signal à chaque passage ; le watchdog signale (IMPORTANT) si ce contrôleur ne répond plus.
//
// État (anti-spam, incidents) : relu depuis WATCHDOG_STATE_FILE (cache Actions). Un message
// non parti n'avance pas l'état : il repartira au passage suivant, et le job échoue.
//
// Aucune dépendance : Node ≥ 20 (fetch global). Le module exporte sa logique pour les tests
// (watchdog.test.mjs), qui simulent toutes les réponses réseau — aucun vrai message n'y part.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import https from 'node:https';
import http from 'node:http';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const CONFIG = {
  siteBase: 'https://www.mulklick.ch',
  healthPath: '/api/health',
  // 17.12.2026 : mulklick.ch est un site 100 % statique (le Worker n'a plus de base : /api/health
  // répond 503 db_ok=false tout de suite, DATABASE_URL absente). Le contrôle A ne lit donc plus
  // /api/health : il vérifie que le site répond (page ci-dessous) ; C (fraîcheur) et D (disque) sont
  // sautés, faute de base à mesurer. Remettre `controleBase: true` si le site retrouve une base.
  controleBase: false,
  siteVivantPath: '/fr',

  // ── MAKLOR (17.12.2026) ──
  // Le cockpit (Railway) surveillait MAKLOR, mais ce planificateur est éteint (SURVEILLANCE_SITE_ACTIVE=false,
  // voulu depuis que mulklick.ch est statique) : plus rien ne surveillait MAKLOR. Ce secours le fait donc
  // lui-même, à chaque passage, avec 3 essais espacés avant d'alerter. Aucun accès à la base, aucune clé.
  controleMaklor: true,
  maklorApiUrl: 'https://api.maklor.ch/api/v1/health', // doit répondre 200 {"status":"ok"} : URGENT sinon
  maklorConnexionUrl: 'https://www.maklor.ch/espace/connexion', // doit répondre 200 : IMPORTANT sinon
  maklorEspaceUrl: 'https://www.maklor.ch/espace', // doit répondre 307 vers /espace/connexion : IMPORTANT sinon
  maklorEspaceRedirection: '/espace/connexion',
  // ── Pages d'accueil (30.12.2026) ──
  // mulklick.ch/ a répondu 404 aux navigateurs du 12 au 30.12 sans aucune alerte : nos contrôles n'envoyaient
  // pas l'en-tête d'un navigateur (Sec-Fetch-Mode: navigate), donc le Worker voyait une requête de robot (307).
  // Chaque racine est lue COMME UN NAVIGATEUR (node:https, car le fetch de Node remplace Sec-Fetch-Mode par
  // « cors »), redirections suivies : 200 final ET texte de la marque dans la page, sinon URGENT avec son.
  controleRacines: true,
  racines: [
    { host: 'mulklick.ch', url: 'https://mulklick.ch/', marque: 'mulklick' },
    { host: 'www.mulklick.ch', url: 'https://www.mulklick.ch/', marque: 'mulklick' },
    { host: 'maklor.ch', url: 'https://maklor.ch/', marque: 'maklor' },
    { host: 'www.maklor.ch', url: 'https://www.maklor.ch/', marque: 'maklor' },
    { host: 'mulklick-renov.ch', url: 'https://mulklick-renov.ch/', marque: 'mulklick' },
  ],
  maxRedirections: 5,
  // Le cockpit peut être joignable avec sa surveillance éteinte VOULUE : ce n'est plus une panne (voir checkPrincipal).
  // 30.12.2026 : FAUX. Le cockpit est rallumé (surveillance « 1 minute », champ /health `surveillance_racines`) : une
  // surveillance désactivée dans le cockpit redevient une panne (IMPORTANT « La surveillance principale ne tourne plus »).
  principalDesactiveVoulu: false,
  pagePath: '/fr/intelligence',
  // Marqueurs relevés dans le code du site (cartes nationales de /fr/intelligence) :
  // - carte SANS donnée : « Aucune valeur actuelle », une fois par carte vide ;
  // - carte AVEC donnée : la courbe <polyline data-spark="">, rendue seulement quand la carte a un
  //   score. La page en porte 8 quand tout va bien (environ 130 Ko de HTML).
  // Format ANCIEN ci-dessus, utilisé seulement si la page ne porte aucun « data-card-state= ».
  // Format NOUVEAU (données réservées aux visiteurs connectés) : chaque carte porte
  // data-card-state="value" (en clair), "reserved" (donnée présente mais masquée) ou "empty" (aucune
  // donnée). Présent = value + reserved ; absent = empty. Les deux formats marchent, avant et après
  // le déploiement du site.
  markerAbsent: 'Aucune valeur actuelle',
  markerPresent: 'data-spark=""',
  markerCardState: 'data-card-state=',
  markerCardValue: 'data-card-state="value"',
  markerCardReserved: 'data-card-state="reserved"',
  markerCardEmpty: 'data-card-state="empty"',
  expectedCards: 8,
  minPageBytes: 20_000, // sans aucun marqueur et plus courte que ça : page vide ou page d'erreur
  healthAttempts: 3,
  retryDelayMs: 20_000,
  requestTimeoutMs: 15_000,
  // Le scraper tourne lun, mar, jeu, ven à 03:00 Europe/Zurich. Le plus long écart normal entre deux
  // captures est ven → lun = 3 jours. Seuil = cadence + 2 jours = 5 jours.
  freshnessMaxHours: 120,

  // ── Communication ──
  confirmRuns: 2, // anomalie « confirmée » : vue 2 passages de suite avant un message IMPORTANT
  resolveAfterOkMs: HOUR, // ancien réglage (clôture après 1 h) : gardé pour mémoire, remplacé par resolveAfterOkRuns
  // 30.12.2026 : « RÉSOLU » après 2 passages réussis de suite (au lieu d'1 h). Le message ne dit « résolu »
  // qu'après deux contrôles complets réussis (3 essais chacun), donc pas sur un seul bon passage.
  resolveAfterOkRuns: 2,
  // Alertes déjà données par le cockpit (30.12.2026) : le relais lit la référence « réf. <clé> » dans les messages qu'il
  // livre pour la boîte ; il ne double pas un message de même clé reçu depuis moins de ce délai.
  cockpitCleValideMs: 24 * HOUR,
  // Anti yo-yo : un incident qui REVIENT moins de 6 h après son « RÉSOLU » se résout, lui, seulement après 1 h de retour à la normale.
  yoyoFenetreMs: 6 * HOUR,
  runEveryMs: 10 * MIN,
  gapImportantMs: 2 * HOUR, // watchdog arrêté plus de 2 h : message IMPORTANT à la reprise

  // ── Rappel d'une panne URGENTE en cours (29.11.2026, après la panne de 35 h sans rappel) ──
  // 1er rappel (avec son) 6 h après le message d'ouverture, puis un toutes les 24 h tant que
  // l'incident reste ouvert. Jamais pour un incident IMPORTANT. Seule clôture : le « RÉSOLU » unique.
  renotifyFirstMs: 6 * HOUR,
  renotifyEveryMs: 24 * HOUR,

  // ── Disque ──
  diskWarnPct: 65, // seuil « avertissement » calculé côté site (/api/health)
  diskReadOnlyPct: 95, // à 95 %, Supabase passe la base en lecture seule : seule vraie panne (URGENT)
  diskUrgentDays: 2, // « risque sous 48 h » : IMPORTANT tant que la base n'est pas en lecture seule
  diskImportantDays: 30, // « risque prévu sous 30 jours »
  diskMinStepMs: 12 * HOUR, // pas de projection sur un palier franchi en moins de 12 h (à-coups du scraper)
  diskHysteresisPct: 5, // un incident disque ne se clôt que 5 points sous 65 % (pas de yo-yo)

  // ── Contrôleur de vie externe (facultatif) ──
  heartbeatFailRuns: 3,

  // ── Mode secours (21.11.2026) ──
  // La surveillance principale tourne dans le cockpit (Railway), toutes les 5 min, et publie son
  // signe de vie sur sa route publique /health. Ce workflow GitHub n'est plus que le SECOURS : quand
  // il passe, il lit ce signe de vie ; plus vieux que ce délai (ou absent) → alerte + contrôles.
  principalStaleMs: 15 * MIN,

  // ── Boîte d'alertes du cockpit (22.11.2026) ──
  // Le propriétaire reçoit ce bot (« Mulklick Alertes »), pas celui du cockpit. Le cockpit dépose donc
  // ses messages dans une boîte que ce relais relève (jeton OIDC de GitHub Actions, aucun secret
  // partagé), livre par ce bot, puis acquitte. Si la boîte n'est pas relevable, le relais fait lui-même
  // les contrôles du site (comme si le cockpit était mort).
  boiteAudience: 'mulklick-cockpit-boite',
  boitePath: '/health/boite',
  boiteAcquitterPath: '/health/boite/acquitter',
  boiteMaxParPassage: 5, // un afflux ne sonne pas en rafale : le reste attend le passage suivant
  boiteAncienneteMs: 30 * MIN, // message plus ancien que ça dans la boîte du cockpit : elle n'est pas relevée
};

const TITLES = {
  base: 'Base de données / API santé',
  site: 'Page publique /fr/intelligence',
  fraicheur: 'Fraîcheur des données de marché',
  disque: 'Disque de la base',
  disque_lecture: 'Lecture du niveau du disque',
  relais: 'Contrôleur de vie du watchdog',
  principal: 'Surveillance principale (cockpit)',
  maklor_api: 'Maklor : API',
  maklor_connexion: 'Maklor : page de connexion des clients',
  boite: 'Boîte d’alertes du cockpit',
};

const ACTIONS = {
  base: 'tableau de bord Supabase (projet restreint ? en pause ?), puis logs Vercel de /api/health.',
  site: 'ouvrir mulklick.ch/fr/intelligence ; relancer le cron snapshot-cards ou redéployer.',
  fraicheur: 'vérifier que le scraper (lun/mar/jeu/ven 03:00) a tourné : logs du backend et crédit du fournisseur de scraping.',
  disque: 'libérer de la place dans la base (rétention des archives de scraping) ou agrandir le disque avant la restriction.',
  disque_lecture: 'vérifier /api/health (champs disk_level, disk_pct) et le dernier déploiement du site.',
  relais: 'vérifier le compte du contrôleur de vie ; le watchdog, lui, continue de surveiller.',
  maklor_api: 'Railway → service maklor-backend : journaux et dernier déploiement ; ouvrir api.maklor.ch/api/v1/health. Si un déploiement vient de partir, retour arrière.',
  maklor_connexion: 'ouvrir www.maklor.ch/espace/connexion ; tableau de bord Vercel du site Maklor (dernier déploiement, domaine) ; si un déploiement vient de partir, retour arrière.',
  principal: 'Railway → service admin-backend : vérifier le dernier déploiement et ses journaux ; en attendant, ce secours fait les contrôles quand il passe.',
  boite: 'onglet Actions de mulklick-watchdog (étape « Secours ») et déploiement du cockpit sur Railway.',
};

const RACINE = 'racine:';
const titleOf = (key) => (key.startsWith(RACINE) ? `Page d'accueil ${key.slice(RACINE.length)}` : TITLES[key]);
const actionOf = (key) =>
  key.startsWith(RACINE)
    ? `ouvrir https://${key.slice(RACINE.length)}/ dans Chrome ; si 404 : Cloudflare → Workers → mulklick-site (ou maklor-site) → Deployments, dernière version ; si un déploiement vient de partir, retour arrière.`
    : ACTIONS[key];
const isKnownKey = (key) => key.startsWith(RACINE) || Boolean(TITLES[key]);

const ICON = { urgent: '🔴', important: '🟠' };
const LEVEL = { urgent: 'URGENT', important: 'IMPORTANT' };

// ───────────────────────────── utilitaires ─────────────────────────────

export const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = CONFIG.requestTimeoutMs) {
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** « JJ.MM HH:MM UTC ». */
function fmtUtc(nowMs) {
  const d = new Date(nowMs).toISOString();
  return `${d.slice(8, 10)}.${d.slice(5, 7)} ${d.slice(11, 16)} UTC`;
}

function fmtDuration(ms) {
  const min = Math.max(0, Math.round(ms / MIN));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${String(min % 60).padStart(2, '0')}` : `${h} h`;
  return `${Math.round(h / 24)} j`;
}

function errText(e) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return 'délai dépassé';
  return 'erreur réseau';
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n += 1;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

// ───────────────────────────── contrôles ─────────────────────────────

/** A (site statique) — la page d'accueil répond 200, 3 essais espacés. Ne rend pas de JSON : C et D sont sautés. */
export async function checkSiteVivant({ fetchImpl, sleep, cfg = CONFIG }) {
  const url = `${cfg.siteBase}${cfg.siteVivantPath}?wd=${Date.now()}`;
  let last = '';
  for (let attempt = 1; attempt <= cfg.healthAttempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(fetchImpl, url, { headers: { 'cache-control': 'no-cache' } });
      if (res.status === 200) {
        return { id: 'A', status: 'ok', value: `site statique : ${cfg.siteVivantPath} répond HTTP 200` };
      }
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = errText(e);
    }
    if (attempt < cfg.healthAttempts) await sleep(cfg.retryDelayMs);
  }
  return { id: 'A', status: 'crit', value: `site injoignable : ${last} (${cfg.healthAttempts} essais à ${cfg.retryDelayMs / 1000} s)` };
}

/** A — /api/health, 3 essais espacés de 20 s. Rend aussi le JSON pour les contrôles C et D. */
export async function checkHealth({ fetchImpl, sleep, cfg = CONFIG }) {
  if (!cfg.controleBase) return checkSiteVivant({ fetchImpl, sleep, cfg });
  const url = `${cfg.siteBase}${cfg.healthPath}?wd=${Date.now()}`;
  let last = '';
  for (let attempt = 1; attempt <= cfg.healthAttempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(fetchImpl, url, { headers: { 'cache-control': 'no-cache' } });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.status === 200 && body && body.db_ok === true) {
        return {
          id: 'A',
          status: 'ok',
          value: `HTTP 200, db_ok=true, ${body.response_ms ?? '?'} ms`,
          health: body,
        };
      }
      last = `HTTP ${res.status}, db_ok=${body && 'db_ok' in body ? String(body.db_ok) : 'absent'}`;
    } catch (e) {
      last = errText(e);
    }
    if (attempt < cfg.healthAttempts) await sleep(cfg.retryDelayMs);
  }
  return { id: 'A', status: 'crit', value: `${last} (${cfg.healthAttempts} essais à ${cfg.retryDelayMs / 1000} s)` };
}

/** B — la page publique affiche-t-elle les données ? Paramètre anti-cache à chaque appel. */
export async function checkPage({ fetchImpl, sleep, cfg = CONFIG }) {
  let last = '';
  for (let attempt = 1; attempt <= cfg.healthAttempts; attempt += 1) {
    const url = `${cfg.siteBase}${cfg.pagePath}?wd=${Date.now()}`;
    try {
      const res = await fetchWithTimeout(fetchImpl, url, { headers: { 'cache-control': 'no-cache' } });
      if (res.status !== 200) {
        last = `HTTP ${res.status}`;
      } else {
        const html = await res.text();
        let absent;
        let present;
        let counts;
        if (countOccurrences(html, cfg.markerCardState) > 0) {
          // Nouveau format : un seul marqueur par carte, pas de double comptage avec data-spark.
          const clear = countOccurrences(html, cfg.markerCardValue);
          const hidden = countOccurrences(html, cfg.markerCardReserved);
          absent = countOccurrences(html, cfg.markerCardEmpty);
          present = clear + hidden;
          counts = `${present}/${cfg.expectedCards} cartes avec donnée (${clear} en clair, ${hidden} masquées), ${absent} vides`;
        } else {
          absent = countOccurrences(html, cfg.markerAbsent);
          present = countOccurrences(html, cfg.markerPresent);
          counts = `${present}/${cfg.expectedCards} cartes chiffrées, ${absent} « ${cfg.markerAbsent} »`;
        }
        // Les marqueurs dépendent du contenu, pas du réseau : inutile de réessayer.
        if (present === 0 && absent > 0) return { id: 'B', status: 'crit', value: `données absentes : ${counts}` };
        if (present === 0 && html.length < cfg.minPageBytes) {
          return { id: 'B', status: 'crit', value: `page vide ou page d'erreur (${html.length} octets, aucun marqueur)` };
        }
        if (present === 0) return { id: 'B', status: 'warn', value: `marqueurs introuvables (page modifiée ?) : ${counts}` };
        if (absent > 0) return { id: 'B', status: 'warn', value: `données partielles : ${counts}` };
        return { id: 'B', status: 'ok', value: counts };
      }
    } catch (e) {
      last = errText(e);
    }
    if (attempt < cfg.healthAttempts) await sleep(cfg.retryDelayMs);
  }
  return { id: 'B', status: 'crit', value: `page injoignable : ${last} (${cfg.healthAttempts} essais)` };
}

/** C — fraîcheur, à partir du JSON du contrôle A. Sauté si A n'a rien rendu. */
export function checkFreshness(healthResult, cfg = CONFIG) {
  const h = healthResult?.health;
  if (!h && !cfg.controleBase) return { id: 'C', status: 'skip', value: 'sans objet : site statique, plus de base à mesurer' };
  if (!h) return { id: 'C', status: 'skip', value: 'non mesurable (contrôle A en échec)' };
  if (!h.latest_capture || typeof h.age_hours !== 'number') {
    return { id: 'C', status: 'warn', value: 'aucune date de capture rendue par /api/health' };
  }
  const value = `dernière capture ${h.latest_capture}, âge ${Math.round(h.age_hours)} h (seuil ${cfg.freshnessMaxHours} h)`;
  return { id: 'C', status: h.age_hours > cfg.freshnessMaxHours ? 'warn' : 'ok', value, capture: h.latest_capture };
}

/** D — niveau du disque, à partir du JSON du contrôle A (calculé côté site). Aucun appel réseau, aucune clé. */
export function checkDisk(healthResult, cfg = CONFIG) {
  const h = healthResult?.health;
  if (!h && !cfg.controleBase) return { id: 'D', status: 'skip', value: 'sans objet : site statique, plus de base à mesurer' };
  if (!h) return { id: 'D', status: 'skip', value: 'non mesurable (contrôle A en échec)' };
  const level = h.disk_level;
  if (level === undefined || level === null) {
    return { id: 'D', status: 'warn', value: 'niveau disque absent de /api/health' };
  }
  const value = `≈ ${h.disk_pct} % de 18 GB (taille de la base, hors journaux Postgres ; seuils 65 / 80 %)`;
  const pct = h.disk_pct;
  if (level === 'ok') return { id: 'D', status: 'ok', value, level, pct };
  if (level === 'avertissement') return { id: 'D', status: 'warn', value, level, pct };
  if (level === 'critique') return { id: 'D', status: 'crit', value, level, pct };
  return { id: 'D', status: 'warn', value: `niveau disque inconnu : ${level}` };
}

// ───────────────────────────── pages d'accueil, vues comme un navigateur ─────────────────────────────

/** En-têtes d'un vrai navigateur qui ouvre une page (le Worker de mulklick.ch les traite autrement qu'un robot). */
export const NAV_HEADERS = {
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'fr-CH,fr;q=0.9',
  'Cache-Control': 'no-cache',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 MulklickWatchdog/1',
};

/**
 * GET « navigateur » avec node:https (ou node:http pour les essais locaux), redirections suivies.
 * Rend { status, url (adresse finale), body, redirections }. Lève une erreur nommée TimeoutError au délai.
 */
export function navigateGet(url, { timeoutMs = CONFIG.requestTimeoutMs, maxRedirections = CONFIG.maxRedirections, headers = NAV_HEADERS } = {}) {
  const deadline = Date.now() + timeoutMs;
  const step = (current, left) =>
    new Promise((resolve, reject) => {
      const u = new URL(current);
      const lib = u.protocol === 'http:' ? http : https;
      const remaining = Math.max(1, deadline - Date.now());
      const req = lib.request(u, { method: 'GET', headers }, (res) => {
        const code = res.statusCode ?? 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          if (left <= 0) return reject(Object.assign(new Error('trop de redirections'), { name: 'RedirectError' }));
          let next;
          try {
            next = new URL(res.headers.location, current).toString();
          } catch {
            return reject(Object.assign(new Error('redirection illisible'), { name: 'RedirectError' }));
          }
          return step(next, left - 1).then(
            (r) => resolve({ ...r, redirections: r.redirections + 1 }),
            reject,
          );
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= 1_000_000) chunks.push(c);
        });
        res.on('end', () => resolve({ status: code, url: current, body: Buffer.concat(chunks).toString('utf8'), redirections: 0 }));
        res.on('error', reject);
      });
      req.setTimeout(remaining, () => req.destroy(Object.assign(new Error('délai dépassé'), { name: 'TimeoutError' })));
      req.on('error', reject);
      req.end();
    });
  return step(url, maxRedirections);
}

/** R — la racine d'un site vue comme un navigateur : 200 final + texte de la marque, 3 essais espacés. */
export async function checkRacine({ navImpl = navigateGet, sleep, cfg = CONFIG, racine }) {
  const id = `R_${racine.host}`;
  let last = '';
  for (let attempt = 1; attempt <= cfg.healthAttempts; attempt += 1) {
    try {
      const sep = racine.url.includes('?') ? '&' : '?';
      const res = await navImpl(`${racine.url}${sep}wd=${Date.now()}`, { timeoutMs: cfg.requestTimeoutMs, maxRedirections: cfg.maxRedirections });
      if (res.status !== 200) {
        last = `HTTP ${res.status} (200 attendu en navigateur)`;
      } else if (!new RegExp(racine.marque, 'i').test(res.body || '')) {
        last = `HTTP 200 mais le texte « ${racine.marque} » est absent de la page`;
      } else {
        return { id, host: racine.host, status: 'ok', value: `${racine.host}/ : HTTP 200 en navigateur${res.redirections ? ` après ${res.redirections} redirection(s)` : ''}, texte « ${racine.marque} » présent` };
      }
    } catch (e) {
      last = errText(e);
    }
    if (attempt < cfg.healthAttempts) await sleep(cfg.retryDelayMs);
  }
  return { id, host: racine.host, status: 'crit', value: `${last} (${cfg.healthAttempts} essais à ${cfg.retryDelayMs / 1000} s)` };
}

export async function checkRacines({ navImpl = navigateGet, sleep, cfg = CONFIG }) {
  return Promise.all(cfg.racines.map((racine) => checkRacine({ navImpl, sleep, cfg, racine })));
}

// ───────────────────────────── MAKLOR ─────────────────────────────

/** M1 — l'API de MAKLOR : HTTP 200 ET corps {"status":"ok"}, 3 essais espacés. */
export async function checkMaklorApi({ fetchImpl, sleep, cfg = CONFIG }) {
  let last = '';
  for (let attempt = 1; attempt <= cfg.healthAttempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(fetchImpl, cfg.maklorApiUrl, { headers: { 'cache-control': 'no-cache' } });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.status === 200 && body && body.status === 'ok') {
        return { id: 'M1', status: 'ok', value: 'API MAKLOR : HTTP 200, status ok' };
      }
      last = res.status === 200 ? 'HTTP 200 mais réponse inattendue (status différent de ok)' : `HTTP ${res.status}`;
    } catch (e) {
      last = errText(e);
    }
    if (attempt < cfg.healthAttempts) await sleep(cfg.retryDelayMs);
  }
  return { id: 'M1', status: 'crit', value: `${last} (${cfg.healthAttempts} essais à ${cfg.retryDelayMs / 1000} s)` };
}

/** M2 — la page de connexion répond 200 ET /espace renvoie 307 vers elle, 3 essais espacés. */
export async function checkMaklorConnexion({ fetchImpl, sleep, cfg = CONFIG }) {
  let last = '';
  for (let attempt = 1; attempt <= cfg.healthAttempts; attempt += 1) {
    const problemes = [];
    try {
      const res = await fetchWithTimeout(fetchImpl, cfg.maklorConnexionUrl, { headers: { 'cache-control': 'no-cache' } });
      if (res.status !== 200) problemes.push(`page de connexion : HTTP ${res.status} (200 attendu)`);
    } catch (e) {
      problemes.push(`page de connexion : ${errText(e)}`);
    }
    try {
      const res = await fetchWithTimeout(fetchImpl, cfg.maklorEspaceUrl, { redirect: 'manual', headers: { 'cache-control': 'no-cache' } });
      const loc = (res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null) || '';
      if (res.status !== 307) problemes.push(`/espace : HTTP ${res.status} (307 attendu)`);
      else if (!loc.includes(cfg.maklorEspaceRedirection)) problemes.push('/espace : 307 mais pas vers la connexion');
    } catch (e) {
      problemes.push(`/espace : ${errText(e)}`);
    }
    if (problemes.length === 0) {
      return { id: 'M2', status: 'ok', value: 'connexion MAKLOR : page 200, /espace → 307 vers la connexion' };
    }
    last = problemes.join(' ; ');
    if (attempt < cfg.healthAttempts) await sleep(cfg.retryDelayMs);
  }
  return { id: 'M2', status: 'crit', value: `${last} (${cfg.healthAttempts} essais à ${cfg.retryDelayMs / 1000} s)` };
}

export async function checkMaklor({ fetchImpl, sleep, cfg = CONFIG }) {
  return Promise.all([checkMaklorApi({ fetchImpl, sleep, cfg }), checkMaklorConnexion({ fetchImpl, sleep, cfg })]);
}

// ───────────────────────────── état ─────────────────────────────

function freshState() {
  return {
    version: 2,
    incidents: {},
    pending: {},
    pendingGap: null,
    lastRunAt: null,
    diskSteps: {},
    heartbeatFails: 0,
    cockpitCle: {},
    resoluLe: {},
  };
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * Normalise l'état relu. Un état valide est complété champ par champ ; un état illisible (ancienne
 * version, fichier tronqué) repart de zéro sans rien envoyer. Les anciens champs (résumé, plafond de
 * sons, clôtures récentes) et les incidents de causes supprimées sont écartés sans message.
 */
export function normalizeState(prev) {
  if (prev === null || prev === undefined) return freshState();
  if (!isObj(prev) || prev.version !== 2) return freshState();
  const s = structuredClone(prev);
  for (const k of ['incidents', 'pending', 'diskSteps', 'cockpitCle', 'resoluLe']) if (!isObj(s[k])) s[k] = {};
  for (const k of ['period', 'sound', 'closed', 'lastWeeklyKey']) delete s[k];
  for (const k of ['incidents', 'pending']) for (const key of Object.keys(s[k])) if (!isKnownKey(key)) delete s[k][key];
  if (typeof s.lastRunAt !== 'number') s.lastRunAt = null;
  if (typeof s.heartbeatFails !== 'number') s.heartbeatFails = 0;
  if (!isObj(s.pendingGap)) s.pendingGap = null;
  return s;
}

/** Paliers de disque : instant où chaque palier de 5 % a été franchi EN OBSERVATION (entered=true). */
export function updateDiskSteps(steps, pct, nowMs) {
  if (typeof pct !== 'number') return steps;
  const keys = Object.keys(steps).map(Number);
  const max = keys.length ? Math.max(...keys) : null;
  if (max !== null && pct <= max - 10) steps = {}; // vrai nettoyage : on repart de zéro
  const keys2 = Object.keys(steps).map(Number);
  const max2 = keys2.length ? Math.max(...keys2) : null;
  if (max2 === null) return { [pct]: { t: nowMs, entered: false } }; // palier de départ : date d'entrée inconnue
  if (pct > max2) return { ...steps, [pct]: { t: nowMs, entered: true } };
  return steps;
}

/**
 * Jours avant 95 % au rythme des deux derniers paliers franchis en observation, ou null. Prudent :
 * on suppose la valeur réelle en haut de son palier (arrondi à 5 % inférieur côté site). Un palier
 * franchi en moins de 12 h (à-coup d'une nuit de scraping) ne sert pas de rythme.
 */
export function projectDiskDays(steps, pct, cfg = CONFIG) {
  const b2 = steps[pct];
  const b1 = steps[pct - 5];
  if (!b1 || !b2 || !b1.entered || !b2.entered) return null;
  const dt = b2.t - b1.t;
  if (dt < cfg.diskMinStepMs) return null;
  const remaining = cfg.diskReadOnlyPct - (pct + 5);
  return Math.max(0, (remaining / 5) * dt) / DAY;
}

// ───────────────────────────── incidents (regroupés par cause) ─────────────────────────────

/**
 * Traduit les résultats des contrôles en incidents, UN par cause. Rend aussi les causes non
 * mesurables à ce passage (leur incident éventuel reste tel quel : ni aggravé, ni clos).
 */
export function deriveIncidents(results, state, nowMs, cfg = CONFIG) {
  const by = Object.fromEntries(results.map((r) => [r.id, r]));
  const a = by.A;
  const b = by.B;
  const c = by.C;
  const d = by.D;
  const out = [];
  const unmeasured = new Set();
  const baseOpen = Boolean(state.incidents.base);

  // Mode secours : la surveillance principale (cockpit) ne donne plus signe de vie.
  const p = by.P;
  if (p && p.status !== 'ok' && p.status !== 'off') {
    out.push({
      // La surveillance est en panne, pas le site : IMPORTANT sans son. Si mulklick.ch est réellement
      // en panne, les contrôles A/B de ce secours donnent eux-mêmes l'URGENT.
      key: 'principal', level: 'important', panne: false, symptom: p.value,
      what: `La surveillance principale (cockpit) ne tourne plus : ${p.value}.`,
      gravity: 'plus aucun contrôle toutes les 5 min ; ce secours GitHub ne passe que de temps en temps.',
    });
  }
  // Cockpit vivant seulement : sa boîte d'alertes. Cockpit mort : on ne sait rien d'elle, son incident
  // reste tel quel (le message « cockpit arrêté » suffit, pas de doublon). L'échec du bot direct du
  // cockpit (T) n'est plus un message : seulement une ligne de journal sans texte sensible.
  const k = by.K;
  if (!p || (p.status !== 'ok' && p.status !== 'off') || !k || k.status === 'skip') unmeasured.add('boite');
  else if (k.status === 'crit') {
    out.push({
      key: 'boite', level: 'important', panne: false, confirm: true, symptom: k.value,
      what: `Les alertes du cockpit ne te parviennent plus (${k.value}).`,
      gravity: k.fallback
        ? 'en attendant, le relais refait lui-même les contrôles du site.'
        : 'le relais ne les relève pas ; les contrôles du site restent faits par le cockpit.',
    });
  }
  // MAKLOR (contrôles du secours). Pas mesuré à ce passage (le cockpit s'en charge) : incident laissé tel quel.
  const m1 = by.M1;
  const m2 = by.M2;
  if (!m1) unmeasured.add('maklor_api');
  else if (m1.status === 'crit') {
    out.push({
      key: 'maklor_api', level: 'urgent', panne: true, confirm: Boolean(p && p.status === 'ok'), symptom: m1.value,
      what: `L'API de MAKLOR ne répond plus correctement (${m1.value}).`,
      gravity: 'les clients ne peuvent plus utiliser MAKLOR : connexion et cockpit en panne.',
    });
  }
  if (!m2) unmeasured.add('maklor_connexion');
  else if (m2.status === 'crit') {
    out.push({
      // 30.12.2026 : la connexion des clients en panne est URGENT, avec son, comme l'API.
      key: 'maklor_connexion', level: 'urgent', panne: true, confirm: Boolean(p && p.status === 'ok'), symptom: m2.value,
      what: `La page de connexion de MAKLOR ne répond plus correctement (${m2.value}).`,
      gravity: 'les clients risquent de ne plus pouvoir ouvrir leur espace.',
    });
  }
  // Cockpit vivant ET actif : il surveille aussi les accueils et MAKLOR, et ses messages arrivent par la boîte. Le relais
  // contrôle quand même (contre-épreuve), mais attend un 2e passage raté avant d'ouvrir, pour laisser au cockpit le temps
  // de parler ; et il ne double jamais un message dont la boîte lui a livré la référence (voir planRun).
  const partage = Boolean(p && p.status === 'ok');
  // Pages d'accueil (vues comme un navigateur) : URGENT dès le premier passage (les 3 essais ont déjà eu lieu).
  const racinesMesurees = new Set();
  for (const r of results) {
    if (!r.id.startsWith('R_')) continue;
    const key = `${RACINE}${r.host}`;
    racinesMesurees.add(key);
    if (r.status === 'crit') {
      out.push({
        key, level: 'urgent', panne: true, confirm: partage, symptom: r.value,
        what: `La page d'accueil ${r.host} ne s'ouvre plus correctement dans un navigateur (${r.value}).`,
        gravity: 'les visiteurs voient une erreur en arrivant sur le site.',
      });
    }
  }
  for (const key of [...Object.keys(state.incidents), ...Object.keys(state.pending)]) {
    if (key.startsWith(RACINE) && !racinesMesurees.has(key)) unmeasured.add(key);
  }
  if (!a) {
    // Mode secours, cockpit vivant : les contrôles du site sont faits par le cockpit, pas ici.
    for (const k of ['base', 'site', 'fraicheur', 'disque', 'disque_lecture']) unmeasured.add(k);
    return { incidents: out, unmeasured };
  }

  if (a.status === 'crit') {
    // Une seule cause : la page vide est un symptôme de la base injoignable.
    const page = b.status !== 'ok' ? ` ; page publique : ${b.value}` : '';
    out.push({
      key: 'base', level: 'urgent', panne: true, symptom: a.value,
      what: `Base de données ou /api/health injoignable (${a.value})${page}.`,
      gravity: 'panne en cours, les visiteurs peuvent voir des pages sans données.',
    });
    unmeasured.add('site');
  } else if (b.status !== 'ok' && baseOpen) {
    // Même incident : la base répond de nouveau, la page n'est pas encore rafraîchie (cache ≤ 1 h).
    out.push({
      key: 'base', level: 'urgent', panne: true, symptom: b.value,
      what: `La base répond de nouveau, mais la page publique reste sans données (${b.value}).`,
      gravity: 'même incident, cache du site pas encore rafraîchi (jusqu’à 1 h).',
    });
    unmeasured.add('site');
  } else if (b.status === 'crit') {
    out.push({
      key: 'site', level: 'urgent', panne: true, symptom: b.value,
      what: `Page publique sans données alors que la base répond (${b.value}).`,
      gravity: 'données absentes de mulklick.ch.',
    });
  } else if (b.status === 'warn') {
    out.push({
      key: 'site', level: 'important', panne: false, confirm: true, symptom: b.value,
      what: `Page publique incomplète (${b.value}).`,
      gravity: 'anomalie confirmée, une partie des chiffres manque.',
    });
  }

  if (c.status === 'skip') unmeasured.add('fraicheur');
  else if (c.status === 'warn') {
    out.push({
      key: 'fraicheur', level: 'important', panne: false, confirm: true, symptom: c.value,
      what: `Données de marché trop anciennes (${c.value}).`,
      gravity: 'anomalie confirmée, le site affiche des chiffres datés.',
    });
  }

  if (d.status === 'skip') {
    unmeasured.add('disque');
    unmeasured.add('disque_lecture');
  } else if (!d.level) {
    // Lecture impossible : cause distincte ; l'incident « disque » éventuel reste tel quel.
    unmeasured.add('disque');
    out.push({
      key: 'disque_lecture', level: 'important', panne: false, confirm: true, symptom: d.value,
      what: `Niveau du disque illisible (${d.value}).`,
      gravity: 'anomalie confirmée, le disque n’est plus surveillé.',
    });
  } else {
    const pct = d.pct;
    const days = projectDiskDays(state.diskSteps, pct, cfg);
    let level = null;
    // URGENT seulement quand la base est réellement en lecture seule (95 %). Avant : un risque, même
    // « sous 48 h » → IMPORTANT sans son.
    if (pct >= cfg.diskReadOnlyPct) level = 'urgent';
    else if (d.level === 'critique' || d.level === 'avertissement' || (days !== null && days < cfg.diskImportantDays)) level = 'important';
    const open = state.incidents.disque;
    // Hystérésis : un incident ouvert reste ouvert tant qu'on n'est pas 5 points sous le seuil de 65 %.
    if (!level && open && pct >= cfg.diskWarnPct - cfg.diskHysteresisPct) level = 'important';
    if (level) {
      const proj = days !== null ? `, plein (95 %) dans ≈ ${Math.max(0, Math.round(days))} j au rythme actuel` : '';
      out.push({
        key: 'disque', level, panne: level === 'urgent', pct, symptom: `disque ≈ ${pct} % de 18 GB${proj}`,
        what: `Disque de la base ≈ ${pct} % de 18 GB${proj}.`,
        gravity:
          level === 'urgent'
            ? 'la base est en lecture seule (95 %) : le site perd ses données.'
            : days !== null && days < cfg.diskUrgentDays
              ? 'risque sous 48 h : à 95 %, Supabase bloque la base et le site perd ses données.'
              : 'risque à venir : à 95 %, Supabase bloque la base et le site perd ses données.',
      });
    }
  }

  if (state.heartbeatFails >= cfg.heartbeatFailRuns) {
    out.push({
      key: 'relais', level: 'important', panne: false, symptom: `${state.heartbeatFails} signaux de vie refusés`,
      what: `Le contrôleur de vie du watchdog ne répond plus (${state.heartbeatFails} signaux de vie refusés).`,
      gravity: 'si le watchdog s’arrêtait maintenant, personne ne le saurait.',
    });
  }
  return { incidents: out, unmeasured };
}

// ───────────────────────────── messages (3 lignes au plus) ─────────────────────────────

function incidentText(inc, since) {
  const head = `${ICON[inc.level]} ${LEVEL[inc.level]} — ${inc.what}`;
  return [head, `Gravité : ${inc.gravity} Depuis ${fmtUtc(since)}.`, `Action : ${actionOf(inc.key)}`].join('\n');
}

/** Rappel d'une panne URGENT toujours ouverte : même gabarit de 3 lignes que l'ouverture. */
function rappelText(inc, since, nowMs) {
  const head = `${ICON.urgent} ${LEVEL.urgent} — TOUJOURS EN COURS depuis ${fmtDuration(nowMs - since)} : ${inc.what}`;
  return [head, `Gravité : ${inc.gravity} Depuis ${fmtUtc(since)}.`, `Action : ${actionOf(inc.key)}`].join('\n');
}

/** Message de fin : durée, début → fin, cause = dernier symptôme mesuré (jamais une supposition). */
function closeText(key, okSince, openedAt, symptom) {
  const cause = typeof symptom === 'string' && symptom ? symptom.replace(/[.\s]+$/, '') : 'non identifiée par la surveillance';
  return [
    `🟢 RÉSOLU — ${titleOf(key)} : ${fmtDuration(okSince - openedAt)} (${fmtUtc(openedAt).replace(' UTC', '')} → ${fmtUtc(okSince)}).`,
    `Cause : ${cause}.`,
  ].join('\n');
}

function gapText(fromMs, toMs) {
  return [
    `🟠 IMPORTANT — Le watchdog n’a pas tourné pendant ${fmtDuration(toMs - fromMs)} (du ${fmtUtc(fromMs)} au ${fmtUtc(toMs)}).`,
    'Gravité : rien n’a été surveillé pendant ce temps ; il tourne de nouveau.',
    'Action : GitHub → mulklick-watchdog → Actions → « Relais du secours » : lire le passage en échec ; si la chaîne est arrêtée, cliquer « Run workflow ».',
  ].join('\n');
}

// ───────────────────────────── plan d'un passage ─────────────────────────────

/**
 * Décide ce qu'un passage envoie. Rend { state, messages } : `state` contient déjà tout ce qui ne
 * dépend pas d'un envoi (compteurs, paliers, confirmations, retours à la normale) ; chaque message
 * porte un `commit` qui n'est appliqué à l'état que si CE message est bien parti.
 * Message : { text, sound, panne, key, commit(state) }.
 */
export function planRun(prevState, results, nowMs, env = {}, cfg = CONFIG) {
  const s = normalizeState(prevState);
  const msgs = [];
  const by = Object.fromEntries(results.map((r) => [r.id, r]));

  // En mode secours, pas de message « n'a pas tourné » (ce workflow passe rarement, c'est attendu).
  const secours = Boolean(env.PRINCIPAL_HEALTH_URL);

  // 1) Preuve de vie : le watchdog s'est-il arrêté ? (une alerte non partie est gardée et renvoyée)
  if (!secours && s.lastRunAt !== null) {
    const gap = nowMs - s.lastRunAt;
    if (gap > cfg.gapImportantMs && !s.pendingGap) s.pendingGap = { from: s.lastRunAt, to: nowMs };
  }
  if (s.pendingGap) {
    const g = s.pendingGap;
    msgs.push({
      text: gapText(g.from, g.to), sound: false, panne: false, key: 'gap',
      commit: (st) => { st.pendingGap = null; },
    });
  }
  s.lastRunAt = nowMs;

  // 2) Projection du disque.
  if (by.D && typeof by.D.pct === 'number') s.diskSteps = updateDiskSteps(s.diskSteps, by.D.pct, nowMs);

  // 2 bis) Références d'incidents que le cockpit vient de livrer par la boîte : le relais ne les double pas.
  s.cockpitCle = s.cockpitCle ?? {};
  const kRes = by.K;
  if (kRes && Array.isArray(kRes.refs)) {
    for (const r of kRes.refs) {
      if (r.resolu) delete s.cockpitCle[r.key];
      else s.cockpitCle[r.key] = nowMs;
    }
  }
  for (const [k, t] of Object.entries(s.cockpitCle)) if (nowMs - t > cfg.cockpitCleValideMs) delete s.cockpitCle[k];
  s.resoluLe = s.resoluLe ?? {};
  for (const [k, t] of Object.entries(s.resoluLe)) if (nowMs - t > cfg.yoyoFenetreMs) delete s.resoluLe[k];

  // 3) Incidents : UN message d'ouverture, jamais de rappel. Seule exception : un risque IMPORTANT
  // devenu une vraie panne donne UN message URGENT. Une baisse de niveau ne dit rien.
  const { incidents, unmeasured } = deriveIncidents(results, s, nowMs, cfg);
  const current = new Set(incidents.map((i) => i.key));

  for (const inc of incidents) {
    const prev = s.incidents[inc.key];
    if (!prev) {
      // Nouveau constat : compté dans l'état de base, pour qu'un envoi raté ne remette pas la
      // confirmation à zéro ; le message part dès que le seuil de confirmation est atteint.
      const pend = s.pending[inc.key] ?? { seen: 0, first: nowMs };
      pend.seen += 1;
      s.pending[inc.key] = pend;
      if (pend.seen < (inc.confirm ? cfg.confirmRuns : 1)) continue;
      if (s.cockpitCle[inc.key] !== undefined) {
        // Le cockpit a déjà donné cette alerte : le relais la suit sans message (et sans « résolu » : c'est le cockpit qui le dit).
        s.incidents[inc.key] = {
          level: inc.level, panne: inc.panne, openedAt: pend.first, notifiedAt: nowMs, okSince: null,
          symptom: inc.symptom ?? null, pct: inc.pct, reminders: 0, muet: true, okRuns: 0,
        };
        delete s.pending[inc.key];
        continue;
      }
      const record = {
        level: inc.level, panne: inc.panne, openedAt: pend.first, notifiedAt: nowMs, okSince: null,
        symptom: inc.symptom ?? null, pct: inc.pct, reminders: 0,
        ...(s.resoluLe[inc.key] !== undefined ? { yoyo: true } : {}),
      };
      msgs.push({
        text: incidentText(inc, pend.first), sound: inc.level === 'urgent', panne: inc.panne, key: inc.key,
        commit: (st) => {
          st.incidents[inc.key] = { ...record };
          delete st.pending[inc.key];
        },
      });
      continue;
    }
    prev.okSince = null;
    prev.okRuns = 0;
    prev.panne = inc.panne;
    if (inc.pct !== undefined) prev.pct = inc.pct;
    if (inc.symptom) prev.symptom = inc.symptom; // dernier symptôme mesuré : la cause du message « résolu »
    if (prev.muet) continue; // suivi sans message : le cockpit parle
    if (inc.level === 'urgent' && prev.level !== 'urgent') {
      msgs.push({
        text: incidentText(inc, prev.openedAt), sound: true, panne: inc.panne, key: inc.key,
        commit: (st) => Object.assign(st.incidents[inc.key], { level: 'urgent', notifiedAt: nowMs, reminders: 0 }),
      });
    } else if (inc.level === 'urgent' && prev.level === 'urgent') {
      // Rappel : 6 h après le dernier message (ouverture), puis toutes les 24 h. Un seul par passage,
      // même après un long arrêt du relais. Pas de plafond de sons dans ce dépôt : rien ne le mange.
      const n = typeof prev.reminders === 'number' ? prev.reminders : 0;
      const due = (prev.notifiedAt ?? prev.openedAt) + (n === 0 ? cfg.renotifyFirstMs : cfg.renotifyEveryMs);
      if (nowMs >= due) {
        msgs.push({
          text: rappelText(inc, prev.openedAt, nowMs), sound: true, panne: inc.panne, key: inc.key,
          commit: (st) => Object.assign(st.incidents[inc.key], { notifiedAt: nowMs, reminders: n + 1 }),
        });
      }
    }
  }
  for (const key of Object.keys(s.pending)) if (!current.has(key) && !unmeasured.has(key)) delete s.pending[key];

  // 4) Fin : UN message RÉSOLU (sans son) après un retour à la normale continu d'1 h (pas de yo-yo).
  for (const [key, prev] of Object.entries(s.incidents)) {
    if (current.has(key) || unmeasured.has(key)) continue;
    if (prev.okSince === null || prev.okSince === undefined) prev.okSince = nowMs;
    prev.okRuns = (typeof prev.okRuns === 'number' ? prev.okRuns : 0) + 1;
    const resolu = prev.yoyo ? nowMs - prev.okSince >= cfg.resolveAfterOkMs : prev.okRuns >= cfg.resolveAfterOkRuns;
    if (resolu) {
      if (prev.muet) { delete s.incidents[key]; continue; }
      const { okSince, openedAt, symptom } = prev;
      msgs.push({
        text: closeText(key, okSince, openedAt, symptom), sound: false, panne: false, key,
        commit: (st) => { delete st.incidents[key]; st.resoluLe = st.resoluLe ?? {}; st.resoluLe[key] = nowMs; },
      });
    }
  }

  // Ordre d'envoi : sonores d'abord.
  msgs.sort((x, y) => Number(y.sound) - Number(x.sound));
  return { state: s, messages: msgs };
}

// ───────────────────────────── Telegram ─────────────────────────────

export async function sendTelegram({ fetchImpl, token, chatId, text, silent = false }) {
  if (!token || !chatId) throw new Error('Telegram : TELEGRAM_BOT_TOKEN ou TELEGRAM_CHAT_ID absent');
  let res;
  try {
    res = await fetchWithTimeout(fetchImpl, `https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true, disable_notification: silent }),
    });
  } catch (e) {
    // Jamais l'URL (elle contient le jeton) : seulement la nature de l'erreur.
    throw new Error(`Telegram : ${errText(e)}`);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.status !== 200 || !body || body.ok !== true) {
    const desc = body && typeof body.description === 'string' ? body.description.slice(0, 200) : 'réponse illisible';
    throw new Error(`Telegram : HTTP ${res.status} — ${desc}`);
  }
}

/** Signal de vie vers le contrôleur externe ; « /fail » si ce passage n'a pas pu envoyer ses alertes. */
async function pingHeartbeat(fetchImpl, url, ok) {
  try {
    const res = await fetchWithTimeout(fetchImpl, ok ? url : `${url.replace(/\/$/, '')}/fail`, {}, 10_000);
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

// ───────────────────────────── orchestration ─────────────────────────────

/**
 * Contrôles que le relais fait TOUJOURS lui-même, cockpit vivant ou non (30.12.2026) : accueils des 5 sites vus comme un
 * navigateur, API et connexion MAKLOR. Le cockpit les fait aussi ; le relais est la contre-épreuve indépendante.
 */
export async function runIndependants({ fetchImpl, sleep, cfg = CONFIG, navImpl = navigateGet }) {
  const [racines, maklor] = await Promise.all([
    cfg.controleRacines ? checkRacines({ navImpl, sleep, cfg }) : [],
    cfg.controleMaklor ? checkMaklor({ fetchImpl, sleep, cfg }) : [],
  ]);
  return [...maklor, ...racines];
}

export async function runChecks({ fetchImpl, sleep, cfg = CONFIG, navImpl = navigateGet }) {
  const [a, b, independants] = await Promise.all([
    checkHealth({ fetchImpl, sleep, cfg }),
    checkPage({ fetchImpl, sleep, cfg }),
    runIndependants({ fetchImpl, sleep, cfg, navImpl }),
  ]);
  const c = checkFreshness(a, cfg);
  const d = checkDisk(a, cfg);
  return [a, b, c, d, ...independants];
}

/**
 * Un passage complet. Rend { exitCode, results, sent: [{ text, silent }], stateToWrite }.
 * Chaque message n'avance l'état que s'il est parti ; au premier échec, on s'arrête (job en échec).
 */
/** Mode secours : lit le signe de vie publié par la surveillance principale (route publique /health du cockpit). */
// Chaque passage du secours se signale au cockpit (?secours=1) : le cockpit sait ainsi que le
// secours tourne, et prévient Yasir s'il ne passe plus. Lecture seule, rien d'autre.
export function urlSecours(base) {
  try {
    const u = new URL(base);
    u.searchParams.set('secours', '1');
    return u.toString();
  } catch {
    return base;
  }
}

export async function checkPrincipal({ fetchImpl, env, nowMs, cfg = CONFIG }) {
  try {
    const res = await fetchWithTimeout(fetchImpl, urlSecours(env.PRINCIPAL_HEALTH_URL), { headers: { 'cache-control': 'no-cache' } });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const s = body && body.surveillance_site;
    if (res.status !== 200) return { id: 'P', status: 'crit', value: `cockpit : HTTP ${res.status}` };
    if (!s) return { id: 'P', status: 'crit', value: 'cockpit joignable, mais sans signe de vie de la surveillance' };
    // Surveillance « 1 minute » du cockpit (accueils, API, base, Railway) : son signe de vie suffit à dire « cockpit actif ».
    const r = body && body.surveillance_racines;
    if (r && r.actif) {
      const tr = Date.parse(r.dernier_passage);
      if (!Number.isFinite(tr)) return { id: 'P', status: 'crit', value: 'surveillance à la minute : aucun passage récent' };
      const ageR = nowMs - tr;
      if (ageR > cfg.principalStaleMs) return { id: 'P', status: 'crit', value: `surveillance à la minute : dernier passage il y a ${fmtDuration(ageR)} (${fmtUtc(tr)})` };
      return { id: 'P', status: 'ok', value: `surveillance à la minute : dernier passage ${fmtUtc(tr)}`, health: body };
    }
    if (!s.actif) {
      // Surveillance du cockpit éteinte VOLONTAIREMENT (SURVEILLANCE_SITE_ACTIVE=false, mulklick.ch étant statique) :
      // plus une panne. Le secours fait alors LUI-MÊME les contrôles (mulklick.ch et MAKLOR) à chaque passage :
      // ne pas lui passer la main. Toute vraie panne du cockpit (injoignable, HTTP ≠ 200, signe de vie périmé)
      // reste critique. Remettre `principalDesactiveVoulu: false` pour rendre l'état critique à nouveau.
      if (cfg.principalDesactiveVoulu) {
        return {
          id: 'P', status: 'off', health: body,
          value: 'surveillance du cockpit désactivée (voulu depuis que mulklick.ch est statique) : ce secours contrôle lui-même mulklick.ch et MAKLOR',
        };
      }
      return { id: 'P', status: 'crit', value: 'surveillance désactivée dans le cockpit' };
    }
    const t = Date.parse(s.dernier_passage);
    if (!Number.isFinite(t)) return { id: 'P', status: 'crit', value: 'aucun passage récent' };
    const age = nowMs - t;
    if (age > cfg.principalStaleMs) return { id: 'P', status: 'crit', value: `dernier passage il y a ${fmtDuration(age)} (${fmtUtc(t)})` };
    return { id: 'P', status: 'ok', value: `dernier passage ${fmtUtc(t)}`, health: body };
  } catch (e) {
    return { id: 'P', status: 'crit', value: `cockpit injoignable (${errText(e)})` };
  }
}

// ───────────────────────────── boîte d'alertes du cockpit ─────────────────────────────

/**
 * Envoi direct du cockpit en échec ? Plus aucun message pour ça (hors règle Telegram du 23.11) : seulement
 * une ligne de journal, sans description d'erreur, sans identifiant ni texte.
 */
export function checkTelegramCockpit(principal) {
  const d = principal?.health?.telegram?.direct;
  if (!d || typeof d !== 'object') return { id: 'T', status: 'skip', value: 'envoi direct du cockpit : non publié' };
  const echec = Date.parse(d.dernier_echec);
  const ok = Date.parse(d.dernier_ok);
  if (!Number.isFinite(echec) || (Number.isFinite(ok) && ok >= echec)) {
    return { id: 'T', status: 'ok', value: 'envoi direct du cockpit : sans échec en cours' };
  }
  return { id: 'T', status: 'warn', value: 'envoi direct du cockpit : échec en cours (journal seulement, aucun message)' };
}

const boiteErreur = (value) => ({ id: 'K', status: 'crit', value, kind: 'erreur', delivered: 0, failed: false });

/**
 * Relève la boîte du cockpit : jeton OIDC → GET → livraison par ce bot → acquittement.
 * Rend { id: 'K', status, kind: 'lu' | 'absent' | 'erreur' | 'skip', value, delivered, failed }.
 * Ne journalise jamais un texte d'alerte, un jeton, un corps de réponse ni un identifiant.
 */
export async function releverBoite({ fetchImpl, env, log = console.log, cfg = CONFIG }) {
  const tokenUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const tokenAuth = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!env.PRINCIPAL_HEALTH_URL || !tokenUrl || !tokenAuth) {
    return { id: 'K', status: 'skip', kind: 'skip', value: 'pas de jeton OIDC ou de cockpit : boîte non relevée', delivered: 0, failed: false };
  }
  let origin;
  let reqUrl;
  try {
    origin = new URL(env.PRINCIPAL_HEALTH_URL).origin;
    reqUrl = new URL(tokenUrl);
    reqUrl.searchParams.set('audience', cfg.boiteAudience);
  } catch {
    return boiteErreur('adresse illisible');
  }
  const jsonOf = async (res) => {
    try {
      return await res.json();
    } catch {
      return null;
    }
  };

  // 1) Jeton OIDC (signé par GitHub, de courte durée, jamais journalisé).
  let jwt;
  try {
    const res = await fetchWithTimeout(fetchImpl, reqUrl.toString(), { headers: { Authorization: `bearer ${tokenAuth}` } });
    const body = res.status === 200 ? await jsonOf(res) : null;
    if (!body || typeof body.value !== 'string' || !body.value) return boiteErreur(`jeton OIDC non fourni (HTTP ${res.status})`);
    jwt = body.value;
  } catch (e) {
    return boiteErreur(`jeton OIDC non fourni (${errText(e)})`);
  }
  const headers = { Authorization: `Bearer ${jwt}` };

  // 2) Relève.
  let data;
  try {
    const res = await fetchWithTimeout(fetchImpl, `${origin}${cfg.boitePath}`, { headers: { ...headers, 'cache-control': 'no-cache' } });
    if (res.status === 404) {
      return { id: 'K', status: 'ok', kind: 'absent', value: 'boîte absente du cockpit (HTTP 404) : fonction pas encore déployée', delivered: 0, failed: false };
    }
    if (res.status !== 200) return boiteErreur(`relève refusée ou en erreur (HTTP ${res.status})`);
    data = await jsonOf(res);
  } catch (e) {
    return boiteErreur(`cockpit injoignable (${errText(e)})`);
  }
  if (!data || typeof data.boot !== 'string' || !Array.isArray(data.messages)) return boiteErreur('réponse de la boîte illisible');

  // 3) Livraison : plus ancien d'abord, son selon `sonner`, au plus N par passage, arrêt au premier échec.
  const valides = data.messages
    .filter((m) => m && Number.isInteger(m.id) && typeof m.texte === 'string' && m.texte.length > 0)
    .sort((x, y) => x.id - y.id)
    .slice(0, cfg.boiteMaxParPassage);
  const livres = [];
  const refs = [];
  let failed = false;
  let dejaLivres = 0;
  for (const m of valides) {
    // 30.12.2026 : `deja_livre` = le cockpit a DÉJÀ envoyé ce message par « Mulklick Alertes » (envoi direct réussi, bot
    // vérifié). On en lit la « réf. » (pour ne pas doubler l'alerte) et on l'acquitte, mais on ne l'envoie PAS une 2e fois.
    // Ancien format (champ absent) : envoi comme avant.
    if (m.deja_livre === true) {
      dejaLivres += 1;
    } else {
      try {
        await sendTelegram({ fetchImpl, token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, text: m.texte, silent: m.sonner !== true });
      } catch (e) {
        log(`ÉCHEC de l'envoi Telegram (boîte) : ${e.message}`);
        failed = true;
        break;
      }
    }
    livres.push(m.id);
    // Référence d'incident du cockpit (« réf. racine:mulklick.ch ») : gardée pour ne pas doubler ce message.
    for (const mm of m.texte.matchAll(/réf\.\s*([A-Za-z0-9_:.\-]+)/g)) {
      refs.push({ key: mm[1], resolu: /RÉSOLU|🟢/.test(m.texte) });
    }
  }

  // 4) Acquittement des seuls messages partis.
  let acquittes = 0;
  let ackOk = true;
  if (livres.length) {
    try {
      const res = await fetchWithTimeout(fetchImpl, `${origin}${cfg.boiteAcquitterPath}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ boot: data.boot, ids: livres }),
      });
      if (res.status === 200) {
        const b = await jsonOf(res);
        acquittes = b && Number.isInteger(b.acquittes) ? b.acquittes : livres.length;
      } else {
        ackOk = false;
      }
    } catch {
      ackOk = false;
    }
  }
  const envoyes = livres.length - dejaLivres;
  log(`Boîte : ${data.messages.length} relevé(s), ${envoyes} livré(s)${dejaLivres ? `, ${dejaLivres} déjà livré(s) par le cockpit (non renvoyés)` : ''}, ${acquittes} acquitté(s)${ackOk ? '' : ' (acquittement refusé)'}`);
  if (!ackOk) return { ...boiteErreur('acquittement refusé : les messages seront relivrés'), delivered: livres.length, failed };
  return { id: 'K', status: 'ok', kind: 'lu', value: `${data.messages.length} relevé(s), ${envoyes} livré(s), ${dejaLivres} déjà livré(s) par le cockpit, ${acquittes} acquitté(s)`, delivered: livres.length, failed, refs };
}

/** Boîte non relevée ce passage, alors que /health dit que son plus ancien message attend depuis trop longtemps. */
export function checkAncienneteBoite(box, principal, nowMs, cfg = CONFIG) {
  if (box.kind === 'lu' || box.kind === 'erreur' || box.kind === 'absent') return box;
  const t = Date.parse(principal?.health?.telegram?.boite?.plus_ancien);
  if (Number.isFinite(t) && nowMs - t > cfg.boiteAncienneteMs) {
    return { ...box, status: 'crit', kind: 'ancien', value: `un message attend dans la boîte depuis plus de ${Math.round(cfg.boiteAncienneteMs / MIN)} min` };
  }
  return box;
}

const CLES_DU_SITE = ['base', 'site', 'fraicheur', 'disque', 'disque_lecture'];

export async function runOnce({ fetchImpl, sleep = realSleep, env, prevState, nowMs = Date.now(), log = console.log, cfg = CONFIG, navImpl = navigateGet }) {
  let results;
  let failed = false;
  let boiteLivres = 0;
  if (env.PRINCIPAL_HEALTH_URL) {
    const p = await checkPrincipal({ fetchImpl, env, nowMs, cfg });
    if (p.status === 'ok' || p.status === 'off') {
      // Cockpit vivant : relever sa boîte d'alertes (livraison par ce bot), puis lire ses diagnostics.
      const box = await releverBoite({ fetchImpl, env, log, cfg });
      boiteLivres = box.delivered;
      if (box.failed) failed = true;
      const k = checkAncienneteBoite(box, p, nowMs, cfg);
      // Boîte non relevable (404, 401, 5xx, réseau, JSON) : le relais refait LUI-MÊME les contrôles A à D.
      // Dans GitHub Actions sans jeton OIDC (permission id-token absente, lancement manuel par
      // watchdog.yml) : la boîte ne peut pas être relevée, donc repli aussi — jamais le silence.
      const sansJetonSurGitHub = box.kind === 'skip' && String(env.GITHUB_ACTIONS).toLowerCase() === 'true';
      const repli = box.kind === 'erreur' || box.kind === 'absent' || sansJetonSurGitHub;
      if (k.status === 'crit') k.fallback = repli;
      results = [p, checkTelegramCockpit(p), k];
      // Surveillance du cockpit éteinte (p.status === 'off') : le cockpit ne fait PLUS les contrôles, le secours les fait.
      if (repli || p.status === 'off') {
        results.push(...(await runChecks({ fetchImpl, sleep, cfg, navImpl })));
      } else {
        // Cockpit vivant et actif : il fait les contrôles du site (A à D) ; le relais refait quand même, seul et sans
        // doubler ses messages, les accueils et MAKLOR.
        results.push(...(await runIndependants({ fetchImpl, sleep, cfg, navImpl })));
      }
      if (!(repli || p.status === 'off') && prevState && prevState.version === 2) {
        // Le cockpit fait les contrôles du site. Le secours se tait et lui passe la main
        // (ses propres incidents du site sont oubliés sans message : le cockpit a les siens).
        prevState = structuredClone(prevState);
        for (const key of CLES_DU_SITE) {
          if (prevState.incidents) delete prevState.incidents[key];
          if (prevState.pending) delete prevState.pending[key];
        }
      }
    } else {
      results = [p, ...(await runChecks({ fetchImpl, sleep, cfg, navImpl }))];
    }
  } else {
    results = await runChecks({ fetchImpl, sleep, cfg, navImpl });
  }
  for (const r of results) log(`[${r.id}] ${r.status.toUpperCase()} — ${r.value}`);

  const { state, messages } = planRun(prevState, results, nowMs, env, cfg);

  const sent = [];
  for (const m of messages) {
    try {
      await sendTelegram({ fetchImpl, token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, text: m.text, silent: !m.sound });
    } catch (e) {
      log(`ÉCHEC de l'envoi Telegram : ${e.message}`);
      failed = true;
      break;
    }
    m.commit(state);
    sent.push({ text: m.text, silent: !m.sound });
  }
  log(messages.length ? `Telegram : ${sent.length}/${messages.length} message(s) envoyé(s).` : 'Aucun message à envoyer.');

  if (env.HEARTBEAT_URL) {
    const ok = await pingHeartbeat(fetchImpl, env.HEARTBEAT_URL, !failed);
    state.heartbeatFails = ok ? 0 : (state.heartbeatFails ?? 0) + 1;
    log(`Contrôleur de vie : ${ok ? 'signal reçu' : 'signal refusé'}.`);
  }
  return { exitCode: failed ? 1 : 0, results, sent, boiteLivres, stateToWrite: state };
}

async function readState(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null; // premier passage, ou cache vide
  }
}

/**
 * Preuve de chaîne (30.12.2026), à la demande de Yasir : une fausse panne « TEST » avec son, puis son « RÉSOLU »
 * sans son, par le MÊME envoi Telegram que les vraies alertes. Lancé à la main (workflow « Test d'alerte »),
 * jamais par le cron. Aucune action sur le site, aucun état modifié.
 */
export async function runTestAlerte({ fetchImpl, env, nowMs = Date.now(), log = console.log }) {
  const t = fmtUtc(nowMs);
  const textes = [
    { text: [`🔴 URGENT — TEST : fausse panne de la surveillance (relais GitHub), à ignorer.`, `Gravité : aucune, c'est un essai de la chaîne d'alertes. Depuis ${t}.`, 'Action : aucune. Le message « RÉSOLU » suit.'].join('\n'), silent: false },
    { text: [`🟢 RÉSOLU — TEST : fausse panne du relais GitHub : 0 min (${t.replace(' UTC', '')} → ${t}).`, 'Cause : essai de la chaîne d\'alertes demandé par Yasir.'].join('\n'), silent: true },
  ];
  for (const m of textes) {
    await sendTelegram({ fetchImpl, token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, text: m.text, silent: m.silent });
    log(`Telegram : message TEST envoyé (${m.silent ? 'sans son' : 'avec son'}).`);
  }
}

async function main() {
  const env = process.env;
  if (process.argv.includes('--test-alerte')) {
    await runTestAlerte({ fetchImpl: fetch, env });
    return;
  }
  const file = env.WATCHDOG_STATE_FILE || '.watchdog-state/state.json';
  const prevState = await readState(file);
  console.log(prevState ? `État précédent relu (${file}).` : 'Aucun état précédent : premier passage.');
  const out = await runOnce({ fetchImpl: fetch, env, prevState });
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(out.stateToWrite, null, 2));
  process.exitCode = out.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`Watchdog en erreur : ${e && e.message ? e.message : 'inconnue'}`);
    process.exitCode = 1;
  });
}
