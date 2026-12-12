# Perforce Onboarding System

An automated onboarding pipeline for a Perforce Helix Core server used by art and design students working on collaborative projects.

Students sign up through a bilingual web form. Everything that follows — version control account, team workspace, permissions — is created from that single submission.

---

## Why it exists

Onboarding students onto a version control server is repetitive work that scales badly. Each new project team needs a set of accounts, a group, a storage area, and a permission entry. Done by hand for a few hundred students a year, it is slow, easy to get wrong, and hard to audit afterwards.

The failure modes are the expensive part. A permission entry pointing at the wrong path exposes one team's work to another. A student who leaves but keeps access is a problem nobody notices until it matters.

This system turns that work into a form submission and a single command, and keeps a consistent record of who was granted what.

## What it does

**Collects registrations.** A static web form handles both individual students and whole groups, validates input on the client and again on the server, and supports Italian and English. Group submissions arrive as one batch rather than as separate races against each other.

**Provisions accounts.** One command reads the pending registrations and creates the version control users, the group for each team, the team's storage area, and the permission entry that scopes each group to its own area and nothing else. Every step is idempotent: re-running it skips what already exists rather than duplicating or failing. A group or storage area that already exists without the team's permission entry is refused rather than taken over, and records left in error are retried with `--retry-errors`.

**Tracks lifecycle.** Every record carries a status — pending, created, existing, duplicate, removed, error — so the state of any account is answerable without inspecting the server.

**Cleans up.** Separate tools remove departed students along with their workspaces and permission entries, and identify orphaned accounts that no longer have access to anything.

## How it works

```
Registration form  →  Cloudflare Worker  →  Key-value store

Admin command  →  reads pending records  →  version control server
                                         →  writes statuses back
```

The form is a static page. A Cloudflare Worker is the only backend: it validates submissions, stores them, and serves them back to the admin tooling over authenticated endpoints. The admin scripts run locally and hold no persistent credentials.

## Design decisions

**No personal data in this repository.** Registration data lives in the key-value store, never in version control and never in build logs. This repository holds the form, the Worker, and the tooling — no student records, in the current tree or in its history. The admin scripts log usernames only; names and email addresses are omitted.

**No credentials at rest.** Every secret — server password, admin token — is entered interactively at runtime or held as a platform secret. Nothing is written to disk or embedded in the current tree. Early versions of the form page embedded GitHub access tokens: they remain in the repository history and are no longer valid (checked in December 2026).

**Least privilege by construction.** Each team's permission entry grants access to that team's storage area only.

**Idempotent operations.** Provisioning can be interrupted and re-run safely. A dry-run mode previews every action before anything is modified.

**Server-side validation.** The Worker re-validates and normalises every field regardless of what the client sent: the form is a convenience, not a trust boundary.

## Benefits

| | |
|---|---|
| **Time** | Team onboarding drops from a manual sequence of server operations to one form and one command. |
| **Consistency** | Naming, grouping, and permission scoping follow the same rules every time, so the server stays predictable as it grows. |
| **Isolation** | Teams cannot see each other's work by default. Access is granted deliberately, never inherited. |
| **Auditability** | Every account has a status and a registration timestamp, so the current state is always answerable. |
| **Privacy** | Personal data is confined to a single access-controlled store, which keeps the public repository free of it and makes deletion requests a bounded operation. |
| **Low cost** | Runs entirely on free tiers, with no server to maintain. |

## Built with

Static HTML, CSS and JavaScript on the front end. A Cloudflare Worker with KV storage as the backend. Python 3.10+ for the administrative tooling, using the standard library plus `openpyxl` for spreadsheet export. Perforce Helix Core as the version control server.

The Worker ships with a test suite covering routing, authentication, validation, storage, and pagination. It runs against an in-memory store, so it needs no credentials and touches nothing live:

```
npm test
```

The Worker is deployed with Wrangler, from `wrangler.jsonc`, by the deploy agent on VS-CONTROL (instance `p4`, see `ops/deploy/README.md` in `vs-controlboard`, "Il Worker di p4-infrastructure"). After a signed merge on `main` that touches `worker.js`, `wrangler.jsonc` or `deploy/`, the agent asks for a Face ID approval, then runs `deploy/pubblica-worker.ps1`: the Worker tests first, then `wrangler deploy` with an account-owned token limited to this Worker, kept only on VS-CONTROL. Commits on `main` must be signed with a key the agent trusts; an unsigned merge stops the agent until the next signed one.

The admin token is a Worker secret, set separately and never stored in the repository:

```
npx wrangler@4.150.0 secret put ADMIN_TOKEN
```

## Admin launcher

`scripts/launcher.pyw` is a small Windows app that lists every admin command, grouped by what it touches (the Perforce scripts, direct `p4` commands, the Worker). Double-click a row and the command opens in a PowerShell window. The Worker admin token is entered once and kept in memory only; it reaches only the four scripts that ask for it. The Perforce server (IP and port), user and password can be entered the same way: they are checked with `p4 login`, kept in memory only, and passed as `P4PORT`, `P4USER` and `P4PASSWD` to the Perforce scripts and `p4` commands, so the scripts stop asking for them. Server, port and user (never the password) are remembered in `%APPDATA%\p4-infrastructure\accesso.json` for the next login. Commands that write or delete ask for confirmation, showing the values they will use; to delete, you retype the changelist, workspace, user or team first.

It also builds into standalone executables, so the machine needs no Python. GitHub Actions builds and tests them on every push to `main` that touches `scripts/`, and publishes them when a version tag is pushed (`v1.2.0`, signed, on a commit of `main`: `git tag -s v1.2.0 && git push origin v1.2.0`): download the latest [`p4-infrastructure.zip`](https://github.com/TechNABA/p4-infrastructure/releases/latest/download/p4-infrastructure.zip) and extract it. Older versions stay in the [releases](https://github.com/TechNABA/p4-infrastructure/releases). The executables are not signed, so Windows SmartScreen may ask for confirmation the first time.

To build them locally instead, after `python -m pip install pyinstaller -r requirements.txt`:

```
python -m PyInstaller --noconfirm --clean --onefile --windowed --icon scripts/icona.ico --add-data "scripts/icona.ico;." --name "P4 Infrastructure" --distpath dist scripts/launcher.pyw
python -m PyInstaller --noconfirm --onefile --console --icon scripts/icona.ico --name p4-runner --distpath dist scripts/runner.py
```

Keep the two files in the same folder: the launcher runs the scripts through `p4-runner.exe`. The tests and the Worker deploy need the repo and Node, so they are not offered in the executable; the `p4` commands need the Perforce client installed. `dist/`, `build/` and `*.spec` are git-ignored: the executables are published in the release, not stored in the repository.

The executables carry a copy of the scripts as they were when they were built, so they do not follow later fixes: the window title shows the build date, and a warning appears when a script in the repo is newer. On a machine with Python, open `scripts/launcher.pyw` instead: it always runs the current scripts.

---

*Leonardo Villa — Digital Tech Laboratory Specialist, Nuova Accademia di Belle Arti, Milan*
