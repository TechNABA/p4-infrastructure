#!/usr/bin/env python3
"""
perforce_provision.py

Scarica gli utenti dal Worker Cloudflare e, per ognuno con status 'pending':
  1. Prepara il team, una volta sola: protezione write del gruppo sul depot,
     poi gruppo e depot locale (col nome del team) se non esistono; un depot
     appena creato riceve il .p4ignore standard di Unreal. Un gruppo
     o un depot già esistente senza quella protezione, come 'depot', non è di
     questo flusso: il team viene rifiutato e i suoi record vanno in 'error'
  2. Crea l'utente Perforce
  3. Aggiunge l'utente al gruppo
  4. Aggiorna lo status a 'created' sul Worker

Token admin, server, utente e password Perforce vengono chiesti in sequenza a
ogni esecuzione, e non sono salvati da nessuna parte. L'indirizzo del server
cambia con la rete da cui si lavora: dalla VLAN del virtual studio va indicato
per IP.

Uso:
    python perforce_provision.py                            # provisioning
    python perforce_provision.py --dry-run                  # anteprima
    python perforce_provision.py --export-xlsx utenti.xlsx  # XLSX in locale
    python perforce_provision.py --retry-errors             # riprova anche gli 'error'

La password iniziale degli account studente si digita a runtime insieme alle
altre credenziali: da riga di comando resterebbe leggibile negli argomenti del
processo e nella cronologia della shell.
"""

import argparse
import getpass
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import naba_store
import p4_common as p4c
from naba_store import StoreError
from p4_common import P4Error


# ══════════════════════════════════════════════════════════════
# CONFIGURAZIONE
# ══════════════════════════════════════════════════════════════
# Server, utente e password vengono chiesti a ogni esecuzione: nel codice non
# resta né l'indirizzo del server né un account, e la repo è pubblica. Serve
# anche perché dalla VLAN del virtual studio il server si raggiunge solo per IP.
#
# La connessione viene creata in main() e usata dalle funzioni qui sotto.
P4 = None

# Il .p4ignore che ogni depot di team riceve alla creazione: è lo stesso già
# presente nei depot esistenti (modello Unreal). Funziona solo sui client con
# P4IGNORE=.p4ignore impostato.
P4IGNORE = """\
# Ignore project files in the root
*.sln
!*\\*.sln
.vs
*.suo
*.opensdf
*.sdf
*.pdb
*-Debug.dll
*.xcodeproj
.\\Makefile
.\\CMakeLists.txt
.\\.ue4dependencies

ipch\\*

# Derived data cache should never be checked in
Engine\\DerivedDataCache\\*

# Engine intermediates
Engine\\Intermediate\\*
Engine\\Plugins\\*\\Intermediate\\*

# Intermediate folders created for various C# programs
Engine\\Source\\Programs\\*\\obj\\*

# Saved folders for programs should not be checked in
Engine\\Programs\\*\\Saved\\*
Engine\\Programs\\UnrealBuildTool\\*

# Intermediate folders for programs should not be checked in
Engine\\Programs\\*\\Intermediate\\*

# Ignore any saved local files
Engine\\Saved\\*

# Ignore any build receipts
Engine\\Build\\Receipts\\*

# Ignore Unix backup files
*~

# Ignore Mac desktop services store files
.DS_Store

# Ignore crash reports
crashinfo--*

# Ignore linux project files
*.user
*.pro
*.pri
*.kdev4

# Ignore project-specific files
*\\Binaries\\*.pdb
*\\Binaries\\*-Shipping.*
*\\Build\\Receipts\\*
*\\DerivedDataCache\\*
*\\Intermediate\\*
*\\Saved\\*
*\\*.sln

# Cartelle generate alla radice del progetto: le regole *\\X\\* sopra
# valgono solo un livello piu in basso (es. Plugins\\P\\Intermediate)
DerivedDataCache\\*
Intermediate\\*
Saved\\*
Binaries\\*.pdb
Binaries\\*-Shipping.*
"""
# ══════════════════════════════════════════════════════════════


