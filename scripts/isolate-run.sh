#!/usr/bin/env bash
# Run a command where it cannot see reviewer files or credentials.
#
# Linux: user, mount, and pid namespaces, then pivot_root. The command sees
# read-only /usr and /etc, the tool binaries named with --tool, read-only
# --ro-bind mounts, and a read-write copy at /src. A tool outside /usr/bin
# and /bin, including /usr/local and a symlink into the reviewer home, is
# mounted as its real file under the requested name. The directory that
# contains that file is not mounted. Host /tmp, /home,
# /workspace, agent sockets, and git metadata are not mounted. The environment
# starts empty. A non-root mapped UID retains setup capabilities inside the
# namespace; those are dropped after the mounts exist and before the command
# runs, so a read-only bind cannot be remounted writable. PID 1 then stays a
# reaper: the command runs in its own session, orphaned zombies are collected,
# and termination signals are forwarded to that session. The command is not
# PID 1. NixOS has almost nothing in /usr/bin and /bin: there the command sees
# the read-only /nix/store instead of /usr, with the system tools linked into
# /usr/bin.
#
# macOS uses sandbox-exec. Virtual paths (/src, /tmp, /home/reviewer, /opt/tools, and
# --ro-bind destinations) are translated to private directories. The profile
# allows the dynamic linker, a read of the root directory itself, the timezone
# data, Python's standard library, and the selected tool files with the
# libraries they link. It does not allow a tool's parent directory or every
# file read. If neither mechanism works, the script exits 2. It does not fall
# back to env -i.
#
# On both platforms the boundary runs as its own session. TERM, INT, HUP, or
# QUIT sent to this script's pid alone is forwarded to that session, and the
# script removes its staging files only after the session has stopped,
# killing it after ISOLATE_TERM_GRACE seconds (default 10). A cancelled run
# exits 128 plus the signal number. SIGKILL cannot be forwarded: killing this
# script that way can leave the boundary running.
#
#   scripts/isolate-run.sh --src DIR [--tool NAME] [--ro-bind HOST:DEST] \
#     [--env NAME] [--set NAME=VALUE] -- COMMAND...
#
# --env copies one existing variable in. --set passes a literal. Review
# credentials, including REVIEW_APP_PRIVATE_KEY, stay out unless a caller
# passes that variable after a separate trust decision.
set -euo pipefail

isolate_unshare_detail=""
isolate_mechanism_name=""

# Use a non-root namespace identity. After the capability drop, mapping a
# parent UID 0 into another user namespace requires CAP_SETFCAP (Linux 5.12+).
# --keep-caps retains setup capabilities across exec for this non-root UID;
# drop-caps.py clears every set before the command runs.
isolate_unshare_argv=(
  unshare --user --map-user=1000 --map-group=1000 --keep-caps
  --mount --pid --fork --mount-proc
)
isolate_unshare() {
  "${isolate_unshare_argv[@]}" "$@"
}

# Sets isolate_mechanism_name. Also prints that name. A command substitution
# would drop isolate_unshare_detail, so callers in this script invoke it
# directly.
isolate_mechanism() {
  local os
  os="$(uname -s)"
  if [[ "$os" == "Linux" ]]; then
    local err
    # stderr is the command substitution; stdout from `true` is discarded.
    if err="$(isolate_unshare true 2>&1 >/dev/null)"; then
      isolate_mechanism_name="linux-unshare"
      printf '%s' "$isolate_mechanism_name"
      return 0
    fi
    isolate_unshare_detail="$err"
  elif [[ "$os" == "Darwin" ]]; then
    if command -v sandbox-exec >/dev/null 2>&1; then
      isolate_mechanism_name="darwin-sandbox"
      printf '%s' "$isolate_mechanism_name"
      return 0
    fi
  fi
  isolate_mechanism_name="unavailable"
  printf '%s' "$isolate_mechanism_name"
  return 1
}

isolate_unavailable() {
  echo "ISOLATION=unavailable" >&2
  echo "$1" >&2
  echo "Refusing to run without a filesystem and process boundary. env -i is not a substitute." >&2
  return 2
}

# The host's python3, found once on PATH as bash finds it and kept as an
# absolute path. Every host-side step runs this file: a relative PATH entry
# stops resolving after a cd, and a later lookup must not find another one.
isolate_python=""

