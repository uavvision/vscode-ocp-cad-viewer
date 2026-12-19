#!/usr/bin/env bash
# The gate: manifest guard, TypeScript compilation, and Python syntax checks for this tree.
# Used by people, by the git pre-commit hook (.githooks/pre-commit), and by the Claude Code
# Stop hook (.claude/settings.json).
#
# Usage: scripts/check.sh [--if-changed] [--hook] [--full]
#   --if-changed  Skip when the checked files are the same as at the last pass.
#   --full        Also package the .vsix via vsce.
#   --hook        Claude Code Stop-hook mode: --if-changed, and exit 2 on failure.
set -uo pipefail

# ---- repo-specific ----------------------------------------------------------------------------
WATCHED=(src ocp_vscode package.json tsconfig.json pyproject.toml yarn.lock .vscodeignore scripts/test_step_opener.cjs scripts/test_ai_studio.cjs scripts/test_ai_studio_page.cjs scripts/fake_vscode.cjs scripts/test_contract.cjs scripts/viewer_contract.json)

check_manifest() {
    python3 -c '
import json, sys
with open("package.json", encoding="utf-8") as f:
    pkg = json.load(f)
pub = pkg.get("publisher")
if pub != "uavvision":
    sys.stderr.write(f"package.json publisher must be \"uavvision\" (got {pub!r}) so Marketplace updates cannot overwrite the fork\n")
    sys.exit(1)
'
}

check_compile() {
    if [[ ! -d node_modules ]]; then
        echo "node_modules is missing; run: yarn install --frozen-lockfile" >&2
        return 1
    fi
    yarn run compile
}

check_python() {
    python3 -m py_compile ocp_vscode/*.py
}

check_unit() {
    node scripts/test_step_opener.cjs && node scripts/test_ai_studio.cjs && node scripts/test_ai_studio_page.cjs && node scripts/test_contract.cjs
}

check_vsix() {
    ./node_modules/.bin/vsce package --yarn
}

steps() {
    run_step manifest 20 check_manifest
    run_step compile 60 check_compile
    run_step unit-tests 40 check_unit
    run_step py-syntax 40 check_python
}

full_steps() {
    run_step vsix 60 check_vsix
}
# -----------------------------------------------------------------------------------------------

hook=0
if_changed=0
full=0
for arg in "$@"; do
    case "$arg" in
        --hook) hook=1; if_changed=1 ;;
        --if-changed) if_changed=1 ;;
        --full) full=1 ;;
        *) echo "usage: $0 [--if-changed] [--hook] [--full]" >&2; exit 2 ;;
    esac
done

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root" || exit 1
max_blocks=3

# Prefer user-level Node 22 when installed (system Node on Ubuntu 22.04 is v12).
if [[ -x "${HOME}/.local/share/node22/bin/node" ]]; then
    export PATH="${HOME}/.local/share/node22/bin:${PATH}"
fi

if state_dir="$(git rev-parse --git-dir 2>/dev/null)"; then
    in_git=1
else
    in_git=0
    state_dir="$root/.check"
    mkdir -p "$state_dir"
fi
stamp="$state_dir/check_passed"
blocks="$state_dir/check_blocks"

state_key() {
    if [[ $in_git -eq 1 ]]; then
        git ls-files -z -c -o --exclude-standard -- "${WATCHED[@]}" 2>/dev/null
    else
        find "${WATCHED[@]}" -type f -not -path '*/__pycache__/*' -print0 2>/dev/null
    fi | sort -z -u | xargs -0 -r sha1sum 2>&1 | sha1sum | cut -d' ' -f1
}

key="$(state_key)"
if [[ $if_changed -eq 1 && -f "$stamp" && "$(cat "$stamp")" == "$key" ]]; then
    exit 0
fi

log="$(mktemp)"
trap 'rm -f "$log"' EXIT
failed=""

run_step() {
    local name="$1" lines="$2"
    shift 2
    [[ -n "$failed" ]] && return
    if ! declare -F "$1" >/dev/null 2>&1 && ! command -v "$1" >/dev/null 2>&1; then
        echo "check: $name FAILED: '$1' is not installed in this environment" >&2
        failed="$name"
        return
    fi
    if "$@" >"$log" 2>&1; then
        echo "check: $name ok"
    else
        echo "check: $name FAILED ($*)" >&2
        tail -n "$lines" "$log" >&2
        failed="$name"
    fi
}

steps
if [[ $full -eq 1 && $hook -eq 0 ]]; then
    full_steps
fi

if [[ -z "$failed" ]]; then
    echo "$key" >"$stamp"
    rm -f "$blocks"
    exit 0
fi

if [[ $hook -eq 1 ]]; then
    count=$(($(cat "$blocks" 2>/dev/null || echo 0) + 1))
    echo "$count" >"$blocks"
    if [[ $count -gt $max_blocks ]]; then
        rm -f "$blocks"
        echo "check: still failing after $max_blocks attempts; letting the session stop. The tree is NOT green." >&2
        exit 1
    fi
    echo "check: fix the $failed failure above before finishing, or say plainly why it cannot be fixed." >&2
    exit 2
fi
exit 1