# ── helper p4 ───────────────────────────────────────────────────
def list_groups() -> list[str] | None:
    """I gruppi del server, None se l'elenco non si legge."""
    result = P4.run("groups")
    if result.returncode != 0:
        print(f"    [ERRORE] Elenco dei gruppi non leggibile: {result.stderr.strip()}")
        return None
    return result.stdout.split()


def list_depots() -> list[str] | None:
    """I depot del server, None se l'elenco non si legge."""
    result = P4.run("depots")
    if result.returncode != 0:
        print(f"    [ERRORE] Elenco dei depot non leggibile: {result.stderr.strip()}")
        return None
    return [parts[1] for parts in (line.split() for line in result.stdout.split("\n"))
            if len(parts) >= 2 and parts[0] == "Depot"]


def find_name(names: list[str], name: str) -> str | None:
    """Il nome come lo scrive il server, senza distinguere maiuscole."""
    return next((n for n in names if n.lower() == name.lower()), None)


# Le due verifiche non distinguono maiuscole: su un server case-insensitive un
# "group -i" per "projectalpha" sovrascriverebbe ProjectAlpha svuotandolo, e
# "DEPOT" è il depot di default. None se l'elenco non si legge: chi chiama non
# deve scambiarlo né per "esiste" né per "non esiste".
def p4_group_exists(group_name: str) -> bool | None:
    groups = list_groups()
    return None if groups is None else find_name(groups, group_name) is not None


def p4_depot_exists(depot_name: str) -> bool | None:
    depots = list_depots()
    return None if depots is None else find_name(depots, depot_name) is not None


def canonical_team(team: str, known=()) -> str:
    """
    Il nome del team come lo conosce già il server, o come è già stato scelto
    in questo giro (`known`). Gli studenti scrivono lo stesso team in modi
    diversi: così finiscono tutti nello stesso gruppo. La grafia esatta vince,
    perché su un server case-sensitive "staff" e "Staff" sono due gruppi diversi.
    """
    names = [*(list_groups() or []), *(list_depots() or []), *known]
    if team in names:
        return team
    return find_name(names, team) or team


def create_user(username: str, full_name: str, email: str, password: str = None,
                dry_run: bool = False) -> tuple[str | None, bool]:
    """
    (nome dell'account sul server, True se l'ha creato questa chiamata). Il
    nome è None se l'account non c'è e non si è potuto creare.
    """
    try:
        existing = p4c.find_user(P4, username)
    except P4Error as e:
        print(f"    [ERRORE] Utente '{username}' non verificato: {e}")
        return None, False
    if existing:
        print(f"    [skip] Utente '{existing}' già esistente")
        return existing, False

    # Nome ed email arrivano dal form pubblico: tab e a capo spezzerebbero lo
    # spec e permetterebbero di iniettare campi che non abbiamo scritto noi.
    spec = (
        f"User:\t{username}\n"
        f"Email:\t{p4c.clean_spec_value(email)}\n"
        f"FullName:\t{p4c.clean_spec_value(full_name)}\n"
    )

    if dry_run:
        print(f"    [dry-run] Creerebbe l'utente '{username}'")
        return username, True

    result = P4.run("user", "-f", "-i", stdin_text=spec)
    if result.returncode != 0:
        print(f"    [ERRORE] Creazione utente '{username}' fallita: {result.stderr.strip()}")
        return None, False

    print(f"    [creato] Utente '{username}'")

    if password:
        result = P4.run("passwd", username, stdin_text=f"{password}\n{password}\n")
        if result.returncode == 0:
            print(f"    [password] Impostata per '{username}'")
        else:
            print(f"    [ATTENZIONE] Password non impostata per '{username}': {result.stderr.strip()}")

    return username, True


