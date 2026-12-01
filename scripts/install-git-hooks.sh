#!/bin/sh
# Point this clone's hooks at scripts/git-hooks. Does not change git config.
# Every worktree of a clone shares its one hooks folder, so the hooks point at the main checkout's scripts and this runs
# only there: from a linked worktree it would point them into a folder that goes away with that worktree, and a push
# would then go out without the pre-push hook's leak scan.
set -eu
gitdir=$(cd "$(git rev-parse --git-dir)" && pwd -P)
common=$(cd "$(git rev-parse --git-common-dir)" && pwd -P)
if [ "$gitdir" != "$common" ]; then
  echo "install-git-hooks: run this from the main checkout ($(dirname "$common")); the hooks are shared by every worktree of this clone" >&2
  exit 1
fi
root=$(git rev-parse --show-toplevel)
hooks=$(git rev-parse --git-path hooks)
mkdir -p "$hooks"
link() {
  src=$root/scripts/git-hooks/$1
  dest=$hooks/$1
  if [ "$(readlink -f "$src")" = "$(readlink -f "$dest")" ]; then
    echo "installed $dest"
    return 0
  fi
  ln -sfn "$src" "$dest"
  echo "installed $dest"
}
link pre-push
link commit-msg
