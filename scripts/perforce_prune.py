#!/usr/bin/env python3
"""
perforce_prune.py

Finds all Perforce users who have no access to any depot
(no group membership with protections, no direct user protections)
and removes them along with their workspaces and pending changelists.

This is useful for cleaning up orphaned accounts — users who were
removed from all groups but whose account still exists.

Server, user and password are asked in sequence at every run: the address
depends on the network you are working from, and from the virtual studio VLAN
the server is only reachable by IP.

Usage:
    python perforce_prune.py --dry-run          # preview who would be removed
    python perforce_prune.py                     # execute removal
    python perforce_prune.py --keep admin,bot    # extra users to never remove
"""

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import p4_common as p4c


# ══════════════════════════════════════════════════════════════
# CONFIGURATION
# ══════════════════════════════════════════════════════════════
# No protected account is hardcoded here: the repo is public, and the one
# account that always has to be protected is the one you connect with, which is
# only known at runtime. Service accounts go in --keep.
#
# The connection is created in main() and passed to the p4_common functions.
P4 = None
# ══════════════════════════════════════════════════════════════


def read(*args: str) -> str:
    """
    Output of a read-only p4 command. A failure raises P4Error and aborts the
    whole prune: a missing piece of the access picture makes users who do have
    access look orphaned, and one CONFIRM later they are deleted.
    """
    result = P4.run(*args)
    if result.returncode != 0:
        raise p4c.P4Error(f"'p4 {' '.join(args)}' failed: {result.stderr.strip()}")
    return result.stdout


def get_all_users() -> list[str]:
    """Get all Perforce usernames."""
    users = []
    for line in read("users").strip().split("\n"):
        if line.strip():
            # Lines look like: mario_rossi <email> (Full Name) accessed 2026/01/01
            if not re.match(r"\S+ <", line):
                raise p4c.P4Error(f"unexpected line in 'p4 users': {line!r}")
            users.append(line.split(" ")[0])
    return users


def get_all_groups() -> list[str]:
    return [line.strip() for line in read("groups").strip().split("\n") if line.strip()]


def get_group_specs() -> dict[str, tuple[list[str], list[str]]]:
    """
    Users: and Subgroups: of every group, keyed by lowercase name. Groups that
    differ only in case are merged: on a case-sensitive server that can only
    grant more access, never less.
    """
    specs = {}
    for group_name in get_all_groups():
        spec = read("group", "-o", group_name)
        if not re.search(r"^Group:", spec, re.M):
            raise p4c.P4Error(f"'p4 group -o {group_name}' returned no group spec")
        users, subgroups = specs.setdefault(group_name.lower(), ([], []))
        users.extend(p4c.parse_group_members(spec))
        subgroups.extend(p4c.parse_group_members(spec, "Subgroups"))
    return specs


def parse_protections(spec_text: str) -> tuple[set[str], set[str]]:
    """
    Names of the users and of the groups that the protections table grants
    something to, as written there (wildcards included).

    Lines look like: write user mario_rossi * //depot/...
    An exclusionary line (path starting with '-', also inside quotes) takes
    access away, so it grants nothing. A line that does not read as
    'mode user|group name host path' raises P4Error: guessing could make users
    who do have access look orphaned.
    """
    users, groups = set(), set()
    in_table = False
    for line in spec_text.split("\n"):
        if line.startswith("Protections:"):
            in_table = True
            continue
        if not in_table:
            continue
        if not line.startswith("\t"):
            if line.strip():
                break  # next field of the spec
            continue
        entry = line.strip()
        if not entry or entry.startswith("#"):
            continue
        parts = entry.split()
        if len(parts) < 5 or parts[1] not in ("user", "group") or '"' in "".join(parts[:4]):
            raise p4c.P4Error(f"unexpected line in 'p4 protect -o': {entry!r}")
        if parts[4].lstrip('"').startswith("-"):
            continue
        (users if parts[1] == "user" else groups).add(parts[2])
    if not in_table or not (users or groups):
        raise p4c.P4Error("'p4 protect -o' returned no protections that grant access")
    return users, groups


def get_protections() -> tuple[set[str], set[str]]:
    return parse_protections(read("protect", "-o"))


def name_matches(pattern: str, name: str) -> bool:
    """
    Whether a name in the protections table covers this name. '*' and '...'
    are Perforce wildcards (any '%%n' is treated the same way): matching too
    much only keeps an account. Case-insensitive for the same reason.
    """
    regex = re.sub(r"\\\*|\\\.\\\.\\\.|%%\d", ".*", re.escape(pattern))
    return re.fullmatch(regex, name, re.IGNORECASE) is not None


def find_orphans(all_users: list[str], group_specs: dict, protected_users: set[str],
                 protected_groups: set[str], keep: set[str]) -> list[str]:
    """
    Users that no protection line covers, neither directly nor through a
    protected group or, recursively, one of its Subgroups:.
    """
    members = set()
    todo = [g for g in group_specs if any(name_matches(p, g) for p in protected_groups)]
    seen = set()
    while todo:
        group = todo.pop()
        if group in seen:
            continue  # subgroups can form a cycle
        seen.add(group)
        users, subgroups = group_specs.get(group, ([], []))
        members.update(u.lower() for u in users)
        todo.extend(s.lower() for s in subgroups)

    orphaned = []
    for user in all_users:
        if user.lower() in keep or user.lower() in members:
            continue
        if any(name_matches(p, user) for p in protected_users):
            continue
        orphaned.append(user)
    return orphaned