def create_group(group_name: str, dry_run: bool = False) -> bool:
    exists = p4_group_exists(group_name)
    if exists is None:
        return False
    if exists:
        print(f"    [skip] Gruppo '{group_name}' già esistente")
        return True

    spec = (
        f"Group:\t{group_name}\n"
        f"MaxResults:\tunset\n"
        f"MaxScanRows:\tunset\n"
        f"MaxLockTime:\tunset\n"
        f"Timeout:\t43200\n"
        f"Users:\n"
    )

    if dry_run:
        print(f"    [dry-run] Creerebbe il gruppo '{group_name}'")
        return True

    result = P4.run("group", "-i", stdin_text=spec)
    if result.returncode != 0:
        print(f"    [ERRORE] Creazione gruppo '{group_name}' fallita: {result.stderr.strip()}")
        return False

    print(f"    [creato] Gruppo '{group_name}'")
    return True


def add_user_to_group(username: str, group_name: str, dry_run: bool = False) -> bool:
    result = P4.run("group", "-o", group_name)
    if result.returncode != 0:
        print(f"    [ERRORE] Gruppo '{group_name}' non leggibile: {result.stderr.strip()}")
        return False

    new_spec, already_there = p4c.add_user_to_group_spec(result.stdout, username)

    if already_there:
        print(f"    [skip] Utente '{username}' già nel gruppo '{group_name}'")
        return True

    if dry_run:
        print(f"    [dry-run] Aggiungerebbe '{username}' al gruppo '{group_name}'")
        return True

    result = P4.run("group", "-i", stdin_text=new_spec)
    if result.returncode != 0:
        print(f"    [ERRORE] '{username}' non aggiunto al gruppo '{group_name}': {result.stderr.strip()}")
        return False

    print(f"    [aggiunto] '{username}' → gruppo '{group_name}'")
    return True


def create_depot(depot_name: str, dry_run: bool = False) -> bool:
    exists = p4_depot_exists(depot_name)
    if exists is None:
        return False
    if exists:
        print(f"    [skip] Depot '{depot_name}' già esistente")
        return True

    spec = (
        f"Depot:\t{depot_name}\n"
        f"Type:\tlocal\n"
        f"Map:\t{depot_name}/...\n"
    )

    if dry_run:
        print(f"    [dry-run] Creerebbe il depot '{depot_name}'")
        return True

    result = P4.run("depot", "-i", stdin_text=spec)
    if result.returncode != 0:
        print(f"    [ERRORE] Creazione depot '{depot_name}' fallita: {result.stderr.strip()}")
        return False

    print(f"    [creato] Depot '//{depot_name}/...'")
    add_p4ignore(depot_name)
    return True


def add_p4ignore(depot_name: str) -> bool:
    """
    Sottomette //<depot>/.p4ignore da un workspace temporaneo, poi lo cancella.
    Un errore non ferma il provisioning: il depot funziona anche senza, e il
    file si aggiunge a mano.
    """
    # Nome diverso ogni volta: due provisioning insieme non si toccano il workspace.
    ws = f"{P4.user}_provision_p4ignore_{secrets.token_hex(4)}"
    root = Path(tempfile.mkdtemp(prefix="p4ignore_"))
    spec = (
        f"Client:\t{ws}\n"
        f"Owner:\t{P4.user}\n"
        f"Root:\t{root}\n"
        f"Options:\tallwrite noclobber nocompress unlocked nomodtime normdir\n"
        f"LineEnd:\tlocal\n"
        f"View:\n"
        f"\t//{depot_name}/.p4ignore //{ws}/.p4ignore\n"
    )
    try:
        (root / ".p4ignore").write_text(P4IGNORE, encoding="utf-8")
        steps = [
            (("client", "-i"), spec),
            (("-c", ws, "add", "-t", "text", str(root / ".p4ignore")), None),
            (("-c", ws, "submit", "-d", f"Aggiunto .p4ignore al depot {depot_name}"), None),
        ]
        for args, stdin_text in steps:
            result = P4.run(*args, stdin_text=stdin_text)
            if result.returncode != 0:
                print(f"    [ATTENZIONE] .p4ignore non aggiunto a '//{depot_name}/': "
                      f"{result.stderr.strip()}")
                P4.run("-c", ws, "revert", f"//{ws}/...")
                return False
        print(f"    [p4ignore] //{depot_name}/.p4ignore")
        return True
    finally:
        P4.run("client", "-d", ws)
        shutil.rmtree(root, ignore_errors=True)


