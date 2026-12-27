#!/usr/bin/env bash
# The final call is deliberately last so a truncated curl pipe cannot start installation.
set -euo pipefail
umask 077
repo=Krrish2004/codex-ultracode
app="$HOME/.local/share/codex-dynamic-workflows"
bindir="$HOME/.local/bin"
config=${CODEX_HOME:-"$HOME/.codex"}
state="$HOME/.local/share/codex-ultracode-installer"
fail() { echo "Ultracode: $*" >&2; exit 1; }
fetch() { curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$1" -o "$2"; }

package() {
  local file="$stage/$1.tgz"
  fetch "https://registry.npmjs.org/$2.tgz" "$file"
  [[ $(openssl dgst -sha512 -binary "$file" | openssl base64 -A) == "$3" ]] || fail "Checksum mismatch for $1"
  mkdir -p "$stage/$1"
  tar xzf "$file" -C "$stage/$1" --strip-components=1
  rm "$file"
}

exists() { [[ -e $1 || -L $1 ]]; }

# Keep rollback sources until the final, atomic config edit succeeds. Never
# overwrite a conflicting file, including a symlink whose target is missing.
from=()
to=()
move_file() {
  exists "$2" && fail "Unexpected file at $2"
  mv -nT -- "$1" "$2"
  exists "$1" && fail "Could not move $1 to $2"
  from+=("$1")
  to+=("$2")
}

cleanup() {
  local i failed=false
  for ((i=${#from[@]}-1; i>=0; --i)); do
    if ! mv -nT -- "${to[i]}" "${from[i]}" || exists "${to[i]}"; then
      failed=true
    fi
  done
  if [[ $failed == true ]]; then
    echo "Could not finish rollback. Recovery files retained in $stage and $state/original" >&2
  else
    rm -rf -- "$stage"
  fi
}

links() {
  local apply=$1
  if [[ $stock != "$bindir/codex-stock" ]]; then
    "$apply" "$bindir/codex-stock" "$stock" stock
  fi
  "$apply" "$bindir/codex-workflow" "$app/bin/workflow" workflow
  "$apply" "$bindir/codex-ultra" "$app/bin/codex-ultra" ultra
  "$apply" "$config/skills/ultracode" "$app/skills/ultracode" ultra-skill
  "$apply" "$config/skills/codex-dynamic-workflows" "$app/skills/codex-dynamic-workflows" workflow-skill
  "$apply" "$bindir/codex" "$app/bin/codex-default" codex
}

check_link() {
  local dest=$1 target=$2 key=$3
  if [[ $managed == true ]]; then
    if exists "$dest" && [[ $(readlink "$dest" || true) != "$target" ]]; then
      fail "Modified since install: $dest. Move it aside before retrying."
    fi
  elif exists "$state/original/$key"; then
    fail "Existing backup needs attention: $state/original/$key"
  fi
}

preflight() {
  local candidate standalone="$config/packages/standalone/current/bin/codex"
  managed=false
  if exists "$state/stock" || exists "$app/.ultracode-managed" || exists "$state/owned" || exists "$state/config"; then
    [[ -f $state/stock && -f $state/owned && -f $state/config && -f $app/.ultracode-managed && ! -L $app ]] ||
      fail "Incomplete installation. Check $state and $app before retrying."
    managed=true
    stock=$(cat "$state/stock")
    [[ $stock == /* ]] || fail "Invalid saved Codex path"
  else
    if exists "$state/original/app"; then fail "Existing backup needs attention: $state/original/app"; fi
    candidate=$(type -P codex || true)
    stock="$app/$vendor/bin/codex"
    if [[ -x $bindir/codex-stock && -f $bindir/codex-stock ]]; then
      # Leave both real binaries and relative symlinks at their original path.
      stock="$bindir/codex-stock"
      if [[ -L $stock && $stock -ef $bindir/codex ]]; then
        candidate=$(readlink "$stock")
        if [[ $candidate != /* ]]; then candidate="$bindir/$candidate"; fi
        if [[ $(realpath -ms "$candidate") == "$bindir/codex" ]]; then
          if [[ ! -L $bindir/codex ]]; then stock="$state/original/codex"
          elif [[ $stock -ef $standalone ]]; then stock=$standalone
          else stock=$(realpath "$stock")
          fi
        fi
      fi
    elif [[ -n $candidate && ! $candidate -ef $app/bin/codex-default ]]; then
      if [[ $candidate -ef $bindir/codex && ! -L $bindir/codex ]]; then
        stock="$state/original/codex"
      elif [[ $candidate -ef $standalone ]]; then
        stock=$standalone
      elif [[ $candidate -ef $bindir/codex ]]; then
        stock=$(realpath "$candidate")
      else
        stock=$(realpath -ms "$candidate")
      fi
    elif [[ -x $standalone ]]; then
      stock=$standalone
    fi
  fi
  links check_link
}

link_file() {
  local dest=$1 target=$2 key=$3
  if [[ $managed == true ]]; then
    if exists "$dest"; then return; fi
  elif exists "$dest"; then
    move_file "$dest" "$state/original/$key"
  fi
  ln -s "$target" "$stage/new-$key"
  move_file "$stage/new-$key" "$dest"
  echo "$key" >> "$stage/new-owned"
}

unlink_file() {
  local dest=$1 key=$3
  grep -Fxq "$key" "$state/owned" || return 0
  if exists "$dest"; then move_file "$dest" "$stage/removed-$key"; fi
  if exists "$state/original/$key"; then move_file "$state/original/$key" "$dest"; fi
}

edit_path() {
  local action=$1 rc path file line='export PATH="$HOME/.local/bin:$PATH" # codex-ultracode PATH'
  for rc in .bashrc .profile .zshrc; do
    path="$HOME/$rc"
    if [[ $rc == .zshrc && ! -f $path && ${SHELL:-} != */zsh ]]; then continue; fi
    if exists "$path"; then
      [[ -f $path ]] || fail "Expected a regular file at $path"
      path=$(realpath "$path")
    fi
    file="$stage/new-$rc"
    if [[ $action == install ]]; then
      if grep -qsFx "$line" "$path"; then continue; fi
      if exists "$path"; then
        cp -p "$path" "$file"
        if [[ -s $file && -n $(tail -c1 "$file") ]]; then printf '\n' >> "$file"; fi
      else
        echo "created-$rc" >> "$stage/new-owned"
      fi
      printf '%s\n' "$line" >> "$file"
      echo "$rc" >> "$stage/new-owned"
    else
      grep -Fxq "$rc" "$state/owned" && grep -qsFx "$line" "$path" || continue
      cp -p "$path" "$file"
      sed -i '/^export PATH="\$HOME\/\.local\/bin:\$PATH" # codex-ultracode PATH$/d' "$file"
    fi
    if exists "$path"; then move_file "$path" "$stage/old-$rc"; fi
    if [[ $action == uninstall && ! -s $file ]] && grep -Fxq "created-$rc" "$state/owned"; then continue; fi
    move_file "$file" "$path"
  done
}

uninstall() {
  [[ $managed == true ]] || fail "No managed install found"
  links unlink_file
  edit_path uninstall
  move_file "$app" "$stage/removed"
  if exists "$state/original/app"; then move_file "$state/original/app" "$app"; fi
  for key in owned stock config; do move_file "$state/$key" "$stage/old-$key"; done
  "$stage/removed/runtime/bin/bun" --no-env-file "$stage/removed/bin/configure.mjs" uninstall
  from=()
  echo "Removed Ultracode. Codex login and workflow history were kept."
}

install_main() {
  [[ $(uname -sm) == "Linux x86_64" ]] || fail "Requires x86-64 Linux. See docs/installation.md."
  [[ ! -f $app/.portable.json ]] || fail "Uninstall the portable integration before native setup."
  mkdir -p "$state/original" "$bindir"
  exec 9>"$state/lock"
  flock -n 9 || fail "An installation is already running"
  stage=$(mktemp -d "$state/stage.XXXXXXXX")
  trap cleanup EXIT
  config=$(realpath -m "$config")
  export CODEX_HOME="$config"
  local vendor="node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl"
  preflight
  if [[ -f $state/config && $(cat "$state/config") != "$config" ]]; then fail "Use the original CODEX_HOME"; fi
  case ${1:-} in
    --uninstall) uninstall; return ;;
    --local|--package) source_dir=$(pwd -P) ;;
    "") source_dir= ;;
    *) fail "Options: --local or --uninstall" ;;
  esac
  if ! command -v tmux >/dev/null || ! command -v openssl >/dev/null; then
    command -v apt-get >/dev/null || fail "Install tmux and openssl first"
    local elevate=()
    if (( EUID )); then elevate=(sudo); fi
    "${elevate[@]}" apt-get update
    "${elevate[@]}" apt-get install -y tmux openssl
  fi
  local next="$stage/app"
  mkdir -p "$next/runtime/bin"
  echo "Preparing Codex Ultracode..."
  if [[ ${1:-} == --package ]]; then
    # npx must install the selected version, including its own dependency lock.
    cp -a "$source_dir"/{bin,docs,examples,skills,src,web-src,tsconfig.json,tsconfig.web.json,vite.config.ts,workflows,native,install.sh,package.json,LICENSE,README.md} "$next/"
    if [[ -f $source_dir/package-lock.json ]]; then
      cp "$source_dir/package-lock.json" "$next/package-lock.json"
    else
      cp "$source_dir/dist/install-lock.json" "$next/package-lock.json"
    fi
  elif [[ -n $source_dir ]]; then
    cp -a "$source_dir"/{bin,docs,examples,skills,src,tests,web-src,workflows,native,install.sh,package*.json,tsconfig*.json,vite.config.ts,LICENSE,README.md} "$next/"
  else
    fetch "https://codeload.github.com/$repo/tar.gz/refs/heads/main" "$stage/source.tgz"
    tar xzf "$stage/source.tgz" -C "$next" --strip-components=1
  fi
  cd "$next"
  package node node-linux-x64/-/node-linux-x64-24.14.0 'BW+LjMox8A7Dh632x6aMw793/davUra1+JatUmW9abd62tlpzpTQGVL2ZqTRC2WNjnGyh91eWxZOpZOy4AK7KA=='
  package bun @oven/bun-linux-x64-baseline/-/bun-linux-x64-baseline-1.4.0 'bX4PG7rWFkBL9laVJP8ESdQxkngLUyUiDEgYKohY+WtGQ2n8GSlA/2S5o394eEnacjQ/WC8+gebali7KoNvEpw=='
  package npm npm/-/npm-11.11.0 '82gRxKrh/eY5UnNorkTFcdBQAGpgjWehkfGVqAGlJjejEtJZGGJUqjo3mbBTNbc5BTnPKGVtGPBZGhElujX5cw=='
  mv "$stage/node/bin/node" "$stage/bun/bin/bun" runtime/bin/
  export PATH="$next/runtime/bin:$bindir:$PATH"
  echo "Building the CLI and viewer..."
  node "$stage/npm/bin/npm-cli.js" ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
  node "$stage/npm/bin/npm-cli.js" run build
  chmod 755 bin/codex-default bin/codex-ultra bin/workflow install.sh dist/cli.js
  mkdir -p "$config"
  "$vendor/bin/codex" --version
  fetch https://github.com/openai/codex/releases/download/rust-v0.180.0/codex-exec-server-x86_64-unknown-linux-musl.tar.gz "$stage/server.tgz"
  echo "dc8de0927af39185520bdbdba8c30854dc33ba1c609da7708d6ac2b91f7deab8  $stage/server.tgz" | sha256sum -c -
  tar xzf "$stage/server.tgz" -C "$stage"
  install -m755 "$stage/codex-exec-server-x86_64-unknown-linux-musl" "$vendor/bin/codex-exec-server"
  if dpkg --compare-versions "$(getconf GNU_LIBC_VERSION | cut -d' ' -f2)" ge 2.39; then
    echo "Installing native workflow cards..."
    if [[ -n $source_dir && -f $source_dir/ultracode-native-linux-x64-v4.tar.gz ]]; then
      cp "$source_dir/ultracode-native-linux-x64-v4.tar.gz" "$stage/native.tgz"
    else
      fetch "https://github.com/$repo/releases/download/native-0.180.0/ultracode-native-linux-x64-v4.tar.gz" "$stage/native.tgz"
    fi
    echo "e808f91f8e8e50915a7c1df00d21d60526ee2371843a2a88792127166ac467bc  $stage/native.tgz" | sha256sum -c -
    tar xzf "$stage/native.tgz" native/bin/codex
    ln -s "../../$vendor/bin/codex-code-mode-host" native/bin/
    ln -s "../../$vendor/bin/codex-exec-server" native/bin/
    native/bin/codex --version
  else
    echo "Using stock Codex rendering (native cards require glibc 2.39)."
  fi
  CODEX_WORKFLOW_HOME="$stage/check" node dist/cli.js demo --json > "$stage/check.json"
  node -e 'const r=require(process.argv[1]); if(r.stats.agentCount!==5 || r.stats.failures.length) process.exit(1)' "$stage/check.json"
  mkdir -p "$config/skills"
  touch .ultracode-managed
  if [[ -f $app/bin/codex-ultra.config.toml ]]; then cp -p "$app/bin/codex-ultra.config.toml" bin/; fi
  cd "$state"
  links check_link
  if [[ $managed == true ]]; then
    move_file "$app" "$stage/previous"
    cp "$state/owned" "$stage/new-owned"
  elif exists "$app"; then
    move_file "$app" "$state/original/app"
  fi
  move_file "$next" "$app"
  links link_file
  [[ -f $bindir/codex-stock && -x $bindir/codex-stock && ! $bindir/codex-stock -ef $bindir/codex ]] ||
    fail "Cannot use $stock as stock Codex"
  edit_path install
  printf '%s\n' "$stock" > "$stage/new-stock"
  printf '%s\n' "$config" > "$stage/new-config"
  for key in owned stock config; do
    if [[ $managed == true ]]; then move_file "$state/$key" "$stage/old-$key"; fi
    move_file "$stage/new-$key" "$state/$key"
  done
  "$app/runtime/bin/bun" --no-env-file "$app/bin/configure.mjs" install
  from=()
  echo 'Installed. Open a new terminal and run codex. For first-time authentication run codex login.'
}
install_main "$@"
