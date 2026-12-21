// Test del form di index.html: lo <script> gira in una sandbox con un DOM
// finto, e si guida il submit con risposte del worker preparate.
// Run with: npm test
import fs from "node:fs";
import vm from "node:vm";

const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const code = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));

// ── DOM finto ─────────────────────────────────────────────────
function fakeEl(extra = {}) {
  const classes = new Set();
  return {
    value: "", checked: false, textContent: "", className: "", disabled: false,
    innerHTML: "", style: {}, previousElementSibling: null, resetCalls: 0,
    handlers: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    addEventListener(type, fn) { this.handlers[type] = fn; },
    setAttribute() {}, getAttribute: () => null, appendChild() {},
    querySelector: () => fakeEl(), querySelectorAll: () => [],
    reset() { this.resetCalls++; },
    ...extra,
  };
}

/**
 * Carica il form. `members`: [nome, cognome, email] dei membri del gruppo.
 * `text`: risposta che non è JSON. `globals`: API del browser in più.
 */
function loadForm({ status = 200, body, text, members = [], globals = {} }) {
  const byId = {};
  const groupButton = fakeEl({ getAttribute: () => "group" });
  // Il quarto valore è il percorso del compagno: '1', '2', '3' o 'tesi'.
  const cards = members.map(([n, c, e, percorso = "1"]) => {
    // Ogni campo ha accanto il suo messaggio d'errore.
    const campo = (value) => fakeEl({ value, nextElementSibling: fakeEl() });
    const inputs = [campo(n), campo(c), campo(e)];
    const select = campo(percorso);
    return fakeEl({
      campi: [...inputs, select],
      querySelectorAll: () => inputs,
      querySelector: (sel) => (sel === "select" ? select : fakeEl()),
    });
  });
  const document = {
    documentElement: { lang: "it" },
    getElementById: (id) => (byId[id] ??= fakeEl()),
    querySelectorAll: (sel) =>
      sel === ".member-card" ? cards :
      sel === "#mode-segmented .seg-btn" ? [groupButton] : [],
    createElement: () => fakeEl(),
  };
  const sent = [];
  const fetch = async (url, opts) => {
    sent.push(JSON.parse(opts.body));
    return { ok: status < 400, status, json: async () => (text === undefined ? body : JSON.parse(text)) };
  };
  const context = { document, window: {}, fetch, console, setTimeout, clearTimeout, ...globals };
  vm.runInNewContext(code, context);
  return { byId, groupButton, sent, cards, document, context };
}

async function submit(form, { nome, cognome, team = "Alfa", group = false, tesista = group, anno = "1" }) {
  const { byId } = form;
  byId.nome.value = nome;
  byId.cognome.value = cognome;
  byId.email.value = "studente@studenti.naba.it";
  byId.team.value = team;
  if (tesista) byId.tesista.checked = true;
  else byId.anno_corso.value = anno;
  if (group) form.groupButton.handlers.click();
  await byId.regForm.handlers.submit({ preventDefault() {} });
}

// ── Runner ────────────────────────────────────────────────────
let pass = 0, fail = 0;
const failures = [];

function check(label, cond, detail = "") {
  if (cond) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; failures.push(label); console.log(`  FAIL ${label}${detail ? " — " + detail : ""}`); }
}

const allStored = { success: true, results: [{ username: "x", ok: true }] };