def add_protection(group_name: str, depot_name: str, protect_spec: str,
                   dry_run: bool = False) -> bool:
    """Aggiunge la riga allo spec letto da setup_team, che ha già verificato che manchi."""
    prot_line = f"\twrite group {group_name} * //{depot_name}/..."

    if dry_run:
        print(f"    [dry-run] Aggiungerebbe write: gruppo '{group_name}' → '//{depot_name}/...'")
        return True

    new_spec = protect_spec.rstrip() + "\n" + prot_line + "\n"

    result = P4.run("protect", "-i", stdin_text=new_spec)
    if result.returncode != 0:
        print(f"    [ERRORE] Aggiornamento protezioni fallito: {result.stderr.strip()}")
        return False

    print(f"    [protect] write group:{group_name} → //{depot_name}/...")
    return True


def has_team_protection(protect_spec: str, team: str) -> bool:
    """
    La riga 'write group <team> * //<team>/...', esattamente così: su un
    server case-sensitive la riga di "staff" non dice niente del gruppo "Staff".
    """
    wanted = f"write group {team} * //{team}/..."
    return any(line.strip() == wanted for line in protect_spec.split("\n"))


def setup_team(team: str, dry_run: bool = False) -> bool:
    """
    Protezione, gruppo e depot del team, in quest'ordine.

    La riga di protezione è il segno che il team è di questo flusso, e si
    scrive per prima: un giro interrotto a metà si riprende rilanciando. Un
    gruppo o un depot che esiste già senza quella riga non è nostro (es.
    'depot', il depot di default, o un gruppo di amministratori): il team
    viene rifiutato, perché altrimenti chi lo sceglie otterrebbe la scrittura
    su un depot altrui o i permessi di un gruppo altrui.
    """
    result = P4.run("protect", "-o")
    if result.returncode != 0:
        print(f"    [ERRORE] Protezioni non leggibili: {result.stderr.strip()}")
        return False

    if not has_team_protection(result.stdout, team):
        group_exists, depot_exists = p4_group_exists(team), p4_depot_exists(team)
        if group_exists is None or depot_exists is None:
            return False  # elenco non leggibile: l'errore l'ha già stampato list_*
        taken = [what for what, exists in (("gruppo", group_exists),
                                           ("depot", depot_exists)) if exists]
        if taken:
            print(f"    [ERRORE] Team '{team}': {' e '.join(taken)} già esistente e non creato "
                  f"da questo flusso (manca 'write group {team} * //{team}/...'). Team non "
                  f"configurato: se deve lavorarci davvero, aggiungi la riga a mano e rilancia "
                  f"con --retry-errors")
            return False
        if not add_protection(team, team, result.stdout, dry_run):
            return False

    group_ok = create_group(team, dry_run)
    depot_ok = create_depot(team, dry_run)
    return group_ok and depot_ok


def confirm_join(username: str, team: str, dry_run: bool = False) -> bool:
    """
    Chiede conferma prima di aggiungere un utente a un team che esisteva già
    (gruppo o depot) o che non si è potuto verificare: nessuno ha verificato
    che il richiedente ne faccia parte. In dry-run avvisa soltanto, come ogni
    altra scrittura.
    """
    if dry_run:
        print(f"    [dry-run] Team '{team}' già esistente: chiederebbe conferma per '{username}'")
        return True
    answer = input(f"    Il team '{team}' esiste già o non è verificabile: "
                   f"aggiungere '{username}'? [s/N] ")
    return answer.strip().lower() in ("s", "si", "sì", "y", "yes")