isolate_find_python() {
  [[ -z "$isolate_python" ]] || return 0
  local found
  found="$(type -P python3)" || return 1
  [[ "$found" == /* ]] || found="$PWD/$found"
  isolate_python="$found"
}

# State for isolate_supervise. Traps run in this shell, not in the function's
# scope, so these are globals.
isolate_sup_leader=""
isolate_sup_signal=""
isolate_sup_stopping=""
isolate_sup_grace=10

# Record the first cancellation signal and stop the session.
isolate_sup_note() {
  [[ -n "$isolate_sup_signal" ]] || isolate_sup_signal="$1"
  isolate_sup_stop
}

# Pass the recorded signal to the whole session and return once its leader
# has gone, killing the session after the grace period. This runs inside the
# trap: `wait` ends early only for a signal that arrives during it, so a trap
# taken just before `wait` starts must not leave the stopping to the code
# after it. A trap taken before the leader is known returns at once, and
# isolate_supervise calls this again.
isolate_sup_stop() {
  local ticks sent="" killed=""
  [[ -n "$isolate_sup_leader" && -z "$isolate_sup_stopping" ]] || return 0
  isolate_sup_stopping=1
  # Count 0.1 s sleeps rather than whole-second SECONDS ticks, which can end
  # a one-second grace almost at once.
  ticks=$((isolate_sup_grace * 10))
  while kill -0 "$isolate_sup_leader" 2>/dev/null; do
    # The session may not exist yet; send the signal once it does.
    if [[ -z "$sent" ]] && kill -s "$isolate_sup_signal" -- "-$isolate_sup_leader" 2>/dev/null; then
      sent=1
    fi
    if [[ -z "$killed" && "$ticks" -le 0 ]]; then
      kill -s KILL -- "-$isolate_sup_leader" 2>/dev/null || true
      killed=1
    fi
    sleep 0.1 || true
    ticks=$((ticks - 1))
  done
}

# Run COMMAND in DIR as the leader of a new session and wait for it.
#
#   isolate_supervise DIR COMMAND...
#
# Run in the foreground, a signal sent only to this shell's pid ended the
# shell while the boundary kept running, and the caller's cleanup removed
# files the command still used. TERM, INT, HUP, and QUIT are now forwarded to
# the whole session. A session still alive at least ISOLATE_TERM_GRACE
# seconds later (default 10) is killed. Members left in the session are killed before this
# returns, so a caller's cleanup never overlaps the command. On Linux the
# leader is unshare, which ignores TERM while it waits, and the namespace
# PID 1 shares its process group; killing that group ends the pid namespace.
# A cancelled run returns 128 plus the signal number. SIGKILL to this shell
# cannot be forwarded.
isolate_supervise() {
  local dir="$1" status=0
  shift
  isolate_sup_grace="${ISOLATE_TERM_GRACE:-10}"
  [[ "$isolate_sup_grace" =~ ^[0-9]+$ ]] || isolate_sup_grace=10
  isolate_find_python || isolate_unavailable "python3 is required to supervise the command." || return 2
  isolate_sup_signal=""
  isolate_sup_stopping=""
  isolate_sup_leader=""
  trap 'isolate_sup_note TERM' TERM
  trap 'isolate_sup_note INT' INT
  trap 'isolate_sup_note HUP' HUP
  trap 'isolate_sup_note QUIT' QUIT
  # A background job of a non-interactive shell starts with INT and QUIT
  # ignored and stdin from /dev/null. Keep stdin; restore both signals so the
  # command handles them as it would in the foreground.
  (
    cd "$dir" || exit 126
    exec "$isolate_python" -c '
import os, signal, sys
signal.signal(signal.SIGINT, signal.SIG_DFL)
signal.signal(signal.SIGQUIT, signal.SIG_DFL)
if os.getpgrp() != os.getpid():
    os.setsid()
os.execvp(sys.argv[1], sys.argv[1:])
' "$@"
  ) <&0 &
  isolate_sup_leader=$!
  if [[ -z "$isolate_sup_signal" ]]; then
    wait "$isolate_sup_leader"
    status=$?
  else
    # A signal trapped before the line above found no leader to stop.
    isolate_sup_stop
  fi
  [[ -z "$isolate_sup_signal" ]] || wait "$isolate_sup_leader" 2>/dev/null || true
  kill -s KILL -- "-$isolate_sup_leader" 2>/dev/null || true
  trap - TERM INT HUP QUIT
  if [[ -n "$isolate_sup_signal" ]]; then
    status=$((128 + $(kill -l "$isolate_sup_signal")))
  fi
  isolate_sup_leader=""
  return "$status"
}

# System tools the harness and the checked commands take from /usr/bin and
# /bin. Other systems have them there; on NixOS isolate_link_tools links them.
isolate_system_tools=(
  awk base64 basename bash cat chmod cmp cp cut date diff dirname du env expr
  false file find findmnt getent git grep gunzip gzip head hostname id install
  kill ln ls mkdir mkfifo mktemp mount mv nohup openssl perl pgrep pivot_root
  pkill printf ps pwd python3 readlink realpath rm rmdir sed seq setsid sh
  sha256sum sleep sort stat sync tail tar tee test timeout touch tr true umount
  uname uniq unshare wc which xargs zsh
)
isolate_nix_store=/nix/store
isolate_usr_bin=/usr/bin

# NixOS: the usual tool directories hold only sh and env. A system that merely
# has Nix installed keeps its own /usr/bin. Inside a boundary made on NixOS,
# /usr/bin holds links into the store, and a nested boundary needs it as well.
isolate_nix_layout() {
  [[ -d "$isolate_nix_store" ]] || return 1
  [[ -x "$isolate_usr_bin/cat" || -x /bin/cat ]] || return 0
  [[ "$(readlink "$isolate_usr_bin/cat" || true)" == "$isolate_nix_store"/* ]]
}

# Whether NAME is one of the tools isolate_link_tools links.
isolate_system_tool() {
  case " ${isolate_system_tools[*]} " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

# Link each system tool into DIR by its real path, from the first PATH
# directory that has the store's copy. /run/wrappers holds NixOS's setuid
# copies, which are outside the store and fail in a user namespace. PATH is
# read as bash reads it, which expands a leading ~ in an entry.
isolate_link_tools() {
  isolate_find_python || { echo "python3 is required to link the system tools." >&2; return 1; }
  "$isolate_python" - "$1" "$isolate_nix_store" "${isolate_system_tools[@]}" <<'PY'
import os, sys
target, store, names = sys.argv[1], os.path.join(sys.argv[2], ""), sys.argv[3:]
os.makedirs(target, exist_ok=True)
for name in names:
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        real = os.path.realpath(os.path.join(os.path.expanduser(directory) or ".", name))
        if real.startswith(store) and os.path.isfile(real) and os.access(real, os.X_OK):
            os.symlink(real, os.path.join(target, name))
            break
PY
}

isolate_realpath() {
  isolate_find_python || return 1
  "$isolate_python" -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1" 2>/dev/null
}

# Find a writable temp directory: TMPDIR, /tmp, or one inside the source tree.
isolate_prepare_tmpdir() {
  local dir probe root
  for dir in "${TMPDIR:-/tmp}" /tmp; do
    # mktemp creates a new file; a fixed name could be a planted symlink.
    if probe="$(mktemp "$dir/.cursor-review-write.XXXXXX" 2>/dev/null)"; then
      rm -f "$probe"
      export TMPDIR="$dir"
      return 0
    fi
  done
  root="$PWD"
  if [[ -d "$PWD/node_modules" && -w "$PWD/node_modules" ]]; then
    root="$PWD/node_modules"
  fi
  TMPDIR="${root}/.cursor-review-tmp"
  mkdir -p "$TMPDIR" || return 1
  export TMPDIR
}

# Print the regular file that should be placed on the boundary PATH under the
# requested tool name. /usr/bin and /bin are already on that PATH. /usr/local
# is not, and a symlink there often points at the reviewer home, which is not
# mounted. Return 1 when the tool is missing or already visible.
isolate_tool_file() {
  local name="$1" host real
  host="$(command -v "$name" 2>/dev/null || true)"
  [[ -n "$host" && -e "$host" ]] || return 1
  real="$(isolate_realpath "$host" || true)"
  [[ -n "$real" && -f "$real" && -x "$real" ]] || return 1
  case "$real" in
    /usr/bin/*|/bin/*) return 1 ;;
    "$isolate_nix_store"/*)
      if isolate_nix_layout && isolate_system_tool "$name"; then
        return 1
      fi
      ;;
  esac
  printf '%s\n' "$real"
}

# Print owner/repo for a github remote URL. Never print userinfo.
isolate_github_slug() {
  local url="$1" rest
  url="${url%.git}"
  url="${url%/}"
  if [[ "$url" == *"://"* ]]; then
    rest="${url#*://}"
    rest="${rest#*@}"
  else
    rest="${url#*@}"
    rest="${rest/:/\/}"
  fi
  if [[ "$rest" =~ ^github\.com/([^/]+)/([^/]+)$ ]]; then
    printf '%s/%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    return 0
  fi
  return 1
}

# Length of a named array. ${#name[@]} is safe for an empty array under
# set -u on bash 3.2; expanding "${name[@]}" is not.
isolate_count() {
  eval "printf '%s' \${#$1[@]}"
}

isolate_at() {
  eval "printf '%s' \"\${$1[$2]}\""
}

isolate_main() {
  local src=""
  local -a tools=() ro_binds=() env_names=() set_pairs=() command=()
  while [[ "$#" -gt 0 ]]; do
    case "$1" in
      --src)
        [[ "$#" -ge 2 ]] || isolate_unavailable "Missing --src directory." || return 2
        src="$2"
        shift 2
        ;;
      --tool)
        [[ "$#" -ge 2 ]] || isolate_unavailable "Missing --tool name." || return 2
        tools+=("$2")
        shift 2
        ;;
      --ro-bind)
        [[ "$#" -ge 2 && "$2" == *:* ]] || isolate_unavailable "Use --ro-bind HOST:DEST." || return 2
        ro_binds+=("$2")
        shift 2
        ;;
      --env)
        [[ "$#" -ge 2 ]] || isolate_unavailable "Missing --env name." || return 2
        env_names+=("$2")
        shift 2
        ;;
      --set)
        [[ "$#" -ge 2 && "$2" == *=* ]] || isolate_unavailable "Use --set NAME=VALUE." || return 2
        set_pairs+=("$2")
        shift 2
        ;;
      --)
        shift
        command+=("$@")
        break
        ;;
      *)
        echo "Unknown argument: $1" >&2
        return 2
        ;;
    esac
  done
  [[ -n "$src" && -d "$src" ]] || isolate_unavailable "A readable --src directory is required." || return 2
  [[ "$(isolate_count command)" -gt 0 ]] || isolate_unavailable "A command after -- is required." || return 2
  isolate_check_names || return 2
  # Staging runs python3 before the boundary starts.
  isolate_find_python || isolate_unavailable "python3 is required to set up the boundary." || return 2
  src="$(cd "$src" && pwd)"

  isolate_mechanism >/dev/null || true
  case "$isolate_mechanism_name" in
    linux-unshare) isolate_linux "$src" ;;
    darwin-sandbox) isolate_darwin "$src" ;;
    *)
      local reason="Linux needs working user, mount, and pid namespaces (unshare). macOS needs sandbox-exec."
      if [[ -n "$isolate_unshare_detail" ]]; then
        reason="${reason}"$'\n'"${isolate_unshare_detail}"
      fi
      isolate_unavailable "$reason" || return 2
      ;;
  esac
}

isolate_linux() {
  local src="$1" stage root enter status=0
  stage="$(mktemp -d "${TMPDIR:-/tmp}/cursor-isolate.XXXXXX")"
  root="$stage/root"
  mkdir -p "$root"
  # shellcheck disable=SC2064
  trap "rm -rf $(printf '%q' "$stage")" EXIT
  isolate_write_env "$root"
  isolate_write_argv "$root"
  enter="$stage/enter.sh"
  cat >"$enter" <<'EOF'
#!/bin/bash
set -euo pipefail
root="$1"
src="$2"
shift 2
mount --make-rprivate /
mount --bind "$root" "$root"
# A container can have locked submounts under /usr (its init) and /etc
# (resolver/hosts files). A nonrecursive bind cannot strip those in a child
# user namespace. Retain the tree, then make every member read-only while
# preserving its locked VFS flags; protecting only the parent is insufficient.
readonly_bind() {
  local source="$1" target="$2" point options
  mount --rbind "$source" "$target"
  findmnt --json --submounts --target "$target" --output TARGET,VFS-OPTIONS >"$root/../mount-tree.json"
  python3 - "$root/../mount-tree.json" "$target" >"$root/../readonly-mounts" <<'PY'
import json, os, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    trees = json.load(handle)["filesystems"]
if len(trees) != 1 or os.path.realpath(trees[0]["target"]) != os.path.realpath(sys.argv[2]):
    raise SystemExit("Could not identify the read-only bind tree")
def emit(node):
    for child in node.get("children", []):
        emit(child)
    options = [flag for flag in node["vfs-options"].split(",") if flag not in ("rw", "ro")]
    sys.stdout.buffer.write(os.fsencode(node["target"]) + b"\0")
    sys.stdout.buffer.write(("remount,bind,ro," + ",".join(options)).encode() + b"\0")
emit(trees[0])
PY
  while IFS= read -r -d '' point && IFS= read -r -d '' options; do
    mount -o "$options" "$point"
  done <"$root/../readonly-mounts"
  rm -f "$root/../mount-tree.json" "$root/../readonly-mounts"
}
nix=""
if [[ -L "$root/usr/bin/bash" ]]; then
  # The links resolve both here and after the pivot. The caller's PATH does
  # not exist there, and starts with setuid copies of mount and umount.
  nix=1
  PATH="$root/usr/bin"
fi
mkdir -p "$root/usr" "$root/etc" "$root/src" "$root/tmp" "$root/proc" "$root/dev" "$root/oldroot" "$root/opt/tools" "$root/home/reviewer"
if [[ -n "$nix" ]]; then
  mkdir -p "$root/nix/store"
  readonly_bind /nix/store "$root/nix/store"
  readonly_bind "$root/usr" "$root/usr"
else
  readonly_bind /usr "$root/usr"
fi
readonly_bind /etc "$root/etc"
ln -sfn usr/bin "$root/bin"
ln -sfn usr/lib "$root/lib"
if [[ -d /usr/lib64 ]]; then
  ln -sfn usr/lib64 "$root/lib64"
fi
mount -t tmpfs -o mode=0755 tmpfs "$root/dev"
for node in null zero full random urandom tty; do
  if [[ -e "/dev/$node" ]]; then
    : >"$root/dev/$node"
    mount --bind "/dev/$node" "$root/dev/$node"
  fi
done
mkdir -p "$root/dev/shm"
mount -t tmpfs -o mode=1777 tmpfs "$root/dev/shm"
mount --bind "$src" "$root/src"
mount -t tmpfs -o mode=1777 tmpfs "$root/tmp"
mount -t tmpfs -o mode=0755 tmpfs "$root/home"
mkdir -p "$root/home/reviewer"
chmod 0755 "$root/home/reviewer"
if [[ -f "$root/isolate-env" ]]; then
  # Keep the copied variables on the tmpfs home, off the directory that
  # contained the staging files.
  mv "$root/isolate-env" "$root/home/reviewer/env"
  chmod 0400 "$root/home/reviewer/env"
fi
while [[ "$#" -gt 0 ]]; do
  spec="$1"
  shift
  host="${spec%%$'\t'*}"
  dest="${spec#*$'\t'}"
  if [[ "$dest" == "$spec" || -z "$host" || -z "$dest" ]]; then
    echo "Bad read-only mount." >&2
    exit 2
  fi
  mkdir -p "$root$dest"
  readonly_bind "$host" "$root$dest"
done
# Tool binaries are bound by the outer script's list, one host path per line.
if [[ -f "$root/tool-binds" ]]; then
  while IFS=$'\t' read -r host base; do
    [[ -n "$host" && -n "$base" ]] || continue
    mkdir -p "$root/opt/tools"
    : >"$root/opt/tools/$base"
    mount --bind "$host" "$root/opt/tools/$base"
    mount -o remount,bind,ro "$root/opt/tools/$base"
  done <"$root/tool-binds"
  rm -f "$root/tool-binds"
fi
cd "$root"
pivot_root . oldroot
[[ -z "$nix" ]] || PATH=/usr/bin
mount -t proc proc /proc
umount -l /oldroot
rmdir /oldroot 2>/dev/null || true
# Setup capabilities can remount a read-only bind of a user-owned file.
# Drop that capability in this process, then replace it with the command.
if [[ ! -x /usr/bin/python3 || ! -f /drop-caps.py ]]; then
  echo "python3 is required to drop capabilities before the command." >&2
  exit 2
fi
exec /usr/bin/python3 /drop-caps.py
EOF
  chmod 0755 "$enter"
  isolate_write_init "$root"
  isolate_write_tools "$root"
  if isolate_nix_layout; then
    isolate_link_tools "$root/usr/bin"
  fi
  local -a bind_args=()
  local spec host dest i n
  n="$(isolate_count ro_binds)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    spec="$(isolate_at ro_binds "$i")"
    host="${spec%%:*}"
    dest="${spec#*:}"
    [[ -d "$host" ]] || isolate_unavailable "Read-only source is missing: $host" || return 2
    dest="/${dest#/}"
    bind_args+=("${host}"$'\t'"${dest}")
    i=$((i + 1))
  done
  # The enter script and stage live on the host and disappear at pivot.
  # An empty bind list must not be expanded: bash 3.2 treats that as unset.
  # isolate_supervise returns only after the namespace is gone, so the stage
  # is not removed under a running command.
  set +e
  if [[ "$(isolate_count bind_args)" -gt 0 ]]; then
    isolate_supervise . "${isolate_unshare_argv[@]}" bash "$enter" "$root" "$src" "${bind_args[@]}"
  else
    isolate_supervise . "${isolate_unshare_argv[@]}" bash "$enter" "$root" "$src"
  fi
  status=$?
  set -e
  rm -rf "$stage"
  trap - EXIT
  return "$status"
}

isolate_write_tools() {
  local root="$1" name real seen=" " i n
  : >"$root/tool-binds"
  n="$(isolate_count tools)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at tools "$i")"
    i=$((i + 1))
    real="$(isolate_tool_file "$name" || true)"
    [[ -n "$real" ]] || continue
    case "$seen" in
      *" $name "*) continue ;;
    esac
    seen+="$name "
    printf '%s\t%s\n' "$real" "$name" >>"$root/tool-binds"
  done
}

isolate_check_names() {
  local name value i n
  n="$(isolate_count env_names)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at env_names "$i")"
    [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || isolate_unavailable "Refusing environment name $name." || return 2
    i=$((i + 1))
  done
  n="$(isolate_count set_pairs)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at set_pairs "$i")"
    value="${name%%=*}"
    [[ "$value" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || isolate_unavailable "Refusing --set name." || return 2
    i=$((i + 1))
  done
}

isolate_write_env() {
  local root="$1" name value i n
  : >"$root/isolate-env"
  chmod 0600 "$root/isolate-env"
  {
    printf 'PATH=/opt/tools:/usr/bin:/bin:/usr/sbin\n'
    printf 'HOME=/home/reviewer\n'
    printf 'TMPDIR=/tmp\n'
    printf 'USER=reviewer\n'
    printf 'LOGNAME=reviewer\n'
    printf 'LANG=%s\n' "${LANG:-C.UTF-8}"
    printf 'CI=1\n'
  } >>"$root/isolate-env"
  n="$(isolate_count env_names)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at env_names "$i")"
    value="${!name-}"
    printf 'export %s=%q\n' "$name" "$value" >>"$root/isolate-env"
    i=$((i + 1))
  done
  n="$(isolate_count set_pairs)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at set_pairs "$i")"
    value="${name#*=}"
    name="${name%%=*}"
    printf 'export %s=%q\n' "$name" "$value" >>"$root/isolate-env"
    i=$((i + 1))
  done
}

isolate_write_argv() {
  local root="$1"
  if [[ "$(isolate_count command)" -eq 0 ]]; then
    echo "A command after -- is required." >&2
    return 2
  fi
  "$isolate_python" - "${command[@]}" >"$root/argv.json" <<'PY'
import json, sys
json.dump(sys.argv[1:], sys.stdout)
PY
}

isolate_write_init() {
  local root="$1"
  cat >"$root/init" <<'EOF'
#!/bin/bash
set -euo pipefail
# Drop the host environment. The sourced file is the whole environment.
exec /usr/bin/env -i /bin/bash --noprofile --norc /enter-command
EOF
  cat >"$root/enter-command" <<'EOF'
#!/bin/bash
set -euo pipefail
set -a
if [[ -f /home/reviewer/env ]]; then
  # shellcheck disable=SC1091
  source /home/reviewer/env
fi
set +a
cd /src
exec python3 -c 'import json, os; args = json.load(open("/argv.json")); os.execvp(args[0], args)'
EOF
  chmod 0755 "$root/init" "$root/enter-command"
  cat >"$root/drop-caps.py" <<'EOF'
import ctypes, os, sys

libc = ctypes.CDLL(None, use_errno=True)
libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
libc.prctl.restype = ctypes.c_int


def fail(message):
    sys.stderr.write(message + "\n")
    raise SystemExit(2)


# PR_CAPBSET_DROP is 24. Caps the kernel does not define return EINVAL (22).
# Any other failure, including EPERM, refuses to run the command.
for cap in range(41):
    ctypes.set_errno(0)
    if libc.prctl(24, cap, 0, 0, 0) != 0 and ctypes.get_errno() != 22:
        fail("capability bound drop failed for %s: %s" % (cap, ctypes.get_errno()))
# PR_SET_NO_NEW_PRIVS is 38.
if libc.prctl(38, 1, 0, 0, 0) != 0:
    fail("no_new_privs failed: %s" % ctypes.get_errno())


class Header(ctypes.Structure):
    _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]


class Data(ctypes.Structure):
    _fields_ = [
        ("effective", ctypes.c_uint32),
        ("permitted", ctypes.c_uint32),
        ("inheritable", ctypes.c_uint32),
    ]


header = Header(0x20080522, 0)
data = (Data * 2)()
libc.capset.argtypes = [ctypes.POINTER(Header), ctypes.POINTER(Data)]
libc.capset.restype = ctypes.c_int
if libc.capset(ctypes.byref(header), ctypes.cast(data, ctypes.POINTER(Data))) != 0:
    fail("capset failed: %s" % ctypes.get_errno())

# Stay PID 1 and run the command as a child. A test runner left as PID 1 does
# not reap grandchildren whose parents have exited, and kill(pid, 0) still
# succeeds for those zombies.
import signal

try:
    command = os.fork()
except OSError as error:
    fail("fork failed: %s" % error.errno)
if command == 0:
    try:
        os.setsid()
        os.execv("/init", ["/init"])
    finally:
        os._exit(127)


def forward(signum, _frame):
    try:
        os.kill(-command, signum)
    except OSError:
        pass


for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT):
    signal.signal(signum, forward)

exit_code = 1
while True:
    try:
        pid, status = os.waitpid(-1, 0)
    except InterruptedError:
        continue
    except ChildProcessError:
        break
    if pid != command:
        continue
    if os.WIFEXITED(status):
        exit_code = os.WEXITSTATUS(status)
    elif os.WIFSIGNALED(status):
        exit_code = 128 + os.WTERMSIG(status)
    break
while True:
    try:
        pid, _status = os.waitpid(-1, os.WNOHANG)
    except ChildProcessError:
        break
    if pid == 0:
        break
os._exit(exit_code)
EOF
}

# Longest virtual prefix first, so /opt/harness wins over a shorter prefix.
isolate_map_add() {
  virt_from+=("$1")
  virt_to+=("$2")
}

isolate_map_sort() {
  local n i j left right from to
  n="$(isolate_count virt_from)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    j=0
    while [[ "$((j + 1))" -lt "$n" ]]; do
      left="$(isolate_at virt_from "$j")"
      right="$(isolate_at virt_from "$((j + 1))")"
      if [[ "${#left}" -lt "${#right}" ]]; then
        virt_from[j]="$right"
        virt_from[j + 1]="$left"
        from="$(isolate_at virt_to "$j")"
        to="$(isolate_at virt_to "$((j + 1))")"
        virt_to[j]="$to"
        virt_to[j + 1]="$from"
      fi
      j=$((j + 1))
    done
    i=$((i + 1))
  done
}

isolate_translate() {
  local value="$1" i n virt real
  n="$(isolate_count virt_from)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    virt="$(isolate_at virt_from "$i")"
    real="$(isolate_at virt_to "$i")"
    if [[ "$value" == "$virt" ]]; then
      printf '%s' "$real"
      return 0
    fi
    if [[ "$value" == "$virt"/* ]]; then
      printf '%s' "${real}${value#"$virt"}"
      return 0
    fi
    i=$((i + 1))
  done
  printf '%s' "$value"
}

isolate_profile_quote() {
  local path="$1"
  case "$path" in
    *\"*|*\\*|*\)*|*'('*|*$'\n'*)
      echo "Refusing a sandbox path that cannot be quoted." >&2
      return 2
      ;;
  esac
  printf '%s' "$path"
}

isolate_darwin_allow() {
  local path
  path="$(isolate_profile_quote "$1")" || return 2
  darwin_reads+=("$path")
}

# Allow one executable or one library file. A directory allow would include
# neighboring credentials, so a selected tool never grants its prefix.
# Seatbelt checks the resolved file, not a symlink to it.
isolate_darwin_allow_file() {
  local path real i n existing
  [[ -e "$1" ]] || return 0
  real="$(isolate_realpath "$1" || true)"
  [[ -n "$real" && -f "$real" ]] || return 0
  path="$(isolate_profile_quote "$real")" || return 2
  n="$(isolate_count darwin_files)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    existing="$(isolate_at darwin_files "$i")"
    [[ "$existing" == "$path" ]] && return 0
    i=$((i + 1))
  done
  darwin_files+=("$path")
}

isolate_darwin_noted() {
  local path="$1" i n existing
  n="$(isolate_count darwin_noted)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    existing="$(isolate_at darwin_noted "$i")"
    [[ "$existing" == "$path" ]] && return 0
    i=$((i + 1))
  done
  return 1
}

# Print the directories where FILE tells dyld to look for @rpath libraries.
#
#   isolate_darwin_rpaths FILE EXECUTABLE_DIR
isolate_darwin_rpaths() {
  local line entry in_rpath="" commands
  command -v otool >/dev/null 2>&1 || return 0
  commands="$(otool -l "$1" 2>/dev/null || true)"
  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in
      "cmd LC_RPATH") in_rpath=1 ;;
      "cmd "*) in_rpath="" ;;
      "path "*)
        [[ -n "$in_rpath" ]] || continue
        entry="${line#path }"
        entry="${entry%% (offset *}"
        case "$entry" in
          @loader_path|@loader_path/*) entry="${1%/*}${entry#@loader_path}" ;;
          @executable_path|@executable_path/*) entry="$2${entry#@executable_path}" ;;
        esac
        [[ "$entry" != /* ]] || printf '%s\n' "$entry"
        ;;
    esac
  done <<< "$commands"
}

# Record the shared libraries the binary names, following symlinks and
# the libraries those files name. /usr and /System are already readable.
# Do not infer a prefix.
#
#   isolate_darwin_note_dependencies FILE [EXECUTABLE_DIR RPATHS]
#
# The recursion passes the last two: dyld searches the @rpath directories of
# every file on the way from the executable, one per line here.
isolate_darwin_note_dependencies() {
  local bin="$1" main="${2:-}" rpaths="${3:-}" real listing line dep dir
  [[ -e "$bin" ]] || return 0
  real="$(isolate_realpath "$bin" || true)"
  [[ -n "$real" && -f "$real" ]] || return 0
  if isolate_darwin_noted "$real"; then
    return 0
  fi
  darwin_noted+=("$real")
  case "${real##*/}" in
    libcrypto.*)
      # OpenSSL ends a program that is refused its configuration; a missing one
      # is fine. The library names the directory; nothing else there is allowed.
      dir="$(LC_ALL=C grep -a -o 'OPENSSLDIR: "[^"]*"' "$real" || true)"
      dir="${dir%%$'\n'*}"
      dir="${dir#*\"}"
      dir="${dir%\"}"
      [[ "$dir" != /* ]] || isolate_darwin_allow_file "$dir/openssl.cnf" || return 2
      ;;
  esac
  listing=""
  if command -v otool >/dev/null 2>&1; then
    listing="$(otool -L "$real" 2>/dev/null || true)"
  elif command -v ldd >/dev/null 2>&1; then
    listing="$(ldd "$real" 2>/dev/null || true)"
  fi
  [[ -n "$listing" ]] || return 0
  main="${main:-${real%/*}}"
  rpaths="$(isolate_darwin_rpaths "$real" "$main")"$'\n'"$rpaths"
  while IFS= read -r line; do
    if [[ "$line" == *"=>"* ]]; then
      dep="${line#*=>}"
    else
      dep="$line"
    fi
    dep="${dep%% (*}"
    dep="${dep#"${dep%%[![:space:]]*}"}"
    dep="${dep%"${dep##*[![:space:]]}"}"
    case "$dep" in
      @loader_path/*) dep="${real%/*}/${dep#*/}" ;;
      @executable_path/*) dep="${main}/${dep#*/}" ;;
      @rpath/*)
        # Like dyld, take the first directory that has it.
        while IFS= read -r dir; do
          if [[ -n "$dir" && -e "${dir}/${dep#*/}" ]]; then
            dep="${dir}/${dep#*/}"
            break
          fi
        done <<< "$rpaths"
        ;;
    esac
    case "$dep" in
      /usr/*|/System/*|/bin/*) ;;
      /*)
        isolate_darwin_allow_file "$dep" || return 2
        isolate_darwin_note_dependencies "$dep" "$main" "$rpaths" || return 2
        ;;
    esac
  done <<< "$listing"
}

# Allow Python's standard library and the libraries its extension modules
# link, not the install prefix.
isolate_darwin_allow_python_runtime() {
  local name="$1" bin stdlib dyn so
  case "$name" in
    python|python3|python3.*) ;;
    *) return 0 ;;
  esac
  bin="$(command -v "$name" 2>/dev/null || true)"
  [[ -n "$bin" && -x "$bin" ]] || return 0
  stdlib="$("$bin" -c 'import sysconfig; print(sysconfig.get_path("stdlib"))' 2>/dev/null || true)"
  [[ -n "$stdlib" && -d "$stdlib" ]] || return 0
  stdlib="$(cd "$stdlib" && pwd -P)" || return 0
  isolate_darwin_allow "$stdlib" || return 2
  local dep listing
  # Not a process substitution: the Linux sandbox has no /dev/fd.
  listing=$("$bin" -c '
import os, subprocess, sysconfig
stdlib = os.path.realpath(sysconfig.get_path("stdlib"))
dyn = os.path.join(stdlib, "lib-dynload")
pending = []
if os.path.isdir(dyn):
    pending.extend(
        os.path.join(dyn, name)
        for name in os.listdir(dyn)
        if os.path.isfile(os.path.join(dyn, name))
    )
seen = set()
while pending:
    path = pending.pop()
    try:
        real = os.path.realpath(path)
    except OSError:
        continue
    if real in seen or not os.path.isfile(real):
        continue
    seen.add(real)
    covered = real == stdlib or real.startswith(stdlib + os.sep) or real.startswith(("/usr/", "/System/", "/bin/"))
    if not covered:
        print(real)
    try:
        out = subprocess.check_output(["otool", "-L", real], text=True, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.CalledProcessError):
        continue
    for line in out.splitlines()[1:]:
        linked = line.strip().split(" (", 1)[0]
        if linked.startswith("/"):
            pending.append(linked)
' || true)
  while IFS= read -r dep; do
    [[ -n "$dep" ]] || continue
    isolate_darwin_allow_file "$dep" || return 2
  done <<< "$listing"
}

# Resolve developer tool launchers before entering Seatbelt. The shims
# need Xcode libraries outside the profile. Allow only the selected file.
isolate_darwin_launched_file() {
  case "$1" in
    python|python3|python3.*)
      "$1" -c 'import os, sys; print(os.path.realpath(sys.executable))' 2>/dev/null ;;
    git)
      [[ "$(command -v git)" == /usr/bin/git ]] || return 1
      xcrun --find git 2>/dev/null ;;
    *) return 1 ;;
  esac
}

# Seatbelt refuses setuid ps. This stand-in prints arguments, never the
# environment that follows them in the same buffer.
isolate_darwin_install_ps() {
  local py=""
  if [[ -e "$darwin_tools/python3" ]]; then
    py="$(isolate_realpath "$darwin_tools/python3" || true)"
  elif [[ -e "$darwin_tools/python" ]]; then
    py="$(isolate_realpath "$darwin_tools/python" || true)"
  fi
  [[ -n "$py" && -x "$py" ]] || return 0
  rm -f "$darwin_tools/ps" || return 2
  {
    printf '#!%s\n' "$py"
    cat << 'EOF'
import ctypes, struct, sys, time

lib = libc = ctypes.CDLL(None, use_errno=True)
PROC_ALL_PIDS = 1
PROC_PIDTBSDINFO = 3
INFO_SIZE = 136

def arguments(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value <= 4:
        return None
    buf = ctypes.create_string_buffer(size.value)
    size = ctypes.c_size_t(ctypes.sizeof(buf))
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return None
    data = buf.raw[: size.value]
    argc = struct.unpack_from("<i", data, 0)[0]
    if argc < 0 or argc > 4096:
        return None
    offset = 4
    while offset < len(data) and data[offset] != 0:
        offset += 1
    while offset < len(data) and data[offset] == 0:
        offset += 1
    args = []
    for _ in range(argc):
        if offset >= len(data):
            return None
        end = data.find(b"\0", offset)
        if end < 0:
            return None
        args.append(data[offset:end].decode("utf-8", "replace"))
        offset = end + 1
    return " ".join(args)

def info(pid):
    raw = ctypes.create_string_buffer(INFO_SIZE)
    if lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, raw, INFO_SIZE) != INFO_SIZE:
        return None
    data = raw.raw
    pid_v, ppid = struct.unpack_from("<II", data, 12)
    pgid = struct.unpack_from("<I", data, 100)[0]
    # proc_bsdinfo ends in pbi_start_tvsec and pbi_start_tvusec.
    started, micros = struct.unpack_from("<QQ", data, INFO_SIZE - 16)
    minutes, seconds = divmod(max(0, int(time.time() - started - micros / 1_000_000)), 60)
    hours, minutes = divmod(minutes, 60)
    days, hours = divmod(hours, 24)
    elapsed = f"{minutes:02}:{seconds:02}"
    if days or hours:
        elapsed = f"{hours:02}:{elapsed}"
    if days:
        elapsed = f"{days}-{elapsed}"
    status = struct.unpack_from("<I", data, 4)[0]
    comm = data[48:64].split(b"\0", 1)[0].decode("utf-8", "replace")
    command = arguments(pid_v)
    if not command:
        command = comm
    if status == 4:
        stat = "T"
    elif status == 5:
        stat = "Z"
    else:
        stat = "S"
    return {
        "pid": pid_v,
        "ppid": ppid,
        "pgid": pgid,
        "etime": elapsed if started else "",
        "stat": stat,
        "command": command,
        "args": command,
        "comm": comm,
    }

def all_pids():
    n = lib.proc_listpids(PROC_ALL_PIDS, 0, None, 0)
    if n <= 0:
        return []
    buf = ctypes.create_string_buffer(n)
    n = lib.proc_listpids(PROC_ALL_PIDS, 0, buf, n)
    if n <= 0:
        return []
    count = n // 4
    return [pid for pid in struct.unpack_from("<" + "I" * count, buf.raw) if pid]

def parse(argv):
    pids = []
    columns = []
    selected = False
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            break
        if not arg.startswith("-") or arg == "-":
            i += 1
            continue
        j = 1
        while j < len(arg):
            flag = arg[j]
            if flag in "axAeuwdfghjlmrsvc":
                j += 1
                continue
            if flag in ("p", "o"):
                rest = arg[j + 1 :]
                if rest == "":
                    i += 1
                    if i >= len(argv):
                        break
                    rest = argv[i]
                if flag == "p":
                    selected = True
                    pids.extend(part for part in rest.replace(" ", ",").split(",") if part)
                else:
                    columns.append(rest)
                break
            j += 1
        i += 1
    return selected, pids, columns

def main():
    selected, pids, columns = parse(sys.argv[1:])
    if not columns:
        columns = ["pid=", "command="]
    specs = []
    for column in columns:
        for part in column.split(","):
            part = part.strip()
            if part:
                specs.append(part)
    header = not all(spec.endswith("=") for spec in specs)
    keys = [spec[:-1] if spec.endswith("=") else spec for spec in specs]
    if selected:
        source = []
        for part in pids:
            try:
                source.append(int(part))
            except ValueError:
                pass
    else:
        source = all_pids()
    rows = []
    for pid in source:
        row = info(pid)
        if row is not None:
            rows.append(row)
    if not selected:
        rows.sort(key=lambda row: row["pid"])
    if header:
        print(" ".join(keys))
    for row in rows:
        print(" ".join(str(row.get(key, "")) for key in keys))
    if selected and not rows:
        return 1
    return 0

sys.exit(main())
EOF
  } >"$darwin_tools/ps" || return 2
  chmod 755 "$darwin_tools/ps" || return 2
}

# A second profile cannot be applied; run the command in the current one.
isolate_darwin_install_sandbox_exec() {
  rm -f "$darwin_tools/sandbox-exec" || return 2
  cat >"$darwin_tools/sandbox-exec" << 'EOF' || return 2
#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -f|-p|-D) shift 2 ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
exec "$@"
EOF
  chmod 755 "$darwin_tools/sandbox-exec" || return 2
}

# Materialize selected tools and the profile. Does not call sandbox-exec.
# Reads tools, ro_binds, and command from the caller. Sets darwin_home,
# darwin_tmp, darwin_tools, darwin_profile, and darwin_command.
isolate_darwin_prepare() {
  local src="$1" i n spec host dest name real path
  [[ -n "$src" && -d "$src" ]] || return 2
  # Seatbelt matches the resolved path. macOS's default TMPDIR (/var/folders)
  # and /tmp are symlinks into /private, so a rule naming the logical path
  # would deny every access to src, the home and the temp directory.
  src="$(cd "$src" && pwd -P)" || return 2
  darwin_files=()
  darwin_noted=()
  darwin_home="$(mktemp -d "${TMPDIR:-/tmp}/cursor-isolate-home.XXXXXX")"
  # Not "isolate": a launcher test rejects "late" in output that has this path.
  darwin_tmp="$(mktemp -d "${TMPDIR:-/tmp}/cursor-review-tmp.XXXXXX")"
  darwin_tools="$(mktemp -d "${TMPDIR:-/tmp}/cursor-isolate-tools.XXXXXX")"
  darwin_profile="$(mktemp "${TMPDIR:-/tmp}/cursor-isolate-profile.XXXXXX")"
  darwin_home="$(cd "$darwin_home" && pwd -P)" || return 2
  darwin_tmp="$(cd "$darwin_tmp" && pwd -P)" || return 2
  darwin_tools="$(cd "$darwin_tools" && pwd -P)" || return 2
  # Git's own template directory is unreadable here.
  mkdir -p "$darwin_tmp/git-templates" || return 2
  virt_from=()
  virt_to=()
  darwin_command=()
  darwin_reads=()
  isolate_map_add "/src" "$src"
  isolate_map_add "/tmp" "$darwin_tmp"
  isolate_map_add "/home/reviewer" "$darwin_home"
  isolate_map_add "/opt/tools" "$darwin_tools"
  n="$(isolate_count ro_binds)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    spec="$(isolate_at ro_binds "$i")"
    host="${spec%%:*}"
    dest="${spec#*:}"
    dest="/${dest#/}"
    [[ -d "$host" ]] || {
      echo "Read-only source is missing: $host" >&2
      return 2
    }
    host="$(cd "$host" && pwd -P)" || return 2
    isolate_map_add "$dest" "$host"
    isolate_darwin_allow "$host" || return 2
    i=$((i + 1))
  done
  isolate_map_sort
  n="$(isolate_count tools)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at tools "$i")"
    i=$((i + 1))
    isolate_darwin_allow_python_runtime "$name" || return 2
    real="$(isolate_tool_file "$name" || isolate_darwin_launched_file "$name" || true)"
    [[ -n "$real" ]] || continue
    ln -sfn "$real" "$darwin_tools/$name"
    isolate_darwin_allow_file "$real" || return 2
    isolate_darwin_note_dependencies "$real" || return 2
  done
  isolate_darwin_install_ps || return 2
  isolate_darwin_install_sandbox_exec || return 2
  for path in \
    /usr /bin /System /Library \
    /System/Volumes/Preboot/Cryptexes/OS \
    /System/Volumes/Preboot/Cryptexes/App \
    /private/etc /private/var/db/dyld /private/var/db/timezone /dev \
    "$src" "$darwin_home" "$darwin_tmp" "$darwin_tools"
  do
    isolate_darwin_allow "$path" || return 2
  done
  {
    echo '(version 1)'
    echo '(deny default)'
    echo '(allow process-exec)'
    echo '(allow process-fork)'
    echo '(allow signal (target same-sandbox))'
    echo '(allow file-ioctl)'
    echo '(allow file-read-metadata)'
    echo '(allow sysctl-read)'
    echo '(allow mach-lookup)'
    echo '(allow network*)'
    echo '(allow file-read*'
    # The root directory inode. A subpath of "/" would allow every file.
    echo '  (literal "/")'
    n="$(isolate_count darwin_reads)"
    i=0
    while [[ "$i" -lt "$n" ]]; do
      printf '  (subpath "%s")\n' "$(isolate_at darwin_reads "$i")"
      i=$((i + 1))
    done
    n="$(isolate_count darwin_files)"
    i=0
    while [[ "$i" -lt "$n" ]]; do
      printf '  (literal "%s")\n' "$(isolate_at darwin_files "$i")"
      i=$((i + 1))
    done
    echo ')'
    echo '(allow file-map-executable'
    n="$(isolate_count darwin_reads)"
    i=0
    while [[ "$i" -lt "$n" ]]; do
      printf '  (subpath "%s")\n' "$(isolate_at darwin_reads "$i")"
      i=$((i + 1))
    done
    n="$(isolate_count darwin_files)"
    i=0
    while [[ "$i" -lt "$n" ]]; do
      printf '  (literal "%s")\n' "$(isolate_at darwin_files "$i")"
      i=$((i + 1))
    done
    echo ')'
    echo '(allow file-write*'
    # Discarding output is ordinary shell use; the rest of /dev stays read-only.
    echo '  (literal "/dev/null")'
    printf '  (subpath "%s")\n' "$(isolate_profile_quote "$src")"
    printf '  (subpath "%s")\n' "$(isolate_profile_quote "$darwin_home")"
    printf '  (subpath "%s")\n' "$(isolate_profile_quote "$darwin_tmp")"
    echo ')'
  } >"$darwin_profile"
  n="$(isolate_count command)"
  [[ "$n" -gt 0 ]] || return 2
  i=0
  while [[ "$i" -lt "$n" ]]; do
    darwin_command+=("$(isolate_translate "$(isolate_at command "$i")")")
    i=$((i + 1))
  done
}

isolate_darwin_cleanup() {
  [[ -z "${darwin_home:-}" ]] || rm -rf "$darwin_home"
  [[ -z "${darwin_tmp:-}" ]] || rm -rf "$darwin_tmp"
  [[ -z "${darwin_tools:-}" ]] || rm -rf "$darwin_tools"
  [[ -z "${darwin_profile:-}" ]] || rm -f "$darwin_profile"
  darwin_home=""
  darwin_tmp=""
  darwin_tools=""
  darwin_profile=""
}

isolate_darwin() {
  local src="$1" status=0 i n name value translated
  local -a env_args=()
  darwin_home=""
  darwin_tmp=""
  darwin_tools=""
  darwin_profile=""
  trap isolate_darwin_cleanup EXIT
  isolate_darwin_prepare "$src" || return 2
  env_args=(
    "PATH=${darwin_tools}:/usr/bin:/bin:/usr/sbin"
    "TMPPREFIX=${darwin_tmp}/zsh"
    "HOME=${darwin_home}"
    "TMPDIR=${darwin_tmp}"
    "USER=reviewer"
    "LOGNAME=reviewer"
    "LANG=${LANG:-C.UTF-8}"
    "CI=1"
    "CURSOR_ISOLATE_SANDBOX=1"
    # Git's system config can be outside the readable trees.
    "GIT_CONFIG_NOSYSTEM=1"
    "GIT_ATTR_NOSYSTEM=1"
    "GIT_TEMPLATE_DIR=${darwin_tmp}/git-templates"
  )
  n="$(isolate_count env_names)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at env_names "$i")"
    value="${!name-}"
    env_args+=("$name=$value")
    i=$((i + 1))
  done
  n="$(isolate_count set_pairs)"
  i=0
  while [[ "$i" -lt "$n" ]]; do
    name="$(isolate_at set_pairs "$i")"
    value="${name#*=}"
    name="${name%%=*}"
    translated="$(isolate_translate "$value")"
    env_args+=("$name=$translated")
    i=$((i + 1))
  done
  set +e
  isolate_supervise "$src" sandbox-exec -f "$darwin_profile" env -i "${env_args[@]}" "${darwin_command[@]}"
  status=$?
  set -e
  isolate_darwin_cleanup
  trap - EXIT
  return "$status"
}

if [[ "$(uname -s)" == Darwin ]]; then
  isolate_prepare_tmpdir || true
fi

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  isolate_main "$@"
fi
