/**
 * worker.js — Backend di registrazione Perforce NABA
 *
 * Sostituisce il vecchio proxy verso GitHub Actions. Tutti i dati personali
 * vivono in Cloudflare KV, mai nella repo pubblica.
 *
 * Endpoint:
 *   GET    /          → health check (pubblico, nessun dato)
 *   POST   /          → registrazione dal form (pubblico)
 *   POST   /import    → upsert bulk (admin)
 *   GET    /export    → dump completo, json o csv (admin)
 *   PATCH  /status    → aggiornamento status (admin)
 *   DELETE /user      → rimuove i record di un utente (admin)
 *   DELETE /purge     → svuota il KV (admin)
 *
 * Binding richiesto:  USERS           (KV namespace)
 * Secret richiesti:   ADMIN_TOKEN     (autenticazione endpoint admin)
 *
 * I log del Worker non contengono mai nomi, email o team.
 */

const ALLOWED_ORIGINS = [
  "https://p4setup.naba.it",
  "https://technaba.github.io",
];

const FIELDS = [
  "timestamp", "username", "full_name", "email",
  "team", "tesista", "anno_corso", "status",
];

const VALID_STATUS = new Set([
  "pending", "created", "existing", "removed", "duplicate", "error",
]);
const LONGEST_STATUS = [...VALID_STATUS].reduce((a, b) => (b.length > a.length ? b : a));
const MAX_METADATA_BYTES = 1024;

// Il form manda chi compila più al massimo 24 compagni di gruppo.
const MAX_BATCH_PUBLIC = 25;
const MAX_BATCH_ADMIN = 500;

// KV concede 1000 operazioni per richiesta, contate in totale (pagina "Limits"
// di KV, 2026-10-30): letture dell'elenco più cancellazioni restano sotto.
const MAX_PURGE_LISTS = 50;
const MAX_PURGE_DELETES = 900;
const PURGE_BATCH = 50;

const KEY_PREFIX = "user:";

// ── Chiavi KV ─────────────────────────────────────────────────
// user:{username}#{team} — una chiave per coppia utente/team, come le righe
// del vecchio CSV. encodeURIComponent tiene il separatore '#' non ambiguo.
function kvKey(username, team) {
  return KEY_PREFIX + enc(username) + "#" + enc(team);
}

function userPrefix(username) {
  return KEY_PREFIX + enc(username) + "#";
}

function enc(value) {
  return encodeURIComponent(String(value ?? "").trim().toLowerCase());
}

// ── Risposte ──────────────────────────────────────────────────
function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  if (!ALLOWED_ORIGINS.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin",
  };
}