def confirm_existing_account(p4_name: str, team: str, dry_run: bool = False) -> bool:
    """
    Chiede conferma prima di mettere in un team un account che c'era già sul
    server e che questo giro non ha creato: un account di servizio o fatto a
    mano non ha record nel KV, e chiunque può registrarsi col suo nome dal form
    pubblico. L'email del record non prova niente: la scrive chi si registra.
    """
    if dry_run:
        print(f"    [dry-run] Account '{p4_name}' già esistente: chiederebbe conferma")
        return True
    answer = input(f"    L'account '{p4_name}' esisteva già sul server e NON è stato creato "
                   f"da questo giro: aggiungerlo al team '{team}'? [s/N] ")
    return answer.strip().lower() in ("s", "si", "sì", "y", "yes")


def confirm_provisioning(pending: list[dict], dry_run: bool = False) -> bool:
    """
    Chiede conferma una volta, prima di ogni scrittura, mostrando quanti
    record e quanti team arrivano al server: il form è anonimo e chiunque
    può riempire il KV di record pending. In dry-run avvisa soltanto.
    """
    teams = {r.get("team", "").strip() for r in pending}
    if dry_run:
        print(f"[dry-run] Chiederebbe conferma per {len(pending)} record in {len(teams)} team")
        return True
    answer = input(f"Procedere con {len(pending)} record in {len(teams)} team "
                   f"(nomi come scritti nel KV)? [s/N] ")
    return answer.strip().lower() in ("s", "si", "sì", "y", "yes")


def export_xlsx(rows: list[dict], path: Path) -> None:
    """Scrive l'XLSX in locale. Il file contiene dati personali."""
    try:
        from xlsx_export import write_xlsx
    except ImportError as e:
        print(f"\n[ATTENZIONE] Export XLSX non disponibile: {e}")
        print("Serve openpyxl: pip install -r requirements.txt")
        return

    write_xlsx(rows, path)
    print(f"\nXLSX scritto: {path} ({len(rows)} utenti)")
    print("Contiene dati personali: non committarlo.")


def ask_initial_password() -> str | None:
    """Chiede la password iniziale con conferma: non viene mai mostrata né
    inviata allo studente dallo script, quindi un errore di battitura
    resterebbe silenzioso senza una seconda lettura."""
    password = getpass.getpass(
        "Password iniziale per i nuovi utenti (Invio per non impostarla): "
    )
    if not password:
        return None

    confirm = getpass.getpass("Ripeti la password: ")
    if confirm != password:
        print("ERRORE: le due password non coincidono.")
        sys.exit(1)

    return password


