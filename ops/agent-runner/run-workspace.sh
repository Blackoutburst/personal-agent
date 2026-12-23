# The workspace of one agent run (#141, docs/AGENT-REACH.md). Not installed anywhere: the runner reads this file from its own
# release, which agents cannot see, and passes the text to `bash -c` inside the sandbox (src/agent-sandbox-ops.mjs).
#   prepare ROOT ID REPO URL BRANCH BASE HEAD [REVIEW_BRANCH REVIEW_HEAD]   a new repository for this run: ROOT/runs/ID.git
#           HEAD and REVIEW_HEAD: where the runner itself last saw these branches, - for never
#   start   ROOT ID TMP NAME BRANCH HEAD command...        in the run's own unit: new HOME, config and checkout, then the command
#   finish  ROOT ID REPO URL BRANCH                        the run's branch goes back to the store, its repository is deleted;
#                                                          BRANCH - : the run never started, there is nothing to save
# ROOT/repos/REPO.git is only a store for agent branches. Earlier runs can write there, so nothing in it is used but the
# branches: a fetch computes every object's hash again, and a branch is only continued or reviewed at the head the runner recorded.
# TMP is the unit's private /tmp, which systemd deletes with the unit.
# prepare and finish print one JSON line; start prints nothing on stdout unless it refuses.
# This text is an argument of a systemd unit, and systemd changes arguments: a variable in braces is replaced by the unit's
# environment unless a colon follows its name, and two dollar signs become one. So write $name, and BASHPID for the process number. Tested.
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
  repo=$1 url=$2 branch=$3 base=$4 known=$5 review=${6:-} reviewed=${7:--} store=$ROOT/repos/$1.git resumed=false found= own=
  cd / && mkdir -p "$ROOT/runs" "$ROOT/repos" && mkdir "$G" 2>/dev/null || stop EXISTS "the folder of this run exists already"
  trap '[ $? = 0 ] || rm -rf "$G"' EXIT
  git init --quiet --bare --template= "$G" || stop FAILED "no new repository"
  clean "$G" false "$url" || stop FAILED "no new repository"
  git --git-dir="$G" fetch --quiet --no-tags --no-write-fetch-head origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*' >&2 || stop FETCH_FAILED "git could not fetch the repository"
  if [ ! -d "$store" ]; then # made aside and renamed: another run may be making it at the same moment, and then that one counts
    git init --quiet --bare --template= "$store.$ID" && { mv -T "$store.$ID" "$store" 2>/dev/null || rm -rf "$store.$ID"; }
    [ -d "$store" ] || stop FAILED "no branch store"
  fi
  clean "$store" true "$url" || stop FAILED "no branch store"
  # This run's own branch and the reviewed one must arrive whole. The others are only there to look at.
  take() { git --git-dir="$G" fetch --quiet --no-tags --no-write-fetch-head "$store" "+refs/heads/$1:refs/heads/$1" >&2; }
  at() { git --git-dir="$G" rev-parse --verify --quiet "refs/heads/$1^{commit}"; }
  if has "$store" "refs/heads/$branch"; then take "$branch" && own=$(at "$branch") || stop DAMAGED "$branch in the store is damaged"; fi
  if [ "$known" != - ]; then
    [ -n "$own" ] || stop BRANCH_GONE "$branch is gone from the store; its last recorded commit is $known"
    [ "$own" = "$known" ] || stop BRANCH_CHANGED "$branch was changed outside its runs: it is at $own, recorded is $known. Not resumed"
    resumed=true
  elif [ -n "$own" ]; then
    # Nobody recorded this branch: planted, or older than the record. Never continued, but kept under a name of its own.
    found=$branch-found-${own:0:10}
    git --git-dir="$store" update-ref "refs/heads/$found" "$own" || stop FAILED "$branch was found without a record and could not be set aside"
  fi
  if [ -n "$review" ]; then
    take "$review" || stop NO_BRANCH "the branch to review is missing or damaged"
    [ "$reviewed" != - ] || stop NOT_RECORDED "$review has no recorded head, so no run is known to have made it. Not reviewed"
    [ "$(at "$review")" = "$reviewed" ] || stop BRANCH_CHANGED "$review was changed outside its runs: recorded is $reviewed. Not reviewed"
  fi
  take 'agent/*' || echo "other agent branches were not fetched" >&2
  if [ -n "$review" ]; then from=refs/heads/$review; elif [ $resumed = true ]; then from=refs/heads/$branch; else from=refs/remotes/origin/$base; fi
  head=$(git --git-dir="$G" rev-parse --verify --quiet "$from^{commit}") || stop NO_BASE "the base branch does not exist"
  git --git-dir="$G" update-ref "refs/heads/$branch" "$head" && git --git-dir="$G" symbolic-ref HEAD "refs/heads/$branch" || stop FAILED "could not set the branch"
  # Only for counting commits later; the merge fetches its own.
  git --git-dir="$store" fetch --quiet --no-tags --no-write-fetch-head "$G" '+refs/remotes/origin/*:refs/remotes/origin/*' >&2 || true
  printf '{"ok":true,"resumed":%s,"head":"%s","found":"%s"}\n' $resumed "$head" "$found" ;;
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
  repo=$1 url=$2 branch=$3 store=$ROOT/repos/$1.git head=
  cd / || exit 2
  [ ! -L "$G" ] || stop LINK "the repository of this run was replaced by a link; nothing was saved or deleted"
  if [ -d "$G" ]; then
    clean "$G" false "$url" && clean "$store" true "$url" || stop FAILED "no branch store"
    if [ "$branch" != - ]; then
      head=$(git --git-dir="$G" rev-parse --verify --quiet "refs/heads/$branch^{commit}") || stop NOT_SAVED "the repository of this run is damaged or its branch is gone; it is kept"
      git --git-dir="$store" fetch --quiet --no-tags --no-write-fetch-head "$G" "+refs/heads/$branch:refs/heads/$branch" >&2 || stop NOT_SAVED "the branch could not be saved; the repository of this run is kept"
    fi
    chmod -R u+rwX "$G" 2>/dev/null; rm -rf "$G"
  fi
  [ ! -e "$G" ] || stop FAILED "the repository of this run could not be deleted"
  printf '{"ok":true,"removed":true,"head":"%s"}\n' "$head" ;;
*) stop INVALID "unknown step" ;;
esac