def main():
    parser = argparse.ArgumentParser(
        description="Remove Perforce users with no depot access",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
A user is considered to have "no depot access" if:
  - They are NOT a member of any group that has protections, directly or
    through its Subgroups:
  - They are NOT covered by a user line of the protections table, wildcards
    included ('write user * * //...' covers everyone)
Exclusionary lines (path starting with '-') grant nothing. Names are compared
case-insensitively. If any of these reads fails, nothing is listed or deleted.

The account you connect with is always protected. Any other account that must
never be removed — service accounts, other admins — has to be listed in --keep:
nothing is hardcoded, because this repo is public.

Server, user and password are asked at startup, in that order.

Examples:
  python perforce_prune.py --dry-run
  python perforce_prune.py
  python perforce_prune.py --keep admin,servicebot
        """,
    )
    parser.add_argument("--dry-run", action="store_true",
                        help="Preview without making changes")
    parser.add_argument("--keep", type=str, default="",
                        help="Comma-separated list of extra usernames to never remove")
    args = parser.parse_args()

    # Server, user, password
    global P4
    P4 = p4c.ask_p4_connection()

    # Build keep list — the connecting account is never a candidate
    keep = {P4.user.lower()}
    if args.keep:
        for u in args.keep.split(","):
            if u.strip():
                keep.add(u.strip().lower())

    # Connect
    print(f"\nConnecting to {P4.port}...")
    result = p4c.connect(P4)
    if result.returncode != 0:
        print(f"ERROR: Cannot connect: {result.stderr.strip()}")
        sys.exit(1)
    print("Connected!\n")

    if args.dry_run:
        print("*** DRY RUN — no changes will be made ***\n")

    # Gather data. Every read has to succeed before anything is listed.
    try:
        print("Fetching all users...")
        all_users = get_all_users()
        print(f"  Total users: {len(all_users)}")

        print("Fetching group memberships...")
        group_specs = get_group_specs()
        users_in_groups = {u.lower() for users, _ in group_specs.values() for u in users}
        print(f"  Users in groups: {len(users_in_groups)}")

        print("Fetching protections table...")
        users_in_protections, groups_in_protections = get_protections()
        print(f"  User names with direct protections: {len(users_in_protections)}")
        print(f"  Group names with protections: {len(groups_in_protections)}")
    except p4c.P4Error as e:
        print(f"\nERROR: {e}")
        print("Prune aborted: nothing was listed or deleted.")
        sys.exit(1)

    orphaned = find_orphans(all_users, group_specs, users_in_protections,
                            groups_in_protections, keep)

    if not orphaned:
        print("\nNo orphaned users found. All users have depot access.")
        return

    # Show orphaned users
    print(f"\n{'═' * 60}")
    print(f"ORPHANED USERS: {len(orphaned)} user(s) with no depot access")
    print(f"{'═' * 60}")
    for u in sorted(orphaned):
        try:
            ws_count = len(p4c.user_workspaces(P4, u))
            ws_info = f"({ws_count} workspace{'s' if ws_count != 1 else ''})" if ws_count > 0 else ""
        except p4c.P4Error:
            ws_info = "(workspaces unreadable: user will be kept)"
        print(f"  {u:<30} {ws_info}")

    print(f"\nProtected users (will NOT be removed): {', '.join(sorted(keep))}")

    # Confirm
    if not args.dry_run:
        print(f"\n⚠️  This will permanently delete {len(orphaned)} user(s) and their workspaces.")
        confirm = input("Type CONFIRM to proceed: ").strip()
        if confirm != "CONFIRM":
            print("Aborted.")
            return

    # Process removals
    removed = 0
    errors = 0
    tag = "dry-run" if args.dry_run else None

    for user in sorted(orphaned):
        print(f"\n{'─' * 40}")
        print(f"Removing: {user}")

        user_errors = 0

        # A failed read would look like "nothing to delete", and `user -d -f`
        # would then leave the user's changelists and workspaces behind for good.
        try:
            changes = p4c.pending_changes(P4, user)
            workspaces = p4c.user_workspaces(P4, user)
        except p4c.P4Error as e:
            print(f"  [ERROR] {e}")
            print(f"  [kept] User '{user}' kept: its changelists and workspaces could not be read")
            errors += 1
            continue

        # Pending changelists first: they keep files open and block the account
        for change in changes:
            ok, err = p4c.delete_pending_change(P4, change, args.dry_run)
            if ok:
                print(f"  [{tag or 'deleted'}] Changelist {change}")
            else:
                print(f"  [ERROR] Could not delete changelist {change}: {err}")
                errors += 1
                user_errors += 1

        # Then workspaces
        for ws in workspaces:
            ok, err = p4c.delete_workspace(P4, ws, args.dry_run)
            if ok:
                print(f"  [{tag or 'deleted'}] Workspace '{ws}'")
            else:
                print(f"  [ERROR] Could not delete workspace '{ws}': {err}")
                errors += 1
                user_errors += 1

        # `user -d -f` removes the account but leaves any undeleted workspace or
        # changelist behind: this script iterates `p4 users`, so once the account
        # is gone the orphan is never seen again.
        if user_errors:
            print(f"  [kept] User '{user}' kept: {user_errors} object(s) above could not be removed")
            continue

        # And finally the account
        ok, err = p4c.delete_user(P4, user, args.dry_run)
        if ok:
            print(f"  [{tag or 'deleted'}] User '{user}'")
            removed += 1
        else:
            print(f"  [ERROR] Could not delete user '{user}': {err}")
            errors += 1

    print(f"\n{'═' * 60}")
    print(f"PRUNE COMPLETE: {removed} removed, {errors} errors")
    if args.dry_run:
        print("\n*** This was a dry run. Run again without --dry-run to apply. ***")


if __name__ == "__main__":
    main()