# ── Main ────────────────────────────────────────────────────────
def main():
    parser = argparse.ArgumentParser(
        description="Provisioning utenti Perforce dai dati sul Worker Cloudflare",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Server, utente e password Perforce vengono chiesti all'avvio, in quest'ordine.
Anche la password iniziale degli studenti si digita a runtime: da riga di
comando resterebbe leggibile negli argomenti del processo e nella cronologia
della shell.

Esempi:
  python perforce_provision.py --dry-run
  python perforce_provision.py
  python perforce_provision.py --export-xlsx ~/Desktop/utenti.xlsx
  python perforce_provision.py --retry-errors
        """,
    )
    parser.add_argument("--dry-run", action="store_true", help="Anteprima senza modifiche")
    parser.add_argument("--retry-errors", action="store_true",
                        help="Riprova anche i record in 'error' (es. dopo aver sistemato un team rifiutato)")
    parser.add_argument("--export-xlsx", type=Path, default=None,
                        help="Genera l'XLSX degli utenti in locale a fine esecuzione")
    args = parser.parse_args()

    # ── Dati dal Worker ──
    print(f"Worker: {naba_store.worker_url()}")
    admin_token = naba_store.get_admin_token()

    try:
        rows = naba_store.fetch_users(admin_token)
    except StoreError as e:
        print(f"ERRORE: {e}")
        sys.exit(1)

    print(f"Scaricati {len(rows)} record dal KV")

    # ── Server, utente, password Perforce ──
    global P4
    print()
    P4 = p4c.ask_p4_connection()

    # Password iniziale degli account studente: chiesta qui, mai da riga di
    # comando, dove sarebbe leggibile da chiunque altro usi la macchina.
    initial_password = ask_initial_password()

    print(f"Connessione a {P4.port}...")
    result = p4c.connect(P4)
    if result.returncode != 0:
        print("ERRORE: connessione al server Perforce fallita.")
        print(f"  Server: {P4.port}")
        print(f"  Utente: {P4.user}")
        print(f"  Errore: {result.stderr.strip()}")
        print()
        print("Verifica che:")
        print("  1. il client p4 sia installato e nel PATH")
        print("  2. il server sia raggiungibile dalla rete")
        print("  3. la password sia corretta")
        sys.exit(1)

    print("Connesso al server Perforce")
    for line in result.stdout.split("\n"):
        if any(k in line for k in ["Server address", "User name", "Server version"]):
            print(f"  {line.strip()}")

    if args.dry_run:
        print("\n*** DRY RUN — nessuna modifica verrà applicata ***\n")

    # Con --retry-errors ripassano anche i record in 'error': è il modo di
    # riprendere un team rifiutato o fallito dopo averlo sistemato.
    to_process = {"pending", "error"} if args.retry_errors else {"pending"}
    pending = [r for r in rows if r.get("status", "").strip().lower() in to_process]

    if not pending:
        print("\nNessun utente pending da processare.")
        if args.export_xlsx:
            export_xlsx(rows, args.export_xlsx)
        return

    print(f"\n{len(pending)} utente/i da processare:\n")

    if not confirm_provisioning(pending, args.dry_run):
        print("Annullato: nessuna modifica su Perforce né sul Worker.")
        return

    # Le varianti di maiuscole scritte dagli studenti finiscono sullo stesso
    # nome anche in dry-run e quando il gruppo non esiste ancora: canonical_team
    # conosce anche i nomi già scelti in questo giro. Rifiuti e cache vanno per
    # nome risolto, non per minuscole: su un server case-sensitive "Staff" e
    # "staff" sono due team diversi e l'uno non deve decidere per l'altro.
    resolved = {}         # team come scritto nel record → nome usato su Perforce
    failed_teams = set()  # nomi (già risolti) dei team rifiutati o non configurati
    existing_teams = {}   # nome risolto → gruppo o depot c'era già prima di questo giro
    status_updates = []
    success_count = 0
    error_count = 0

    for user in pending:
        full_name = user["full_name"].strip()
        email = user["email"].strip()

        # Username e team finiscono in comandi p4 e negli spec: un valore che
        # non passa la validazione non arriva mai al server, il record va in
        # 'error' e il giro prosegue con gli altri.
        try:
            username = p4c.check_p4_name(user["username"], "username")
            team = p4c.check_p4_name(user["team"], "team")
        except P4Error as e:
            bad_username = user.get("username", "").strip()
            print(f"{'─' * 50}")
            print(f"Elaborazione: {bad_username!r}")
            print(f"    [ERRORE] Record scartato: {e}")
            user["status"] = "error"
            status_updates.append({
                "username": bad_username,
                "team": user.get("team", "").strip(),
                "status": "error",
            })
            error_count += 1
            continue

        print(f"{'─' * 50}")
        # Nome completo ed email non vanno a schermo: restano solo nel record.
        print(f"Elaborazione: {username}")
        print(f"  Team: {team} | Tesista: {user.get('tesista', 'no')} | Anno: {user.get('anno_corso', '') or '—'}")

        # Nome ed email vanno nello spec dell'utente: un surrogato UTF-16 isolato
        # (il Worker li accettava) non si codifica e fermerebbe il giro prima di
        # aggiornare gli status degli altri. Si controlla prima di toccare il team.
        try:
            full_name.encode("utf-8")
            email.encode("utf-8")
        except UnicodeEncodeError:
            print(f"    [saltato] '{username}': nome completo o email con caratteri non validi, "
                  f"record lasciato pending: correggilo o cancellalo nel KV")
            continue

        # L'account con cui si è connessi è già sul server e non è di uno
        # studente: niente team, niente gruppi. Il confronto ignora le
        # maiuscole perché un server case-insensitive le ignora: nel dubbio si
        # salta, e l'operatore decide a mano.
        if username.lower() == P4.user.lower():
            print(f"    [saltato] '{username}' è l'account con cui sei connesso: "
                  f"nessun gruppo modificato, record lasciato pending")
            continue

        all_ok = True

        # 1. Protezione, gruppo e depot, una volta per team e prima degli
        # account: per un team rifiutato non si crea nessun utente, che
        # occuperebbe una licenza senza avere accesso a niente.
        if team not in resolved:
            name = canonical_team(team, resolved.values())
            if name not in resolved.values():
                # Il team c'era già se ne resta il gruppo o il depot: perforce_cleanup
                # lascia depot e protezione, e Perforce cancella il gruppo con
                # l'ultimo membro. Chi lo ricrea non deve ereditarne i file senza
                # conferma. Un elenco non leggibile (None) vale come "c'era".
                existing_teams[name] = (p4_group_exists(name), p4_depot_exists(name)) != (False, False)
                if not setup_team(name, args.dry_run):
                    failed_teams.add(name)
            resolved[team] = name
        team = resolved[team]
        user["team"] = team  # l'export XLSX usa lo stesso nome di Perforce

        if team in failed_teams:
            print(f"    [ERRORE] Team '{team}' non configurato: '{username}' non creato")
            all_ok = False
        elif existing_teams.get(team) and not confirm_join(username, team, args.dry_run):
            # Il form è pubblico: chiunque può scrivere il nome di un team
            # altrui. Il record resta 'pending' finché non lo si conferma.
            print(f"    [saltato] '{username}' non aggiunto al team '{team}': record lasciato pending")
            continue
        else:
            # 2. Utente
            p4_name, created = create_user(username, full_name, email, initial_password,
                                           args.dry_run)

            # Un account che c'era già non si adotta senza conferma, anche in
            # un team nuovo. Il record resta 'pending' finché non lo si conferma.
            if p4_name and not created and not confirm_existing_account(p4_name, team,
                                                                        args.dry_run):
                print(f"    [saltato] '{p4_name}' non aggiunto al team '{team}': "
                      f"record lasciato pending")
                continue

            # 3. Utente nel gruppo, con la grafia che ha sul server: è quella
            # che perforce_prune e perforce_cleanup cercano negli spec. Senza
            # account niente gruppo: il nome darebbe accesso a chi lo crea dopo.
            if not p4_name or not add_user_to_group(p4_name, team, args.dry_run):
                all_ok = False

        # 4. Nuovo status
        new_status = "created" if all_ok else "error"
        user["status"] = new_status
        status_updates.append({"username": username, "team": team, "status": new_status})

        if all_ok:
            success_count += 1
        else:
            error_count += 1

    # ── Aggiornamento status sul Worker ──
    if not args.dry_run and status_updates:
        print(f"\n{'═' * 50}")
        print(f"Aggiornamento status sul Worker ({len(status_updates)} record)...")
        try:
            result = naba_store.patch_status(admin_token, status_updates)
            print(f"  {result['updated']} record aggiornati")
            for f in result["failed"]:
                print(f"  ! {f.get('username', '?')}: {f.get('error', 'errore sconosciuto')}")
        except StoreError as e:
            print(f"  [ERRORE] Status non aggiornati: {e}")
            print("  Gli oggetti Perforce sono stati creati comunque.")
            print("  Controlla lo stato con: python scripts/kv_status.py")

    print(f"\n{'═' * 50}")
    print(f"PERFORCE: {success_count} riusciti, {error_count} errori")

    if args.dry_run:
        print("\n*** Era un dry run. Rilancia senza --dry-run per applicare. ***")

    if args.export_xlsx:
        export_xlsx(rows, args.export_xlsx)


if __name__ == "__main__":
    main()
