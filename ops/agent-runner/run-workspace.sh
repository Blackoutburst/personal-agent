# The workspace of one agent run (#141, docs/AGENT-REACH.md). Not installed anywhere: the runner reads this file from its own
# release, which agents cannot see, and passes the text to `bash -c` inside the sandbox (src/agent-sandbox-ops.mjs).
#   prepare ROOT ID REPO URL BRANCH BASE [REVIEW_BRANCH]   a new repository for this run: ROOT/runs/ID.git
#   start   ROOT ID TMP NAME BRANCH HEAD command...        in the run's own unit: new HOME, config and checkout, then the command
#   finish  ROOT ID REPO URL BRANCH                        the run's branch goes back to the store, its repository is deleted;
#                                                          BRANCH - : the run never started, there is nothing to save
# ROOT/repos/REPO.git is only a store for agent branches. Earlier runs can write there, so nothing in it is used but the
# branches: a fetch computes every object's hash again. TMP is the unit's private /tmp, which systemd deletes with the unit.
# prepare and finish print one JSON line; start prints nothing on stdout unless it refuses.
# This text is an argument of a systemd unit, and systemd changes arguments: a variable written as dollar, brace, name, brace is
# replaced by the unit's environment, and two dollar signs become one. So write $name, and BASHPID for the process number. Tested.
set -uo pipefail
umask 027
what=$1 ROOT=$2 ID=$3; shift 3
G=$ROOT/runs/$ID.git

stop() { printf '{"ok":false,"code":"%s","error":"%s"}\n' "$1" "$2"; exit 2; }
# Git reads a repository's config whoever wrote it, and runs commands named there. So write it new before every use, with a rename:
# another run may be reading the store.
clean() { # repository, bare?, url
  local new=$1/config.$ID.$BASHPID
  rm -rf "$1/config.worktree" "$1/hooks" && printf '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = %s\n[remote "origin"]\n\turl = %s\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' "$2" "$3" > "$new" \
    && { [ ! -d "$1/config" ] || rm -rf "$1/config"; } && mv -fT "$new" "$1/config"
}
has() { git --git-dir="$1" rev-parse --verify --quiet "$2^{commit}" > /dev/null; }

case $what in
prepare)
  repo=$1 url=$2 branch=$3 base=$4 review=${5:-} store=$ROOT/repos/$1.git resumed=false
  cd / && mkdir -p "$ROOT/runs" "$ROOT/repos" && mkdir "$G" 2>/dev/null || stop EXISTS "the folder of this run exists already"
  trap '[ $? = 0 ] || rm -rf "$G"' EXIT
  git init --quiet --bare --template= "$G" || stop FAILED "no new repository"
  clean "$G" false "$url" || stop FAILED "no new repository"
  git --git-dir="$G" fetch --quiet --no-tags --no-write-fetch-head origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*' >&2 || stop FETCH_FAILED "git could not fetch the repository"
  [ -d "$store" ] || git init --quiet --bare --template= "$store" || stop FAILED "no branch store"
  clean "$store" true "$url" || stop FAILED "no branch store"
  # This run's own branch and the reviewed one must arrive whole. The others are only there to look at.
  take() { git --git-dir="$G" fetch --quiet --no-tags --no-write-fetch-head "$store" "+refs/heads/$1:refs/heads/$1" >&2; }
  if has "$store" "refs/heads/$branch"; then take "$branch" || stop DAMAGED "the branch in the store is damaged"; resumed=true; fi
  if [ -n "$review" ]; then take "$review" || stop NO_BRANCH "the branch to review is missing or damaged"; fi
  take 'agent/*' || echo "other agent branches were not fetched" >&2
  if [ -n "$review" ]; then from=refs/heads/$review; elif [ $resumed = true ]; then from=refs/heads/$branch; else from=refs/remotes/origin/$base; fi
  head=$(git --git-dir="$G" rev-parse --verify --quiet "$from^{commit}") || stop NO_BASE "the base branch does not exist"
  git --git-dir="$G" update-ref "refs/heads/$branch" "$head" && git --git-dir="$G" symbolic-ref HEAD "refs/heads/$branch" || stop FAILED "could not set the branch"
  # Only for counting commits later; the merge fetches its own.
  git --git-dir="$store" fetch --quiet --no-tags --no-write-fetch-head "$G" '+refs/remotes/origin/*:refs/remotes/origin/*' >&2 || true
  printf '{"ok":true,"resumed":%s,"head":"%s"}\n' $resumed "$head" ;;
start)
  TMP=$1 name=$2 branch=$3 head=$4; shift 4
  umask 077
  # Private and new, or no run. The second look is for the real place only; the tests use a folder of their own.
  [ -z "$(ls -A "$TMP")" ] || stop NOT_FRESH "$TMP is not empty"
  [ "$TMP" != /tmp ] || grep -qE '^[0-9]+ [0-9]+ [0-9:]+ /(.*/)?systemd-private-[^ /]*/tmp /tmp ' /proc/self/mountinfo || stop NOT_PRIVATE "/tmp is shared with other units"
  mkdir "$TMP/home" "$TMP/claude" "$TMP/$name" && cd "$TMP/$name" || stop FAILED "no folders for this run"
  printf '[user]\n\tname = C-chan agents\n\temail = cchan-agents@blackoutburst.dev\n[init]\n\tdefaultBranch = main\n' > "$TMP/home/.gitconfig"
  printf 'gitdir: %s\n' "$G" > .git
  umask 027
  [ "$(git symbolic-ref HEAD)" = "refs/heads/$branch" ] && [ "$(git rev-parse HEAD)" = "$head" ] && git reset --quiet --hard >&2 || stop CHANGED "the checkout is not the prepared commit"
  exec "$@" ;;
finish)
  repo=$1 url=$2 branch=$3 store=$ROOT/repos/$1.git
  cd / || exit 2
  [ ! -L "$G" ] || stop LINK "the repository of this run was replaced by a link; nothing was saved or deleted"
  if [ -d "$G" ]; then
    clean "$G" false "$url" && clean "$store" true "$url" || stop FAILED "no branch store"
    if [ "$branch" != - ]; then
      has "$G" "refs/heads/$branch" || stop NOT_SAVED "the repository of this run is damaged or its branch is gone; it is kept"
      git --git-dir="$store" fetch --quiet --no-tags --no-write-fetch-head "$G" "+refs/heads/$branch:refs/heads/$branch" >&2 || stop NOT_SAVED "the branch could not be saved; the repository of this run is kept"
    fi
    chmod -R u+rwX "$G" 2>/dev/null; rm -rf "$G"
  fi
  [ ! -e "$G" ] || stop FAILED "the repository of this run could not be deleted"
  printf '{"ok":true,"removed":true}\n' ;;
*) stop INVALID "unknown step" ;;
esac