// ── Autenticazione ────────────────────────────────────────────
// Confronto a tempo costante: evita di far dedurre il token byte per byte. Si
// confrontano gli SHA-256, sempre di 32 byte: così non trapela la lunghezza.
async function timingSafeEqual(a, b) {
  const [hashA, hashB] = await Promise.all([a, b].map((s) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  // Estensione di Cloudflare: in Node (test) non c'è.
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(hashA, hashB);
  const bufA = new Uint8Array(hashA);
  const bufB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) diff |= bufA[i] ^ bufB[i];
  return diff === 0;
}

async function isAdmin(request, env) {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return false;
  const provided = request.headers.get("X-Admin-Token") || "";
  if (!provided) return false;
  return timingSafeEqual(provided, expected);
}

// ── Validazione ───────────────────────────────────────────────
// Stesso alfabeto di P4_NAME_RE in scripts/p4_common.py: niente spazi (un
// nome con spazio non si lascia creare da `p4 group -i`) e niente trattino o
// punto iniziale. Niente nomi di sole cifre, che p4 rifiuta, né "...", che per
// p4 è un jolly. Lo username può iniziare con underscore, perché il vecchio
// form generava "_wang" e quei record devono restare gestibili da PATCH e
// DELETE. Il team resta più stretto: RE_TEAM vale per i record che entrano
// (form e /import), mentre PATCH e DELETE non lo controllano.
const RE_USERNAME = /^(?!\d+$)(?!.*\.\.\.)[A-Za-z0-9_][A-Za-z0-9._-]{1,63}$/;
const RE_EMAIL = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;
const RE_TEAM = /^(?!\d+$)(?!.*\.\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Un surrogato UTF-16 senza l'altra metà non si codifica in UTF-8: gli script
// admin non riuscirebbero a scrivere il campo nello spec dell'utente Perforce.
const RE_LONE_SURROGATE = /\p{Cs}/u;

function clean(value, maxLen) {
  // Via i caratteri di controllo: finirebbero nel CSV di export. Il taglio non
  // lascia a metà una coppia di surrogati (un'emoji alla fine di un nome lungo).
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLen)
    .replace(/[\uD800-\uDBFF]$/, "");
}

/** Normalizza e valida un record. Ritorna {record} oppure {error}. */
function normalizeUser(raw, { defaultStatus = "pending" } = {}) {
  if (!raw || typeof raw !== "object") return { error: "record non valido" };
  // Prima di clean(), che toglierebbe in silenzio un surrogato alto finale.
  if (RE_LONE_SURROGATE.test(String(raw.full_name ?? ""))) return { error: "full_name non valido" };
  if (RE_LONE_SURROGATE.test(String(raw.email ?? ""))) return { error: "email non valida" };

  const username = clean(raw.username, 64);
  const fullName = clean(raw.full_name, 120);
  const email = clean(raw.email, 200).toLowerCase();
  const team = clean(raw.team, 64);

  if (!RE_USERNAME.test(username)) return { error: "username non valido" };
  if (!fullName) return { error: "full_name mancante" };
  if (!RE_EMAIL.test(email)) return { error: "email non valida" };
  if (!RE_TEAM.test(team)) return { error: "team non valido" };

  const tesista = clean(raw.tesista, 3).toLowerCase();
  const annoCorso = clean(raw.anno_corso, 1);
  let status = clean(raw.status, 16).toLowerCase() || defaultStatus;
  if (!VALID_STATUS.has(status)) status = defaultStatus;

  let timestamp = clean(raw.timestamp, 40);
  if (!timestamp || Number.isNaN(Date.parse(timestamp))) {
    timestamp = new Date().toISOString();
  }

  const record = {
    timestamp,
    username,
    full_name: fullName,
    email,
    team,
    tesista: tesista === "yes" ? "yes" : tesista === "no" ? "no" : "",
    anno_corso: ["1", "2", "3"].includes(annoCorso) ? annoCorso : "",
    status,
  };

  // Il record intero va anche nei metadata della chiave, che Cloudflare KV
  // limita a 1024 byte (pagina "Limits" di KV, 2026-10-30). La pagina non dice
  // come si contano: si misura per eccesso il JSON in UTF-8, con lo status più
  // lungo e un timestamp di almeno 24 caratteri come quello che POST / mette
  // al posto del suo, così né POST / né un PATCH /status lo portano oltre.
  const worstCase = { ...record, status: LONGEST_STATUS, timestamp: timestamp.padEnd(24) };
  if (new TextEncoder().encode(JSON.stringify(worstCase)).length > MAX_METADATA_BYTES) {
    return { error: "record troppo grande" };
  }

  return { record };
}

// ── Accesso al KV ─────────────────────────────────────────────
/**
 * Elenca tutti i record. Il record completo sta anche nei metadata della
 * chiave, così list() basta da solo: niente N+1 get su 200 utenti.
 */
async function listAllUsers(env) {
  const out = [];
  let cursor;

  do {
    const page = await env.USERS.list({ prefix: KEY_PREFIX, cursor });
    const missing = [];

    for (const key of page.keys) {
      if (key.metadata && key.metadata.username) {
        out.push(key.metadata);
      } else {
        missing.push(key.name); // record scritto prima dei metadata
      }
    }

    if (missing.length) {
      const fetched = await Promise.all(
        missing.map((name) => env.USERS.get(name, { type: "json" }))
      );
      for (const record of fetched) if (record) out.push(record);
    }

    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return out;
}

async function putUser(env, record) {
  await env.USERS.put(kvKey(record.username, record.team), JSON.stringify(record), {
    metadata: record,
  });
}

async function keysForUsername(env, username) {
  const prefix = userPrefix(username);
  const names = [];
  let cursor;

  do {
    const page = await env.USERS.list({ prefix, cursor });
    for (const key of page.keys) names.push(key.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return names;
}

// ── CSV ───────────────────────────────────────────────────────
function csvEscape(value) {
  let s = String(value ?? "");
  // Excel esegue come formula una cella che inizia con = + - @ (o tab/CR):
  // i campi arrivano dal form pubblico. Con il separatore di elenco ";" (Excel
  // in italiano) anche ogni ";" apre una cella, e le virgolette non la chiudono.
  s = s.replace(/(^|;)(?=[\s"]*[=+\-@]|[\t\r])/g, "$1'");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(records) {
  const lines = [FIELDS.join(",")];
  for (const r of records) {
    lines.push(FIELDS.map((f) => csvEscape(r[f])).join(","));
  }
  return lines.join("\n") + "\n";
}

// Ordinamento storico dell'export: team → anno_corso → full_name,
// con i tesisti (anno_corso vuoto) in coda al proprio team.
function sortRecords(records) {
  return records.sort((a, b) => {
    const teamA = (a.team || "").toLowerCase();
    const teamB = (b.team || "").toLowerCase();
    if (teamA !== teamB) return teamA < teamB ? -1 : 1;

    const annoA = /^\d+$/.test(a.anno_corso || "") ? Number(a.anno_corso) : 99;
    const annoB = /^\d+$/.test(b.anno_corso || "") ? Number(b.anno_corso) : 99;
    if (annoA !== annoB) return annoA - annoB;

    const nameA = (a.full_name || "").toLowerCase();
    const nameB = (b.full_name || "").toLowerCase();
    return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
  });
}

// ── Lettura del batch ─────────────────────────────────────────
/**
 * Il corpo JSON: un array, nudo o sotto `key`, di 1..max elementi.
 * Ritorna {items} oppure {error}; [one, many] sono le parole dei messaggi.
 */
async function readBatch(request, key, max, [one, many]) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { error: "JSON non valido" };
  }

  const items = Array.isArray(body) ? body : body?.[key];
  if (!Array.isArray(items) || items.length === 0) {
    return { error: `nessun ${one} nella richiesta` };
  }
  if (items.length > max) {
    return { error: `massimo ${max} ${many} per richiesta` };
  }
  return { items };
}

// ── Handler: POST / (pubblico) ────────────────────────────────
async function handleRegister(request, env) {
  const batch = await readBatch(request, "users", MAX_BATCH_PUBLIC, ["utente", "utenti"]);
  if (batch.error) {
    return json({ success: false, error: batch.error }, 400, corsHeaders(request));
  }

  const results = [];
  let stored = 0;

  for (const raw of batch.items) {
    const { record, error } = normalizeUser(raw, { defaultStatus: "pending" });
    if (error) {
      results.push({ username: clean(raw?.username, 64), ok: false, error });
      continue;
    }

    // Il form è pubblico: stato e data li decide il Worker, non chi scrive.
    record.status = "pending";
    record.timestamp = new Date().toISOString();

    const key = kvKey(record.username, record.team);
    const existingSameTeam = await env.USERS.get(key);
    if (existingSameTeam) {
      // Già registrato per questo team: non sovrascrivere il record originale.
      // La risposta è uguale a quella di un record nuovo: il form è anonimo e
      // non deve far sapere a chiunque chi è già registrato.
      results.push({ username: record.username, ok: true });
      continue;
    }

    // Username già presente su un altro team: si registra comunque, ma
    // flaggato 'duplicate' perché l'admin lo riveda.
    const others = await keysForUsername(env, record.username);
    if (others.length > 0) record.status = "duplicate";

    await putUser(env, record);
    stored++;
    results.push({ username: record.username, ok: true });
  }

  // 400 solo se nessun record è stato accettato: dipende dalla validazione,
  // non da cosa c'è già nel KV.
  const failed = results.filter((r) => !r.ok);
  if (failed.length === results.length) {
    return json(
      { success: false, error: failed[0].error, results },
      400,
      corsHeaders(request)
    );
  }

  console.log(`register: ${stored} stored, ${failed.length} rejected`);
  return json({ success: true, results }, 200, corsHeaders(request));
}

// ── Handler: POST /import (admin) ─────────────────────────────
async function handleImport(request, env) {
  const batch = await readBatch(request, "users", MAX_BATCH_ADMIN, ["utente", "utenti"]);
  if (batch.error) return json({ success: false, error: batch.error }, 400);

  const url = new URL(request.url);
  const skipExisting = url.searchParams.get("mode") === "skip-existing";
  const requestedStatus = clean(url.searchParams.get("default_status"), 16);
  const defaultStatus = VALID_STATUS.has(requestedStatus) ? requestedStatus : "pending";

  const results = [];
  let written = 0;
  let skipped = 0;
  let failedWrites = 0;

  for (const raw of batch.items) {
    const { record, error } = normalizeUser(raw, { defaultStatus });
    if (error) {
      results.push({ username: clean(raw?.username, 64), ok: false, error });
      continue;
    }

    if (skipExisting) {
      const existing = await env.USERS.get(kvKey(record.username, record.team));
      if (existing) {
        skipped++;
        results.push({ username: record.username, ok: true, status: "skipped" });
        continue;
      }
    }

    // Una scrittura fallita non ferma il lotto: il record torna rifiutato e gli
    // script lo mostrano all'operatore. Nel log solo il conteggio: il
    // messaggio dell'errore potrebbe contenere la chiave, cioè lo username.
    try {
      await putUser(env, record);
    } catch {
      failedWrites++;
      results.push({ username: record.username, ok: false, error: "scrittura nel KV fallita" });
      continue;
    }
    written++;
    results.push({ username: record.username, ok: true, status: record.status });
  }

  console.log(`import: ${written} written, ${skipped} skipped, ${failedWrites} failed`);
  return json({ success: true, written, skipped, results });
}

// ── Handler: GET /export (admin) ──────────────────────────────
async function handleExport(request, env) {
  const url = new URL(request.url);
  const format = (url.searchParams.get("format") || "json").toLowerCase();
  const statusFilter = clean(url.searchParams.get("status"), 16).toLowerCase();

  let records = await listAllUsers(env);
  if (statusFilter) {
    records = records.filter((r) => (r.status || "").toLowerCase() === statusFilter);
  }
  sortRecords(records);

  console.log(`export: ${records.length} records, format=${format}`);

  if (format === "csv") {
    return new Response(toCsv(records), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="users.csv"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return json({ success: true, count: records.length, users: records });
}

// ── Handler: PATCH /status (admin) ────────────────────────────
async function handleStatus(request, env) {
  const batch = await readBatch(request, "updates", MAX_BATCH_ADMIN, ["aggiornamento", "aggiornamenti"]);
  if (batch.error) return json({ success: false, error: batch.error }, 400);

  const results = [];
  let updated = 0;

  for (const item of batch.items) {
    const username = clean(item?.username, 64);
    const team = clean(item?.team, 64);
    const status = clean(item?.status, 16).toLowerCase();

    if (!RE_USERNAME.test(username)) {
      results.push({ username, ok: false, error: "username non valido" });
      continue;
    }
    if (!VALID_STATUS.has(status)) {
      results.push({ username, ok: false, error: `status non valido: ${status}` });
      continue;
    }

    // Senza team si aggiornano tutti i record dell'utente.
    const keys = team ? [kvKey(username, team)] : await keysForUsername(env, username);
    if (keys.length === 0) {
      results.push({ username, ok: false, error: "utente non trovato" });
      continue;
    }

    // Come in /import: una scrittura fallita segnala l'utente e il lotto va avanti.
    let touched = 0;
    let writeFailed = false;
    for (const key of keys) {
      const record = await env.USERS.get(key, { type: "json" });
      if (!record) continue;
      record.status = status;
      try {
        await env.USERS.put(key, JSON.stringify(record), { metadata: record });
        touched++;
      } catch {
        writeFailed = true;
      }
    }

    if (writeFailed) {
      updated += touched;
      results.push({ username, ok: false, updated: touched, error: "scrittura nel KV fallita" });
    } else if (touched === 0) {
      results.push({ username, ok: false, error: "utente non trovato" });
    } else {
      updated += touched;
      results.push({ username, ok: true, updated: touched, status });
    }
  }

  console.log(`status: ${updated} records updated`);
  return json({ success: true, updated, results });
}

// ── Handler: DELETE /user (admin) ─────────────────────────────
async function handleDeleteUser(request, env) {
  const url = new URL(request.url);
  const username = clean(url.searchParams.get("username"), 64);
  const team = clean(url.searchParams.get("team"), 64);

  if (!RE_USERNAME.test(username)) {
    return json({ success: false, error: "parametro username mancante o non valido" }, 400);
  }

  // Senza team si cancellano tutti i record dell'utente.
  const keys = team ? [kvKey(username, team)] : await keysForUsername(env, username);

  let deleted = 0;
  for (const key of keys) {
    if (await env.USERS.get(key)) {
      await env.USERS.delete(key);
      deleted++;
    }
  }

  console.log(`delete: ${deleted} records removed`);
  if (deleted === 0) {
    return json({ success: false, error: "utente non trovato", deleted: 0 }, 404);
  }
  return json({ success: true, deleted });
}

// ── Handler: DELETE /purge (admin) ────────────────────────────
async function handlePurge(request, env) {
  const url = new URL(request.url);
  if (url.searchParams.get("confirm") !== "CONFIRM") {
    return json(
      { success: false, error: "aggiungi ?confirm=CONFIRM per svuotare il KV" },
      400
    );
  }

  // Prima si leggono le chiavi, poi si cancella: un cursore su una lista che si
  // sta svuotando può saltarne. Conta list_complete e non la pagina vuota, che
  // KV può dare anche a metà elenco dopo molte cancellazioni.
  const names = [];
  let cursor;
  let complete = false;
  for (let i = 0; i < MAX_PURGE_LISTS && !complete && names.length < MAX_PURGE_DELETES; i++) {
    const page = await env.USERS.list({ prefix: KEY_PREFIX, cursor, limit: MAX_PURGE_DELETES - names.length });
    for (const key of page.keys) names.push(key.name);
    complete = page.list_complete;
    cursor = page.cursor;
  }

  for (let i = 0; i < names.length; i += PURGE_BATCH) {
    await Promise.all(names.slice(i, i + PURGE_BATCH).map((name) => env.USERS.delete(name)));
  }

  // truncated: restano record, la richiesta va ripetuta.
  console.log(`purge: ${names.length} records deleted${complete ? "" : ", truncated"}`);
  return json({ success: true, deleted: names.length, ...(complete ? {} : { truncated: true }) });
}

// ── Limite di frequenza ───────────────────────────────────────
// I binding REGISTER_LIMITER e ADMIN_LIMITER stanno in wrangler.jsonc. Il
// conteggio è per sede Cloudflare e approssimato: frena gli abusi, non è un
// limite esatto. Senza binding (test) non si limita niente.
async function limited(binding, scope, request) {
  if (!binding) return false;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const { success } = await binding.limit({ key: `${scope}:${ip}` });
  return !success;
}

// ── Router ────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    // Preflight per il form del sito.
    if (method === "OPTIONS") {
      const cors = corsHeaders(request);
      if (!cors["Access-Control-Allow-Origin"]) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    if (!env.USERS) {
      console.log("config: KV binding USERS mancante");
      return json({ success: false, error: "backend non configurato" }, 500);
    }

    try {
      // Pubblici
      if (path === "/" && method === "GET") {
        return json({ ok: true, service: "naba-perforce-registration" });
      }
      if (path === "/" && method === "POST") {
        if (await limited(env.REGISTER_LIMITER, "register", request)) {
          return json({ success: false, error: "troppe richieste, riprova tra un minuto" }, 429, corsHeaders(request));
        }
        return await handleRegister(request, env);
      }

      // Admin
      const adminRoutes = {
        "POST /import": handleImport,
        "GET /export": handleExport,
        "PATCH /status": handleStatus,
        "DELETE /user": handleDeleteUser,
        "DELETE /purge": handlePurge,
      };

      const handler = adminRoutes[`${method} ${path}`];
      if (handler) {
        // Il limite conta solo i tentativi senza token valido: dietro una NAT
        // condivisa (le classi) richieste anonime non devono bloccare
        // l'operatore. Un token giusto passa anche a limite esaurito, quindi
        // contro la forza bruta conta la lunghezza del token, non il limite.
        if (!(await isAdmin(request, env))) {
          if (await limited(env.ADMIN_LIMITER, "admin", request)) {
            return json({ success: false, error: "troppe richieste" }, 429);
          }
          console.log(`auth: rifiutato ${method} ${path}`);
          return json({ success: false, error: "non autorizzato" }, 401);
        }
        return await handler(request, env);
      }

      return json({ success: false, error: "endpoint non trovato" }, 404);
    } catch (err) {
      // Mai il messaggio grezzo, né al client né nel log: potrebbe contenere
      // la chiave del KV, cioè lo username.
      console.log(`error: ${method} ${path} — ${err?.name || "Error"}`);
      return json({ success: false, error: "errore interno" }, 500);
    }
  },
};