async function main() {
  // ── 1. Username inviato ──
  console.log("\n1. Username inviato");
  {
    const form = loadForm({ body: allStored });
    await submit(form, { nome: "李", cognome: "Wang" });
    const u = form.sent[0].users[0].username;
    check("nome senza lettere latine → come l'anteprima, senza '_' iniziale", u === "wang", u);
  }
  {
    const form = loadForm({ body: allStored });
    await submit(form, { nome: "Mario", cognome: "Rossi" });
    const u = form.sent[0].users[0].username;
    check("nome e cognome latini → nome_cognome", u === "mario_rossi", u);
    check("tutti registrati → successo e form svuotato",
      form.byId.statusMsg.className === "status-message success" && form.byId.regForm.resetCalls === 1,
      form.byId.statusMsg.className);
  }

  // ── 2. Membri rifiutati ──
  console.log("\n2. Membri rifiutati");
  {
    const body = {
      success: true,
      results: [
        { username: "mario_rossi", ok: true },
        { username: "anna_ivanova", ok: false, error: "email non valida" },
      ],
    };
    const form = loadForm({ body, members: [["Anna", "Ivanova", "anna@studenti.naba.it"]] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true });
    const text = form.byId.statusText.textContent;
    check("un membro rifiutato → errore, non successo",
      form.byId.statusMsg.className === "status-message error", form.byId.statusMsg.className);
    check("il messaggio nomina il membro e il motivo",
      text.includes("Anna Ivanova (email non valida)"), text);
    check("il form resta compilato", form.byId.regForm.resetCalls === 0);
    check("il bottone torna attivo", form.byId.submitBtn.disabled === false);
  }
  {
    // Nessuno accettato: il worker risponde 400, con un risultato per utente.
    const body = {
      success: false, error: "email non valida",
      results: [
        { username: "mario_rossi", ok: false, error: "email non valida" },
        { username: "anna_ivanova", ok: false, error: "email non valida" },
      ],
    };
    const form = loadForm({ status: 400, body, members: [["Anna", "Ivanova", "anna@studenti.naba.it"]] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true });
    const text = form.byId.statusText.textContent;
    check("400 senza nessun accettato → nomina i rifiutati",
      text.includes("Anna Ivanova (email non valida)"), text);
  }
  {
    const body = {
      success: true,
      results: [
        { username: "mario_rossi", ok: true },
        { username: "", ok: false, error: "username non valido" },
      ],
    };
    const form = loadForm({ body, members: [["Anna $'", "Иванова", "anna@studenti.naba.it"]] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true });
    const text = form.byId.statusText.textContent;
    check("un nome con $' compare com'è", text.includes("Anna $' Иванова"), text);
  }

  {
    // Un nome senza lettere latine dà uno username vuoto: il form lo ferma
    // prima di inviare, invece di registrare solo metà del gruppo.
    const form = loadForm({ body: allStored, members: [["Анна", "Иванова", "anna@studenti.naba.it"]] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true });
    const text = form.byId.statusText.textContent;
    check("membro con nome non latino → fermato nel form, niente invio", form.sent.length === 0,
      `inviati ${form.sent.length}`);
    check("il messaggio nomina il membro e chiede i caratteri latini",
      text.includes("Анна Иванова") && text.includes("caratteri latini"), text);
  }

  {
    // Il worker tronca lo username a 64 caratteri prima di validarlo: un
    // nome lungo non va fermato dal form.
    const form = loadForm({ body: allStored });
    await submit(form, {
      nome: "Maria Guadalupe Fernanda Josefina Antonia",
      cognome: "de los Santos Rodriguez y Garcia Lopez",
    });
    check("nome oltre 64 caratteri → inviato come fa il worker", form.sent.length === 1,
      form.byId.statusText.textContent);
  }

  // ── 3. Nome del team ──
  console.log("\n3. Nome del team");
  for (const team of ["2024", "a...b", "Project Alpha"]) {
    const form = loadForm({ body: allStored });
    await submit(form, { nome: "Mario", cognome: "Rossi", team });
    check(`team "${team}" → fermato nel form, niente invio`,
      form.sent.length === 0 && form.byId["team-error"].classList.contains("visible"),
      `inviati ${form.sent.length}`);
  }
  {
    const form = loadForm({ body: allStored });
    await submit(form, { nome: "Mario", cognome: "Rossi", team: "Team2024.v2" });
    check("team con cifre e punti singoli → inviato", form.sent.length === 1);
  }

  // ── 4. Iscrizione di gruppo ──
  console.log("\n4. Iscrizione di gruppo");
  {
    const form = loadForm({ body: allStored, members: [["Anna", "Bianchi", "anna@studenti.naba.it", "2"]] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true, tesista: false, anno: "2" });
    const users = form.sent[0]?.users || [];
    check("gruppo non tesista → inviati chi compila e il compagno", users.length === 2, `inviati ${users.length}`);
    check("il compagno del 2° anno → tesista 'no', anno '2'",
      users[1]?.tesista === "no" && users[1]?.anno_corso === "2" && users[1]?.username === "anna_bianchi",
      JSON.stringify(users[1]));
  }
  {
    // Percorsi misti: ognuno ha il suo, non quello di chi compila.
    const form = loadForm({ body: allStored, members: [
      ["Anna", "Bianchi", "anna@studenti.naba.it", "tesi"],
      ["Luca", "Verdi", "luca@studenti.naba.it", "3"],
    ] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true, tesista: false, anno: "1" });
    const [me, anna, luca] = form.sent[0]?.users || [];
    check("chi compila resta al 1° anno", me?.tesista === "no" && me?.anno_corso === "1", JSON.stringify(me));
    check("compagna in tesi → tesista 'yes', nessun anno",
      anna?.tesista === "yes" && anna?.anno_corso === "", JSON.stringify(anna));
    check("compagno del 3° anno → anno '3'", luca?.tesista === "no" && luca?.anno_corso === "3", JSON.stringify(luca));
  }
  {
    const form = loadForm({ body: allStored, members: [["Anna", "Bianchi", "anna@studenti.naba.it", ""]] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true, tesista: false });
    check("compagno senza anno né tesi → fermato nel form", form.sent.length === 0);
  }
  {
    // Il worker salverebbe solo il primo e darebbe il secondo per già registrato.
    const form = loadForm({ body: allStored, members: [["mario", "ROSSI", "altro@studenti.naba.it"]] });
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true, tesista: false });
    const text = form.byId.statusText.textContent;
    check("due persone con lo stesso username → fermato nel form", form.sent.length === 0, `inviati ${form.sent.length}`);
    check("il messaggio nomina lo username doppio", text.includes("mario_rossi") && text.includes("più volte"), text);
  }
  {
    const form = loadForm({ body: allStored });
    await submit(form, { nome: "josé maría", cognome: "müller-d'angelo" });
    const fn = form.sent[0]?.users?.[0]?.full_name;
    check("maiuscole corrette con accenti, trattino e apostrofo", fn === "José María Müller-D'Angelo", fn);
  }
  {
    // Iscrizione singola: le schede dei compagni rimaste nel DOM non contano.
    const form = loadForm({ body: allStored, members: [["Anna", "Bianchi", "anna@studenti.naba.it"]] });
    await submit(form, { nome: "Mario", cognome: "Rossi" });
    check("modulo singolo → inviato solo chi compila", form.sent[0]?.users?.length === 1);
  }
  {
    const form = loadForm({ body: allStored });
    await submit(form, { nome: "Mario", cognome: "Rossi", tesista: false, anno: "" });
    check("non tesista senza anno → fermato nel form", form.sent.length === 0);
  }

  // ── 5. Risposte che non sono del worker ──
  console.log("\n5. Errori di rete");
  {
    const form = loadForm({ status: 502, text: "<html>Bad gateway</html>" });
    await submit(form, { nome: "Mario", cognome: "Rossi" });
    const text = form.byId.statusText.textContent;
    check("502 in HTML → il messaggio dice HTTP 502", text.includes("HTTP 502") && !text.includes("JSON"), text);
    check("502 in HTML → form compilato e bottone attivo",
      form.byId.regForm.resetCalls === 0 && form.byId.submitBtn.disabled === false);
  }
  {
    const form = loadForm({ status: 200, text: "<html>portale wifi</html>" });
    await submit(form, { nome: "Mario", cognome: "Rossi" });
    check("200 che non è JSON → errore, non successo",
      form.byId.statusMsg.className === "status-message error", form.byId.statusMsg.className);
  }
  {
    // Un 502 di Cloudflare non ha le intestazioni CORS: il browser lo dà come errore di rete.
    const form = loadForm({ globals: { fetch: async () => { throw new TypeError("Failed to fetch"); } } });
    await submit(form, { nome: "Mario", cognome: "Rossi" });
    const text = form.byId.statusText.textContent;
    check("errore di rete → messaggio leggibile", text.includes("server non raggiungibile") && !text.includes("fetch"), text);
  }
  {
    // Il server non risponde: il tempo scade (qui subito) e la richiesta si annulla.
    const attese = [];
    const form = loadForm({ globals: {
      AbortController,
      setTimeout: (fn, ms) => { attese.push(ms); return setTimeout(fn, 0); },
      fetch: (url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    } });
    await submit(form, { nome: "Mario", cognome: "Rossi" });
    const text = form.byId.statusText.textContent;
    check("server muto → dopo 20 secondi un messaggio leggibile",
      attese.includes(20000) && text.includes("il server non risponde"), `${attese} ${text}`);
    check("server muto → il bottone torna attivo", form.byId.submitBtn.disabled === false);
  }

  // ── 6. Errori accanto ai campi dei compagni ──
  console.log("\n6. Errori dei compagni");
  {
    const form = loadForm({ body: allStored, members: [["", "Bianchi", "non-valida", ""], ["Luca", "Verdi", "luca@studenti.naba.it", "3"]] });
    let scorso = 0;
    const primo = fakeEl({ scrollIntoView: () => scorso++ });
    form.byId.regForm.querySelector = (sel) => (sel === ".error-msg.visible" ? primo : null);
    await submit(form, { nome: "Mario", cognome: "Rossi", group: true, tesista: false });
    const stato = (card) => card.campi.map((c) =>
      c.classList.contains("error") && c.nextElementSibling.classList.contains("visible"));
    check("messaggio solo accanto ai campi sbagliati",
      JSON.stringify(form.cards.map(stato)) === "[[true,false,true,true],[false,false,false,false]]",
      JSON.stringify(form.cards.map(stato)));
    check("la pagina scorre al primo errore", scorso === 1 && form.sent.length === 0, String(scorso));
  }

  // ── 7. Lingua ──
  console.log("\n7. Lingua");
  {
    const memoria = (iniziale) => {
      const dati = new Map(iniziale);
      return { dati, getItem: (k) => dati.get(k) ?? null, setItem: (k, v) => dati.set(k, v) };
    };
    const lingua = (globals) => loadForm({ body: allStored, globals }).document.documentElement.lang;
    check("browser in inglese → inglese", lingua({ navigator: { language: "en-US" }, localStorage: memoria() }) === "en");
    check("browser in un'altra lingua → italiano", lingua({ navigator: { language: "fr" }, localStorage: memoria() }) === "it");
    check("la scelta salvata vince sul browser",
      lingua({ navigator: { language: "en-US" }, localStorage: memoria([["lang", "it"]]) }) === "it");
    check("valore salvato sconosciuto → ignorato",
      lingua({ navigator: { language: "it" }, localStorage: memoria([["lang", "constructor"]]) }) === "it");
    const bloccata = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("SecurityError"); } };
    check("localStorage bloccato → il form funziona", lingua({ navigator: { language: "en" }, localStorage: bloccata }) === "en");

    const localStorage = memoria();
    const form = loadForm({ body: allStored, globals: { navigator: { language: "en" }, localStorage } });
    check("la lingua rilevata non si salva", localStorage.dati.size === 0);
    form.context.setLang("it");
    check("la lingua scelta si salva", localStorage.dati.get("lang") === "it");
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
