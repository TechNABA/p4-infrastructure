// Functional test suite for worker.js, backed by an in-memory fake KV.
// Run with: npm test
import worker from "../worker.js";

// ── Mock KV ───────────────────────────────────────────────────
class MockKV {
  constructor() { this.store = new Map(); }

  async get(key, options) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (options && options.type === "json") return JSON.parse(entry.value);
    return entry.value;
  }

  async put(key, value, options = {}) {
    this.store.set(key, { value, metadata: options.metadata ?? null });
  }

  async delete(key) { this.store.delete(key); }

  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    const all = [...this.store.entries()]
      .filter(([name]) => name.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const start = cursor ? Number(cursor) : 0;
    const slice = all.slice(start, start + limit);
    const end = start + slice.length;
    return {
      keys: slice.map(([name, e]) => ({ name, metadata: e.metadata })),
      list_complete: end >= all.length,
      cursor: end >= all.length ? undefined : String(end),
    };
  }
}

function makeEnv() {
  return { USERS: new MockKV(), ADMIN_TOKEN: "tok-segreto-123" };
}

const BASE = "https://worker.test";
const ADMIN = { "X-Admin-Token": "tok-segreto-123" };

function req(method, path, { headers = {}, body, origin } = {}) {
  const h = { ...headers };
  if (origin) h["Origin"] = origin;
  if (body !== undefined) h["Content-Type"] = "application/json";
  return new Request(BASE + path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// ── Runner ────────────────────────────────────────────────────
let pass = 0, fail = 0;
const failures = [];

function check(label, cond, detail = "") {
  if (cond) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; failures.push(label); console.log(`  FAIL ${label}${detail ? " — " + detail : ""}`); }
}

const user = (over = {}) => ({
  timestamp: "2026-05-01T10:00:00.000Z",
  username: "mario_rossi",
  full_name: "Mario Rossi",
  email: "mario.rossi@studenti.naba.it",
  team: "Alpha",
  tesista: "yes",
  anno_corso: "",
  status: "pending",
  ...over,
});

async function main() {
  // ── 1. Endpoint pubblici ──
  console.log("\n1. Endpoint pubblici");
  {
    const env = makeEnv();
    let r = await worker.fetch(req("GET", "/"), env);
    let b = await r.json();
    check("GET / health", r.status === 200 && b.ok === true);

    r = await worker.fetch(req("GET", "/sconosciuto"), env);
    check("path sconosciuto → 404", r.status === 404);

    r = await worker.fetch(req("GET", "/"), { ADMIN_TOKEN: "x" });
    check("binding USERS mancante → 500", r.status === 500);
  }

  // ── 2. CORS ──
  console.log("\n2. CORS");
  {
    const env = makeEnv();
    let r = await worker.fetch(req("OPTIONS", "/", { origin: "https://p4setup.naba.it" }), env);
    check("preflight da origin consentita → 204", r.status === 204);
    check("preflight espone Allow-Origin",
      r.headers.get("Access-Control-Allow-Origin") === "https://p4setup.naba.it");

    r = await worker.fetch(req("OPTIONS", "/", { origin: "https://evil.example" }), env);
    check("preflight da origin estranea → 403", r.status === 403);

    r = await worker.fetch(req("POST", "/", { origin: "https://p4setup.naba.it", body: { users: [user()] } }), env);
    check("POST rispecchia Allow-Origin",
      r.headers.get("Access-Control-Allow-Origin") === "https://p4setup.naba.it");
  }

  // ── 3. Registrazione dal form ──
  console.log("\n3. POST / registrazione");
  {
    const env = makeEnv();
    const salvato = (e, key) => JSON.parse(e.USERS.store.get(key).value);
    let r = await worker.fetch(req("POST", "/", { body: { users: [user()] } }), env);
    let b = await r.json();
    const nuovo = JSON.stringify(b);
    check("registrazione valida", r.status === 200 && b.success && env.USERS.store.size === 1, nuovo);
    check("status iniziale pending", salvato(env, "user:mario_rossi#alpha").status === "pending");
    const primo = salvato(env, "user:mario_rossi#alpha");

    // stesso utente stesso team
    r = await worker.fetch(req("POST", "/", { body: { users: [user()] } }), env);
    b = await r.json();
    check("stesso utente+team → risposta uguale a un record nuovo",
      r.status === 200 && JSON.stringify(b) === nuovo, JSON.stringify(b));
    check("non crea un secondo record", env.USERS.store.size === 1);
    check("non sovrascrive il record originale",
      JSON.stringify(salvato(env, "user:mario_rossi#alpha")) === JSON.stringify(primo));

    // stesso username, team diverso
    r = await worker.fetch(req("POST", "/", { body: { users: [user({ team: "Beta" })] } }), env);
    b = await r.json();
    check("stesso username, team diverso → risposta uguale a un record nuovo",
      r.status === 200 && JSON.stringify(b) === nuovo, JSON.stringify(b));
    check("crea comunque il record", env.USERS.store.size === 2);
    check("il record nel KV è flaggato duplicate", salvato(env, "user:mario_rossi#beta").status === "duplicate");

    // Il codice HTTP non dipende da cosa c'è nel KV: [esistente, non valido]
    // e [nuovo, non valido] danno la stessa risposta.
    const misto = { users: [user(), user({ username: "anna_rossi", email: "non-una-email" })] };
    const vuoto = makeEnv();
    const rNuovo = await worker.fetch(req("POST", "/", { body: misto }), vuoto);
    const rEsistente = await worker.fetch(req("POST", "/", { body: misto }), env);
    const bNuovo = JSON.stringify(await rNuovo.json());
    const bEsistente = JSON.stringify(await rEsistente.json());
    check("esistente + non valido → stessa risposta di nuovo + non valido",
      rNuovo.status === 200 && rEsistente.status === 200 && bNuovo === bEsistente,
      `${rNuovo.status} ${bNuovo} / ${rEsistente.status} ${bEsistente}`);

    // status e timestamp scelti da chi scrive
    const env2 = makeEnv();
    r = await worker.fetch(req("POST", "/", {
      body: { users: [user({ username: "furbo", status: "removed", timestamp: "2020-01-01T00:00:00.000Z" })] },
    }), env2);
    b = await r.json();
    const saved = JSON.parse([...env2.USERS.store.values()][0].value);
    check("il form non sceglie lo status", saved.status === "pending", JSON.stringify(saved));
    check("il form non sceglie il timestamp", saved.timestamp !== "2020-01-01T00:00:00.000Z", saved.timestamp);

    // record non valido
    r = await worker.fetch(req("POST", "/", { body: { users: [user({ email: "non-una-email" })] } }), env);
    b = await r.json();
    check("email non valida → 400", r.status === 400 && !b.success, JSON.stringify(b));

    r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "a b c" })] } }), env);
    check("username non valido → 400", r.status === 400);

    r = await worker.fetch(req("POST", "/", { body: { users: [] } }), env);
    check("array vuoto → 400", r.status === 400);

    const troppi = Array.from({ length: 26 }, (_, i) => user({ username: `u_${i}` }));
    r = await worker.fetch(req("POST", "/", { body: { users: troppi } }), env);
    check("batch oltre il limite → 400", r.status === 400);

    r = await worker.fetch(new Request(BASE + "/", { method: "POST", body: "{non json" }), env);
    check("body non JSON → 400", r.status === 400);
  }

  // ── 4. Autenticazione admin ──
  console.log("\n4. Autenticazione admin");
  {
    const env = makeEnv();
    let r = await worker.fetch(req("GET", "/export"), env);
    check("senza token → 401", r.status === 401);

    r = await worker.fetch(req("GET", "/export", { headers: { "X-Admin-Token": "sbagliato" } }), env);
    check("token errato → 401", r.status === 401);

    r = await worker.fetch(req("GET", "/export", { headers: { "X-Admin-Token": "tok-segreto-1234" } }), env);
    check("token di lunghezza diversa → 401", r.status === 401);

    r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), env);
    check("token corretto → 200", r.status === 200);

    const noToken = { USERS: new MockKV() };
    r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), noToken);
    check("ADMIN_TOKEN non configurato → 401", r.status === 401);

    // Nel runtime di Cloudflare il confronto lo fa crypto.subtle.timingSafeEqual,
    // che in Node non c'è: qui se ne mette uno finto per provare anche quel ramo.
    const lunghezze = [];
    crypto.subtle.timingSafeEqual = (a, b) => {
      lunghezze.push(a.byteLength, b.byteLength);
      return Buffer.from(a).equals(Buffer.from(b));
    };
    try {
      const giusto = await worker.fetch(req("GET", "/export", { headers: ADMIN }), makeEnv());
      const corto = await worker.fetch(req("GET", "/export", { headers: { "X-Admin-Token": "x" } }), makeEnv());
      check("confronto nativo: token giusto → 200, token corto → 401", giusto.status === 200 && corto.status === 401);
      check("confronto sempre su 32 byte, qualunque sia il token",
        lunghezze.length === 4 && lunghezze.every((n) => n === 32), JSON.stringify(lunghezze));
    } finally {
      delete crypto.subtle.timingSafeEqual;
    }
  }

  // ── 5. Import ──
  console.log("\n5. POST /import");
  {
    const env = makeEnv();
    let r = await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user({ status: "existing" }), user({ username: "lucia_bianchi", full_name: "Lucia Bianchi", email: "lucia.bianchi@naba.it", team: "Beta", status: "existing" })] },
    }), env);
    let b = await r.json();
    check("import di 2 record", b.success && b.written === 2, JSON.stringify(b));

    r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), env);
    b = await r.json();
    check("status 'existing' preservato", b.users.every((u) => u.status === "existing"), JSON.stringify(b.users));

    // sovrascrittura
    r = await worker.fetch(req("POST", "/import", { headers: ADMIN, body: { users: [user({ status: "created" })] } }), env);
    b = await r.json();
    check("import sovrascrive di default", b.written === 1);
    r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), env);
    b = await r.json();
    check("record aggiornato", b.users.find((u) => u.username === "mario_rossi").status === "created");

    // skip-existing
    r = await worker.fetch(req("POST", "/import?mode=skip-existing", { headers: ADMIN, body: { users: [user({ status: "pending" })] } }), env);
    b = await r.json();
    check("mode=skip-existing salta", b.skipped === 1 && b.written === 0, JSON.stringify(b));

    // default_status
    r = await worker.fetch(req("POST", "/import?default_status=existing", {
      headers: ADMIN,
      body: { users: [{ username: "nuovo_utente", full_name: "Nuovo Utente", email: "n.u@naba.it", team: "Gamma" }] },
    }), env);
    b = await r.json();
    check("default_status applicato", b.results[0].status === "existing", JSON.stringify(b));

    // record misto valido/non valido
    r = await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user({ username: "ok_utente" }), { username: "", full_name: "", email: "x", team: "" }] },
    }), env);
    b = await r.json();
    check("import parziale: 1 scritto 1 rifiutato",
      b.written === 1 && b.results.filter((x) => !x.ok).length === 1, JSON.stringify(b));
  }

  // ── 6. Export ──
  console.log("\n6. GET /export");
  {
    const env = makeEnv();
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [
        user({ username: "zeta_utente", full_name: "Zeta Utente", team: "Beta", anno_corso: "2", tesista: "no", status: "pending" }),
        user({ username: "alfa_utente", full_name: "Alfa Utente", team: "Alpha", anno_corso: "1", tesista: "no", status: "created" }),
        user({ username: "beta_utente", full_name: "Beta Utente", team: "Alpha", anno_corso: "", tesista: "yes", status: "pending" }),
        user({ username: "gamma_utente", full_name: "Gamma Utente", team: "Alpha", anno_corso: "3", tesista: "no", status: "pending" }),
      ] },
    }), env);

    let r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), env);
    let b = await r.json();
    check("export conta tutti i record", b.count === 4, JSON.stringify(b.count));

    const ordine = b.users.map((u) => u.username);
    check("ordinamento team → anno → nome, tesisti in coda",
      JSON.stringify(ordine) === JSON.stringify(["alfa_utente", "gamma_utente", "beta_utente", "zeta_utente"]),
      JSON.stringify(ordine));

    r = await worker.fetch(req("GET", "/export?status=pending", { headers: ADMIN }), env);
    b = await r.json();
    check("filtro per status", b.count === 3, JSON.stringify(b.count));

    r = await worker.fetch(req("GET", "/export?format=csv", { headers: ADMIN }), env);
    const csv = await r.text();
    check("csv content-type", r.headers.get("Content-Type").includes("text/csv"));
    check("csv intestazione",
      csv.split("\n")[0] === "timestamp,username,full_name,email,team,tesista,anno_corso,status", csv.split("\n")[0]);
    check("csv righe", csv.trim().split("\n").length === 5);

    // escaping
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user({ username: "virgola_utente", full_name: 'Rossi, Mario "il Grande"', team: "Delta" })] },
    }), env);
    r = await worker.fetch(req("GET", "/export?format=csv", { headers: ADMIN }), env);
    const csv2 = await r.text();
    check("csv fa escaping di virgole e virgolette",
      csv2.includes('"Rossi, Mario ""il Grande"""'), csv2.split("\n").find((l) => l.includes("virgola")));

    // formule
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user({ username: "formula_utente", full_name: '=HYPERLINK("http://x.invalid","a")', team: "Echo" })] },
    }), env);
    r = await worker.fetch(req("GET", "/export?format=csv", { headers: ADMIN }), env);
    const csv3 = await r.text();
    const formulaLine = csv3.split("\n").find((l) => l.includes("formula_utente"));
    check("csv neutralizza i valori che iniziano con =",
      formulaLine.includes(`"'=HYPERLINK(`), formulaLine);

    // con il separatore ";" ogni ";" apre una cella
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user({ username: "formula_pv", full_name: 'x;=1+1;y; "@SUM(A1)', team: "Echo" })] },
    }), env);
    r = await worker.fetch(req("GET", "/export?format=csv", { headers: ADMIN }), env);
    const pvLine = (await r.text()).split("\n").find((l) => l.includes("formula_pv"));
    check("csv neutralizza le formule dopo un punto e virgola",
      pvLine.includes(`x;'=1+1;y;' ""@SUM(A1)`), pvLine);
  }

  // ── Limite di frequenza ──
  console.log("\nLimite di frequenza");
  {
    const calls = [];
    const limiter = (ok) => ({ limit: async ({ key }) => { calls.push(key); return { success: ok }; } });
    const envDeny = { ...makeEnv(), REGISTER_LIMITER: limiter(false), ADMIN_LIMITER: limiter(false) };
    const ip = { "CF-Connecting-IP": "203.0.113.7" };

    let r = await worker.fetch(req("POST", "/", { headers: ip, origin: "https://p4setup.naba.it", body: { users: [user()] } }), envDeny);
    check("form oltre il limite → 429", r.status === 429);
    check("429 del form porta le intestazioni CORS", r.headers.get("Access-Control-Allow-Origin") === "https://p4setup.naba.it");
    check("niente scritto nel KV oltre il limite", envDeny.USERS.store.size === 0);
    check("chiave del limite per IP", calls[0] === "register:203.0.113.7", calls[0]);

    r = await worker.fetch(req("GET", "/export", { headers: { ...ip, ...ADMIN } }), envDeny);
    check("admin oltre il limite → 200 col token giusto", r.status === 200, `status ${r.status}`);
    r = await worker.fetch(req("GET", "/export", { headers: { ...ip, "X-Admin-Token": "sbagliato" } }), envDeny);
    check("admin oltre il limite → 429 col token errato", r.status === 429, `status ${r.status}`);

    // Da una NAT condivisa: i tentativi falliti esauriscono il limite, ma
    // l'operatore col token giusto passa e non consuma il limite.
    const contatore = (max) => {
      const usati = new Map();
      return { usati, limit: async ({ key }) => {
        usati.set(key, (usati.get(key) || 0) + 1);
        return { success: usati.get(key) <= max };
      } };
    };
    const adminLimiter = contatore(3);
    const envNat = { ...makeEnv(), ADMIN_LIMITER: adminLimiter };
    const stati = [];
    for (let i = 0; i < 4; i++) {
      r = await worker.fetch(req("GET", "/export", { headers: { ...ip, "X-Admin-Token": "sbagliato" } }), envNat);
      stati.push(r.status);
    }
    check("tentativi falliti oltre il limite → 429", JSON.stringify(stati) === "[401,401,401,429]", JSON.stringify(stati));
    r = await worker.fetch(req("GET", "/export", { headers: { ...ip, ...ADMIN } }), envNat);
    check("token giusto dalla stessa IP a limite esaurito → 200", r.status === 200, `status ${r.status}`);
    check("il token giusto non consuma il limite", adminLimiter.usati.get("admin:203.0.113.7") === 4,
      String(adminLimiter.usati.get("admin:203.0.113.7")));

    const envOk = { ...makeEnv(), REGISTER_LIMITER: limiter(true), ADMIN_LIMITER: limiter(true) };
    r = await worker.fetch(req("POST", "/", { headers: ip, body: { users: [user()] } }), envOk);
    check("form sotto il limite → 200", r.status === 200);
    r = await worker.fetch(req("GET", "/export", { headers: { ...ip, ...ADMIN } }), envOk);
    check("admin sotto il limite → 200", r.status === 200);
  }

  // ── 7. Patch status ──
  console.log("\n7. PATCH /status");
  {
    const env = makeEnv();
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user(), user({ team: "Beta" }), user({ username: "altro_utente", full_name: "Altro Utente", email: "a.u@naba.it", team: "Alpha" })] },
    }), env);

    let r = await worker.fetch(req("PATCH", "/status", {
      headers: ADMIN,
      body: { updates: [{ username: "mario_rossi", team: "Alpha", status: "created" }] },
    }), env);
    let b = await r.json();
    check("patch con team → 1 record", b.updated === 1, JSON.stringify(b));

    r = await worker.fetch(req("PATCH", "/status", {
      headers: ADMIN,
      body: { updates: [{ username: "mario_rossi", status: "removed" }] },
    }), env);
    b = await r.json();
    check("patch senza team → tutti i record dell'utente", b.updated === 2, JSON.stringify(b));

    r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), env);
    b = await r.json();
    check("altri utenti non toccati",
      b.users.find((u) => u.username === "altro_utente").status === "pending");
    check("metadata aggiornati insieme al valore",
      b.users.filter((u) => u.username === "mario_rossi").every((u) => u.status === "removed"));

    r = await worker.fetch(req("PATCH", "/status", {
      headers: ADMIN, body: { updates: [{ username: "mario_rossi", status: "inventato" }] },
    }), env);
    b = await r.json();
    check("status non valido rifiutato", b.updated === 0 && !b.results[0].ok, JSON.stringify(b));

    r = await worker.fetch(req("PATCH", "/status", {
      headers: ADMIN, body: { updates: [{ username: "non_esiste", status: "created" }] },
    }), env);
    b = await r.json();
    check("utente inesistente segnalato", !b.results[0].ok, JSON.stringify(b));
  }

  // ── 8. Delete e purge ──
  console.log("\n8. DELETE /user e /purge");
  {
    const env = makeEnv();
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user(), user({ team: "Beta" }), user({ username: "altro_utente", full_name: "Altro Utente", email: "a.u@naba.it", team: "Alpha" })] },
    }), env);

    let r = await worker.fetch(req("DELETE", "/user?username=mario_rossi&team=Beta", { headers: ADMIN }), env);
    let b = await r.json();
    check("delete di un singolo record", b.deleted === 1 && env.USERS.store.size === 2, JSON.stringify(b));

    r = await worker.fetch(req("DELETE", "/user?username=mario_rossi", { headers: ADMIN }), env);
    b = await r.json();
    check("delete di tutti i record dell'utente", b.deleted === 1 && env.USERS.store.size === 1, JSON.stringify(b));

    r = await worker.fetch(req("DELETE", "/user?username=non_esiste", { headers: ADMIN }), env);
    check("delete di utente inesistente → 404", r.status === 404);

    r = await worker.fetch(req("DELETE", "/user", { headers: ADMIN }), env);
    check("delete senza username → 400", r.status === 400);

    r = await worker.fetch(req("DELETE", "/purge", { headers: ADMIN }), env);
    check("purge senza conferma → 400", r.status === 400);
    check("purge senza conferma non cancella", env.USERS.store.size === 1);

    r = await worker.fetch(req("DELETE", "/purge?confirm=CONFIRM", { headers: ADMIN }), env);
    b = await r.json();
    check("purge con conferma svuota", b.deleted === 1 && env.USERS.store.size === 0, JSON.stringify(b));
  }

  // ── 9. Normalizzazione ──
  console.log("\n9. Normalizzazione dei campi");
  {
    const env = makeEnv();
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [{
        username: "  Mario_Rossi  ",
        full_name: "  Mario Rossi  ",
        email: "  MARIO.ROSSI@NABA.IT  ",
        team: "  Alpha  ",
        tesista: "YES",
        anno_corso: "7",
        status: "inventato",
        timestamp: "non-una-data",
      }] },
    }), env);

    const r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), env);
    const b = await r.json();
    const u = b.users[0];
    check("spazi rimossi", u.username === "Mario_Rossi" && u.team === "Alpha", JSON.stringify(u));
    check("email in minuscolo", u.email === "mario.rossi@naba.it", u.email);
    check("tesista normalizzato", u.tesista === "yes", u.tesista);
    check("anno_corso fuori range azzerato", u.anno_corso === "", JSON.stringify(u.anno_corso));
    check("status non valido → default", u.status === "pending", u.status);
    check("timestamp non valido → adesso", !Number.isNaN(Date.parse(u.timestamp)), u.timestamp);

    // case-insensitive sulle chiavi
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [{ username: "MARIO_ROSSI", full_name: "Mario Rossi", email: "m@naba.it", team: "ALPHA" }] },
    }), env);
    check("chiavi case-insensitive: nessun doppione", env.USERS.store.size === 1, `${env.USERS.store.size} chiavi`);

    // Un surrogato isolato non si codifica in UTF-8 e fermava il provisioning.
    const lungo = "a".repeat(119) + "😀"; // l'emoji occupa le unità 119 e 120: il taglio a 120 la spezza
    await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user({ username: "nome_lungo", full_name: lungo })] },
    }), env);
    const tagliato = JSON.parse(env.USERS.store.get("user:nome_lungo#alpha").value).full_name;
    check("taglio di un nome lungo senza mezza emoji",
      !/\p{Cs}/u.test(tagliato) && tagliato === "a".repeat(119), JSON.stringify(tagliato.slice(-3)));

    let rs = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "surr_nome", full_name: "Mario \ud800" })] } }), env);
    let bs = await rs.json();
    check("full_name con surrogato isolato → rifiutato",
      rs.status === 400 && bs.results?.[0]?.error === "full_name non valido", JSON.stringify(bs));

    rs = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "surr_mail", email: "m\udc00@naba.it" })] } }), env);
    bs = await rs.json();
    check("email con surrogato isolato → rifiutata",
      rs.status === 400 && bs.results?.[0]?.error === "email non valida", JSON.stringify(bs));
  }

  // ── 10. Paginazione ──
  console.log("\n10. Paginazione oltre una pagina");
  {
    const env = makeEnv();
    const molti = Array.from({ length: 250 }, (_, i) =>
      user({ username: `utente_${String(i).padStart(3, "0")}`, full_name: `Utente ${i}`, email: `u${i}@naba.it`, team: `Team${i % 7}` }));
    for (let i = 0; i < molti.length; i += 100) {
      await worker.fetch(req("POST", "/import", { headers: ADMIN, body: { users: molti.slice(i, i + 100) } }), env);
    }
    let r = await worker.fetch(req("GET", "/export", { headers: ADMIN }), env);
    let b = await r.json();
    check("export di 250 record", b.count === 250, String(b.count));

    r = await worker.fetch(req("DELETE", "/purge?confirm=CONFIRM", { headers: ADMIN }), env);
    b = await r.json();
    check("purge di 250 record", b.deleted === 250 && env.USERS.store.size === 0, JSON.stringify(b));
    check("purge completa → senza truncated", !("truncated" in b), JSON.stringify(b));
  }

  // KV concede 1000 operazioni per richiesta, contate in totale.
  console.log("\n10b. Purge oltre il limite di operazioni KV");
  {
    class KVContato extends MockKV {
      constructor() { super(); this.ops = 0; this.inCorso = 0; this.picco = 0; }
      async list(options) { this.ops++; return super.list(options); }
      async delete(key) {
        this.ops++;
        this.picco = Math.max(this.picco, ++this.inCorso);
        await new Promise((resolve) => setImmediate(resolve));
        this.inCorso--;
        return super.delete(key);
      }
    }
    const env = { ...makeEnv(), USERS: new KVContato() };
    for (let i = 0; i < 1200; i++) await env.USERS.put(`user:utente_${i}#alpha`, "{}");

    let r = await worker.fetch(req("DELETE", "/purge?confirm=CONFIRM", { headers: ADMIN }), env);
    let b = await r.json();
    check("purge di 1200 record → parziale e dichiarata",
      r.status === 200 && b.truncated === true && b.deleted > 0 && b.deleted + env.USERS.store.size === 1200, JSON.stringify(b));
    check("purge entro 1000 operazioni KV", env.USERS.ops <= 1000, String(env.USERS.ops));
    check("purge con al massimo 50 cancellazioni insieme", env.USERS.picco === 50, String(env.USERS.picco));

    r = await worker.fetch(req("DELETE", "/purge?confirm=CONFIRM", { headers: ADMIN }), env);
    b = await r.json();
    check("seconda purge → finisce", !("truncated" in b) && env.USERS.store.size === 0, JSON.stringify(b));

    // Dopo molte cancellazioni KV può dare una pagina vuota che non è l'ultima.
    class KVPaginaVuota extends MockKV {
      async list(options) {
        if (!options.cursor) return { keys: [], list_complete: false, cursor: "0" };
        return super.list(options);
      }
    }
    const envVuota = { ...makeEnv(), USERS: new KVPaginaVuota() };
    await envVuota.USERS.put("user:mario_rossi#alpha", "{}");
    r = await worker.fetch(req("DELETE", "/purge?confirm=CONFIRM", { headers: ADMIN }), envVuota);
    b = await r.json();
    check("purge: una pagina vuota non è la fine", b.deleted === 1 && envVuota.USERS.store.size === 0, JSON.stringify(b));
  }

  // ── 11. Validazione team e username (contratto 3a) ──
  console.log("\n11. Validazione team e username");
  {
    const env = makeEnv();

    let r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "spazio_team", team: "Project Alpha" })] } }), env);
    check("team con spazio → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "trattino_team", team: "-alpha" })] } }), env);
    check("team che inizia con trattino → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "punto_team", team: ".alpha" })] } }), env);
    check("team che inizia con punto → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "team_valido", team: "ProjectAlpha" })] } }), env);
    let b = await r.json();
    check("team senza spazi → accettato", r.status === 200 && b.success, JSON.stringify(b));

    r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "-mario", team: "AltroTeam" })] } }), env);
    check("username che inizia con trattino → 400", r.status === 400, `status ${r.status}`);
  }

  // ── 12. Username con underscore iniziale (record del vecchio form) ──
  // Il vecchio form generava "_wang" per un nome senza lettere latine: quei
  // record esistono e devono restare gestibili da provisioning e cleanup.
  console.log("\n12. Username con underscore iniziale");
  {
    const env = makeEnv();

    let r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "_wang" })] } }), env);
    let b = await r.json();
    check("POST _wang → accettato", r.status === 200 && b.success && env.USERS.store.size === 1, JSON.stringify(b));

    r = await worker.fetch(req("PATCH", "/status", { headers: ADMIN, body: { updates: [{ username: "_wang", status: "created" }] } }), env);
    b = await r.json();
    check("PATCH _wang → aggiornato", b.updated === 1, JSON.stringify(b));

    r = await worker.fetch(req("DELETE", "/user?username=_wang", { headers: ADMIN }), env);
    b = await r.json();
    check("DELETE _wang → cancellato", r.status === 200 && b.deleted === 1, JSON.stringify(b));

    // Il punto iniziale no: nessun form lo ha mai generato, e "..." è il
    // jolly di p4.
    for (const username of [".mario", "..", "..."]) {
      r = await worker.fetch(req("POST", "/", { body: { users: [user({ username })] } }), env);
      check(`POST ${username} → 400`, r.status === 400, `status ${r.status}`);
    }
  }

  // ── 13. Nomi che p4 rifiuta o legge come jolly ──
  // Solo cifre: p4 non li accetta. "...": è il jolly di p4, e nella protezione
  // del team varrebbe per altri depot.
  console.log("\n13. Nomi solo numerici o con '...'");
  {
    const env = makeEnv();
    for (const team of ["2024", "a...", "a...b"]) {
      const r = await worker.fetch(req("POST", "/", { body: { users: [user({ username: "mario_rossi", team })] } }), env);
      check(`team ${team} → 400`, r.status === 400, `status ${r.status}`);
    }
    for (const username of ["12345", "a...b"]) {
      const r = await worker.fetch(req("POST", "/", { body: { users: [user({ username })] } }), env);
      check(`username ${username} → 400`, r.status === 400, `status ${r.status}`);
    }
    const r = await worker.fetch(req("POST", "/", { body: { users: [user({ team: "Team2024.v2" })] } }), env);
    check("team con cifre e punti singoli → accettato", r.status === 200, `status ${r.status}`);
  }

  // ── 14. Lettura del batch sugli endpoint admin ──
  console.log("\n14. Batch su /import e /status");
  {
    const env = makeEnv();
    const utenti = (n) => Array.from({ length: n }, (_, i) => user({ username: `u_${i}` }));

    let r = await worker.fetch(req("POST", "/import", { headers: ADMIN, body: { users: utenti(26) } }), env);
    let b = await r.json();
    check("import oltre il limite pubblico → accettato", r.status === 200 && b.written === 26, JSON.stringify(b).slice(0, 200));

    r = await worker.fetch(req("POST", "/import", { headers: ADMIN, body: { users: utenti(501) } }), env);
    check("import oltre il limite admin → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(req("POST", "/import", { headers: ADMIN, body: { users: [] } }), env);
    check("import vuoto → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(new Request(BASE + "/import", { method: "POST", headers: ADMIN, body: "{non json" }), env);
    check("import non JSON → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(req("PATCH", "/status", { headers: ADMIN, body: [{ username: "u_0", status: "created" }] }), env);
    b = await r.json();
    check("status con array nudo → aggiornato", r.status === 200 && b.updated === 1, JSON.stringify(b));

    const ventisei = Array.from({ length: 26 }, (_, i) => ({ username: `u_${i}`, status: "created" }));
    r = await worker.fetch(req("PATCH", "/status", { headers: ADMIN, body: { updates: ventisei } }), env);
    b = await r.json();
    check("status oltre il limite pubblico → accettato", r.status === 200 && b.updated === 26, JSON.stringify(b).slice(0, 200));

    const molti = Array.from({ length: 501 }, (_, i) => ({ username: `u_${i}`, status: "created" }));
    r = await worker.fetch(req("PATCH", "/status", { headers: ADMIN, body: { updates: molti } }), env);
    check("status oltre il limite admin → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(req("PATCH", "/status", { headers: ADMIN, body: { updates: [] } }), env);
    check("status vuoto → 400", r.status === 400, `status ${r.status}`);

    r = await worker.fetch(new Request(BASE + "/status", { method: "PATCH", headers: ADMIN, body: "{non json" }), env);
    check("status non JSON → 400", r.status === 400, `status ${r.status}`);
  }

  // ── 15. Metadata oltre 1024 byte e scritture fallite ──
  // I limiti dei campi contano unità UTF-16: con caratteri da 3 byte il
  // record nei metadata può superare i 1024 byte di Cloudflare KV.
  console.log("\n15. Metadata troppo grandi e scritture fallite");
  {
    const env = makeEnv();
    const grande = user({ username: "nome_grande", full_name: "中".repeat(120), email: "中".repeat(180) + "@naba.it" });
    const byte = new TextEncoder().encode(JSON.stringify(grande)).length;
    let r = await worker.fetch(req("POST", "/import", { headers: ADMIN, body: { users: [grande] } }), env);
    let b = await r.json();
    check("import: record con caratteri da 3 byte oltre 1024 byte → rifiutato",
      byte > 1024 && b.written === 0 && b.results[0].error === "record troppo grande" && env.USERS.store.size === 0,
      `${byte} byte, ${JSON.stringify(b)}`);

    r = await worker.fetch(req("POST", "/", { body: { users: [grande] } }), env);
    b = await r.json();
    check("POST /: stesso record → 400 e niente nel KV",
      r.status === 400 && b.results[0].error === "record troppo grande" && env.USERS.store.size === 0, JSON.stringify(b));

    const accettabile = user({ username: "nome_lungo", full_name: "中".repeat(120) });
    r = await worker.fetch(req("POST", "/", { body: { users: [accettabile] } }), env);
    check("nome di 120 caratteri da 3 byte con email normale → accettato", r.status === 200, `status ${r.status}`);

    // Un KV che rifiuta la scrittura di una chiave: il lotto va avanti.
    class KVRotto extends MockKV {
      async put(key, value, options) {
        if (key.startsWith("user:rotto#")) throw new Error(`KV PUT failed: ${key}`);
        return super.put(key, value, options);
      }
    }
    const envRotto = { ...makeEnv(), USERS: new KVRotto() };
    r = await worker.fetch(req("POST", "/import", {
      headers: ADMIN,
      body: { users: [user({ username: "primo" }), user({ username: "rotto" }), user({ username: "ultimo" })] },
    }), envRotto);
    b = await r.json();
    check("import: scrittura fallita → quel record rifiutato, gli altri scritti",
      r.status === 200 && b.written === 2 && b.results[1].ok === false && b.results[1].error === "scrittura nel KV fallita"
        && envRotto.USERS.store.has("user:primo#alpha") && envRotto.USERS.store.has("user:ultimo#alpha"),
      JSON.stringify(b));

    // PATCH /status: il record "rotto" c'è già, ma la riscrittura fallisce.
    await MockKV.prototype.put.call(envRotto.USERS, "user:rotto#alpha", JSON.stringify(user({ username: "rotto" })), { metadata: user({ username: "rotto" }) });
    r = await worker.fetch(req("PATCH", "/status", {
      headers: ADMIN,
      body: { updates: [{ username: "primo", status: "created" }, { username: "rotto", status: "created" }, { username: "ultimo", status: "created" }] },
    }), envRotto);
    b = await r.json();
    check("patch: scrittura fallita → quell'utente segnalato, gli altri aggiornati",
      r.status === 200 && b.updated === 2 && b.results[1].ok === false && b.results[1].error === "scrittura nel KV fallita"
        && JSON.parse(envRotto.USERS.store.get("user:ultimo#alpha").value).status === "created",
      JSON.stringify(b));
  }

  // ── 16. Log ed intestazioni ──
  console.log("\n16. Niente dati nei log, nosniff nelle risposte");
  {
    // Un errore del KV può portare nel messaggio la chiave, cioè lo username.
    class KVGuasto extends MockKV {
      async get(key) { throw new TypeError(`KV GET failed: ${key}`); }
    }
    const log = console.log;
    const righe = [];
    let r;
    console.log = (...args) => righe.push(args.join(" "));
    try {
      r = await worker.fetch(req("POST", "/", { body: { users: [user()] } }), { ...makeEnv(), USERS: new KVGuasto() });
    } finally {
      console.log = log;
    }
    check("errore interno → 500", r.status === 500);
    check("il log dice il tipo dell'errore e non lo username",
      righe.length === 1 && righe[0].includes("TypeError") && !righe[0].includes("mario_rossi"), JSON.stringify(righe));

    const nosniff = (res) => res.headers.get("X-Content-Type-Options") === "nosniff";
    check("nosniff sulle risposte JSON", nosniff(r) && nosniff(await worker.fetch(req("GET", "/"), makeEnv())));
    check("nosniff sull'export CSV",
      nosniff(await worker.fetch(req("GET", "/export?format=csv", { headers: ADMIN }), makeEnv())));
  }

  console.log(`\n${"=".repeat(52)}`);
  console.log(`RISULTATO: ${pass} ok, ${fail} falliti`);
  if (fail) {
    console.log("\nFalliti:");
    failures.forEach((f) => console.log("  - " + f));
    process.exit(1);
  }
}

main().catch((e) => { console.error("ERRORE FATALE:", e); process.exit(1); });
