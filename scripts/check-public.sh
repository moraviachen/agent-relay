#!/bin/bash
# Checks the repo for personal details before you make it public.
#
#   npm run check:public
#
# Looks in every file git would publish AND in the git history for:
#   your macOS username and full name, the computer's name, its Tailscale
#   address, the Relay pairing token, and any extra words you list in
#   scripts/.private-terms (one per line; that file is never committed).
# Also lists the email addresses on your commits.
# Prints where things were found, never the secret itself. Exits 1 if anything is found.
set -u
cd "$(dirname "$0")/.." || exit 2

found=0
say() { printf '%s\n' "$*"; }
flag() { found=1; say "  ✗ $*"; }

# --- What counts as personal -------------------------------------------------
terms=()   # "label|value"
add() { [ -n "${2:-}" ] && [ "${#2}" -ge 3 ] && terms+=("$1|$2"); }

user="${CHECK_USER:-$(id -un)}"
case "$user" in root|admin|user|runner|ubuntu) ;; *) add "username" "$user" ;; esac
full="${CHECK_FULLNAME-$(id -F 2>/dev/null || getent passwd "$user" 2>/dev/null | cut -d: -f5 | cut -d, -f1)}"
case "$full" in root|admin|"") full="" ;; esac
add "full name" "$full"
for part in $full; do add "name part" "$part"; done
# Machine names, skipping generic ones that are also ordinary words in code.
for entry in "computer name|${CHECK_COMPUTER-$(scutil --get ComputerName 2>/dev/null)}" \
             "local hostname|${CHECK_HOST-$(scutil --get LocalHostName 2>/dev/null || hostname -s 2>/dev/null)}"; do
  value="${entry#*|}"
  case "$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')" in
    localhost|claude|ubuntu|runner|linux|mac|macbook|""|*-vm|vm) ;;
    *) add "${entry%%|*}" "$value" ;;
  esac
done

for ts in tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
  dns="$("$ts" status --json 2>/dev/null | sed -n 's/.*"DNSName": *"\([^"]*\)".*/\1/p' | head -1)"
  if [ -n "$dns" ]; then
    dns="${dns%.}"
    add "Tailscale address" "$dns"
    add "tailnet name" "${dns#*.}"
    break
  fi
done

config="${RELAY_HOME:-$HOME/.agent-relay}/config.json"
if [ -f "$config" ]; then
  token="$(sed -n 's/.*"token": *"\([^"]*\)".*/\1/p' "$config" | head -1)"
  add "pairing token" "$token"
fi

if [ -f scripts/.private-terms ]; then
  while IFS= read -r line; do
    line="${line%%#*}"; line="$(printf '%s' "$line" | sed 's/^ *//;s/ *$//')"
    add "private term" "$line"
  done < scripts/.private-terms
fi

# Your GitHub handle is public once the repo is on GitHub (it's in the URL), so it
# may appear (e.g. in LICENSE) even when it matches your Mac username.
handle="$(git remote get-url origin 2>/dev/null | sed -n 's#.*github\.com[:/]\([^/]*\)/.*#\1#p')"
if [ -n "$handle" ]; then
  kept=()
  for t in "${terms[@]+"${terms[@]}"}"; do
    v="${t#*|}"
    [ "$(printf '%s' "$v" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$handle" | tr '[:upper:]' '[:lower:]')" ] || kept+=("$t")
  done
  terms=("${kept[@]+"${kept[@]}"}")
fi

say "Checking for ${#terms[@]} personal terms (username, name, computer, Tailscale, token, your list)…"

# --- Files that would be published -------------------------------------------
in_git=false
git rev-parse --is-inside-work-tree >/dev/null 2>&1 && in_git=true

say ""
say "Files:"
for entry in "${terms[@]}"; do
  label="${entry%%|*}"; value="${entry#*|}"
  if $in_git; then
    # Whole words only, so a short name never matches inside a longer word.
    hits="$(git grep -I -i -l -w -F --untracked --exclude-standard -e "$value" -- . ':!package-lock.json' 2>/dev/null)"
  else
    hits="$(grep -rIilw -F --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git --exclude=package-lock.json -e "$value" . 2>/dev/null)"
  fi
  [ -n "$hits" ] && flag "$label found in: $(echo $hits)"
done
[ "$found" = 0 ] && say "  ✓ nothing personal in the files"

# --- Git history and commit emails -------------------------------------------
if $in_git; then
  say ""
  say "Git history:"
  hist_found=0
  for entry in "${terms[@]}"; do
    label="${entry%%|*}"; value="${entry#*|}"
    escaped="$(printf '%s' "$value" | sed 's/[][\.*^$/+?(){}|]/\\&/g')"
    commits="$(git log --all --format=%h -i -G "(^|[^[:alnum:]_])${escaped}([^[:alnum:]_]|$)" 2>/dev/null | head -5)"
    if [ -n "$commits" ]; then flag "$label appears in past commits: $(echo $commits)"; hist_found=1; fi
  done
  [ "$hist_found" = 0 ] && say "  ✓ nothing personal in past commits"

  say ""
  say "Commit emails (these become public):"
  emails="$( { git log --all --format='%ae%n%ce' 2>/dev/null; git config user.email; } | sort -u | sed '/^$/d')"
  if [ -z "$emails" ]; then
    say "  (no commits yet) — set a private email first: git config user.email <id>+<username>@users.noreply.github.com"
  fi
  while IFS= read -r email; do
    [ -z "$email" ] && continue
    case "$email" in
      *@users.noreply.github.com) say "  ✓ $email" ;;
      *) flag "$email — not a GitHub noreply address" ;;
    esac
  done <<< "$emails"
else
  say ""
  say "Not a git repo yet. Before the first commit:"
  say "  git init && git config user.email <id>+<username>@users.noreply.github.com"
fi

say ""
if [ "$found" = 0 ]; then
  say "✓ Looks safe to publish. Also check screenshots: the sidebar shows your computer's name."
  exit 0
fi
say "✗ Fix the items above before publishing."
say "  Past commits can't be edited by fixing files: rewrite history (git filter-repo) or start a fresh repo."
exit 1
