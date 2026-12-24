# The workspace of one agent run (#141, docs/AGENT-REACH.md). Not installed anywhere: the runner reads this file from its own
# release, which agents cannot see, and passes the text to `bash -c` inside the sandbox (src/agent-sandbox-ops.mjs).
#   prepare ROOT ID REPO URL BRANCH BASE HEAD [REVIEW_BRANCH REVIEW_HEAD]   a new repository for this run: ROOT/runs/ID.git
#           HEAD and REVIEW_HEAD: where the runner itself last saw these branches, - for never
#   start   ROOT ID TMP NAME BRANCH HEAD URL command...    in the run's own unit: new HOME, config and checkout, then the command
#   save    ROOT ID REPO URL BRANCH [HEAD]                 the run's branch goes to the store; prints its head. With HEAD: only if it is there
#   remove  ROOT ID                                        the run's repository is deleted, after the runner wrote down that head
#   remove-old ROOT ID REPO NAME                           the worktree of a run from before #141
#   info    ROOT ID REPO BRANCH BASE                       a branch in the store: its head and commit count
#   bundle  ROOT ID REPO BRANCH                            a branch in the store, as a git bundle on stdout
#   check   ROOT ID REPO                                   the branches in the store that cannot be read whole, one per line
# ROOT/repos/REPO.git is only a store for agent branches. Earlier runs can write there, and git follows many files in a repository
# to other places (config, commondir, alternates, hooks). So git never runs on the store, nor on a run's repository after the run: view()
# makes a new repository from only their objects and refs, git reads that one, and the store is written with plain file copies.
# A fetch computes every object's hash again, and a branch is only continued or reviewed at the head the runner recorded.
# TMP and /tmp are the unit's private /tmp, which systemd deletes with the unit.
# All but start, bundle and check print one JSON line; start prints nothing on stdout unless it refuses, bundle says why on stderr.
# This text is an argument of a systemd unit, and systemd changes arguments: a variable in braces is replaced by the unit's
# environment unless a colon follows its name, and two dollar signs become one. So write $name, and BASHPID for the process number. Tested.
set -uo pipefail
umask 027
what=$1 ROOT=$2 ID=$3; shift 3
G=$ROOT/runs/$ID.git

T= made= store= V= head=
stop() { printf '{"ok":false,"code":"%s","error":"%s","kept":"%s"}\n' "$1" "$2" "$head"; exit 2; } # kept: the head as far as known by then; not "head", which only a success has
trap 'code=$?; [ -z "$T" ] || { chmod -R u+rwX "$T"; rm -rf "$T"; }; [ $code = 0 ] || [ -z "$made" ] || rm -rf "$G"' EXIT
# The config of a repository of ours, written new; with a rename, and without what would make git read another one.
clean() { # repository, bare?, url
  local new=$1/config.$ID.$BASHPID
  rm -rf "$1/config.worktree" "$1/hooks" "$1/commondir" && printf '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = %s\n[gc]\n\tauto = 0\n[remote "origin"]\n\turl = %s\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' "$2" "$3" > "$new" \
    && { [ ! -d "$1/config" ] || rm -rf "$1/config"; } && mv -fT "$new" "$1/config"
}
fresh() { git init --quiet --bare --template= "$1" && clean "$1" "$2" "$3"; } # new folder, bare?, url
fetch() { local into=$1; shift; git --git-dir="$into" -c fetch.unpackLimit=1 fetch --quiet --no-tags --no-write-fetch-head "$@" >&2; }
at() { git --git-dir="$1" rev-parse --verify --quiet "refs/heads/$2^{commit}"; }
# What somebody left in a repository, as data: a new repository with copies of its objects and its agent and origin refs, and nothing
# else. Fails when something in there is not a real file or folder. A ref without its commit is left out: it would stop every fetch.
# Refs first: then the objects of each of them are there too. Names that git refuses, or that cannot exist next to each other, are left
# out as well, because one of them stops every fetch: a leftover .lock, and agent branches that are not agent/<agent>/<name>.
view() { # repository, new folder
  local part='/[A-Za-z0-9_-]+([.][A-Za-z0-9_-]+)*' object='[.]/([0-9a-f]{2}/[0-9a-f]{38}|pack/pack-[0-9a-f]{40}[.](pack|idx))'
  [ ! -L "$1" ] && [ -d "$1/objects" ] && [ -z "$(find "$1/objects" "$1/refs" "$1/packed-refs" ! -type f ! -type d -print -quit 2>/dev/null)" ] && fresh "$2" true /nonexistent || return 1
  { (cd "$1" && LC_ALL=C grep -rsHxE '[0-9a-f]{40}' refs/heads/agent refs/remotes/origin | sed -E 's/^(.*):([0-9a-f]{40})$/\2 \1/'); cat "$1/packed-refs" 2>/dev/null; } \
    | LC_ALL=C grep -axE "[0-9a-f]{40} refs/(heads/agent$part$part|remotes/origin($part)+)" | LC_ALL=C grep -avE '[.]lock(/|$)' | awk '!seen[$2]++' > "$2/found"
  (cd "$1/objects" && find . -regextype posix-extended -type f -regex "$object" -print0 | xargs -0r cp -P --parents -t "$2/objects") >&2 \
    && git --git-dir="$2" cat-file --batch-check='%(objecttype) %(objectname) %(rest)' < "$2/found" | sed -n 's/^commit //p' > "$2/packed-refs"
}
scratch() { T=$(mktemp -d) && V=$T/store || stop FAILED "no temporary folder"; }
look() { store=$ROOT/repos/$1.git; [ -n "$T" ] || scratch; view "$store" "$V"; } # V: the store's view
# As look, for the steps that write; makes the store if there is none, aside and renamed: another run may be making it at the same moment.
open_store() { # repo, code
  mkdir -p "$ROOT/repos"; store=$ROOT/repos/$1.git
  if [ ! -e "$store" ] && [ ! -L "$store" ]; then git init --quiet --bare --template= "$store.$ID" && { mv -T "$store.$ID" "$store" 2>/dev/null || rm -rf "$store.$ID"; }; fi
  look "$1" || stop "$2" "the branch store $1.git is damaged, or has a link or an unreadable file in it; nothing in it was used or changed"
}
give() { # file, its place in the store
  local new=$store/incoming.$ID.$BASHPID
  mkdir -p "$(dirname "$store/$2")" && cp "$1" "$new" && mv -fT "$new" "$store/$2"
}
packs() ( # those V has and the store has not; the index last, as git does it
  cd "$V/objects/pack" || exit 1
  for idx in pack-*.idx; do
    pack=$(basename "$idx" .idx).pack
    [ ! -f "$pack" ] || { [ -f "$store/objects/pack/$pack" ] && [ -f "$store/objects/pack/$idx" ]; } || { give "$PWD/$pack" "objects/pack/$pack" && give "$PWD/$idx" "objects/pack/$idx"; } || exit 1
  done
)
aside() { mv "$store/$1" "$(mktemp -d "$store/aside.XXXXXX")/" 2>/dev/null; }
setref() { # ref, commit: only after packs. A folder in the ref's place, or a file in the place of a folder above it, is moved aside.
  # The check and the move in aside are two steps: two saves on one store at the same moment could move each other's new folder aside.
  # So the runner never runs two steps that write one store together (a queue per repo, src/agent-sandbox-ops.mjs, #146). No lock file here:
  # every run can write next to the store, and a file there is not something to trust.
  local at=$1
  [ ! -d "$store/$at" ] || aside "$at"
  while at=$(dirname "$at") && [ "$at" != refs ]; do [ ! -f "$store/$at" ] || aside "$at"; done
  printf '%s\n' "$2" > "$T/ref" && give "$T/ref" "$1"
}

case $what in
prepare)
  repo=$1 url=$2 branch=$3 base=$4 known=$5 review=${6:-} reviewed=${7:--} resumed=false found= own=
  cd / && mkdir -p "$ROOT/runs" && mkdir "$G" 2>/dev/null || stop EXISTS "the folder of this run exists already"
  made=yes
  fresh "$G" false "$url" || stop FAILED "no new repository"
  git --git-dir="$G" fetch --quiet --no-tags --no-write-fetch-head origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*' >&2 || stop FETCH_FAILED "git could not fetch the repository"
  open_store "$repo" STORE_DAMAGED
  # This run's own branch and the reviewed one must arrive whole. The others are only there to look at.
  take() { fetch "$G" "$V" "+refs/heads/$1:refs/heads/$1"; }
  if grep -q " refs/heads/$branch\$" "$V/packed-refs"; then take "$branch" && own=$(at "$G" "$branch") || stop DAMAGED "$branch in the store is damaged"; fi
  if [ "$known" != - ]; then
    [ -n "$own" ] || stop BRANCH_GONE "$branch is gone from the store; its last recorded commit is $known"
    [ "$own" = "$known" ] || stop BRANCH_CHANGED "$branch was changed outside its runs: it is at $own, recorded is $known. Not resumed"
    resumed=true
  elif [ -n "$own" ]; then
    # Nobody recorded this branch: planted, or older than the record. Never continued, but kept under a name of its own.
    found=$branch-found-${own:0:10}
    git --git-dir="$V" update-ref "refs/heads/$found" "$own" && setref "refs/heads/$found" "$own" || stop FAILED "$branch was found without a record and could not be set aside"
  fi
  if [ -n "$review" ]; then
    take "$review" || stop NO_BRANCH "the branch to review is missing or damaged"
    [ "$reviewed" != - ] || stop NOT_RECORDED "$review has no recorded head, so no run is known to have made it. Not reviewed"
    [ "$(at "$G" "$review")" = "$reviewed" ] || stop BRANCH_CHANGED "$review was changed outside its runs: recorded is $reviewed. Not reviewed"
  fi
  take 'agent/*' || echo "other agent branches were not fetched" >&2
  if [ -n "$review" ]; then from=refs/heads/$review; elif [ $resumed = true ]; then from=refs/heads/$branch; else from=refs/remotes/origin/$base; fi
  head=$(git --git-dir="$G" rev-parse --verify --quiet "$from^{commit}") || stop NO_BASE "the base branch does not exist"
  git --git-dir="$G" update-ref "refs/heads/$branch" "$head" && git --git-dir="$G" symbolic-ref HEAD "refs/heads/$branch" || stop FAILED "could not set the branch"
  # Only for counting commits later; the merge fetches its own. Pruned first: an old name can be in the way of a new one.
  fetch "$V" --prune "$G" '+refs/remotes/origin/*:refs/remotes/origin/*' && packs \
    && git --git-dir="$V" for-each-ref --format='%(refname) %(objectname)' refs/remotes/origin | while read -r ref commit; do setref "$ref" "$commit"; done || echo "the store did not get all of origin's branches" >&2
  printf '{"ok":true,"resumed":%s,"head":"%s","found":"%s"}\n' $resumed "$head" "$found" ;;
start)
  TMP=$1 name=$2 branch=$3 head=$4 url=$5; shift 5
  umask 077
  # Private and new, or no run. The second look is for the real place only; the tests use a folder of their own.
  [ -z "$(ls -A "$TMP")" ] || stop NOT_FRESH "$TMP is not empty"
  [ "$TMP" != /tmp ] || grep -qE '^[0-9]+ [0-9]+ [0-9:]+ /(.*/)?systemd-private-[^ /]*/tmp /tmp ' /proc/self/mountinfo || stop NOT_PRIVATE "/tmp is shared with other units"
  mkdir "$TMP/home" "$TMP/claude" "$TMP/$name" && cd "$TMP/$name" || stop FAILED "no folders for this run"
  printf '[user]\n\tname = C-chan agents\n\temail = cchan-agents@blackoutburst.dev\n[init]\n\tdefaultBranch = main\n' > "$TMP/home/.gitconfig"
  printf 'gitdir: %s\n' "$G" > .git
  umask 027
  clean "$G" false "$url" || stop CHANGED "the repository of this run is not usable"
  [ "$(git symbolic-ref HEAD)" = "refs/heads/$branch" ] && [ "$(git rev-parse HEAD)" = "$head" ] && git reset --quiet --hard >&2 || stop CHANGED "the checkout is not the prepared commit"
  exec "$@" ;;
save)
  repo=$1 url=$2 branch=$3 expected=${4:-}
  cd / || exit 2
  [ ! -L "$G" ] || stop LINK "the repository of this run was replaced by a link; nothing was saved or deleted"
  [ -d "$G" ] || stop GONE "the repository of this run is gone, and its work with it"
  scratch
  view "$G" "$T/run" && head=$(at "$T/run" "$branch") || stop NOT_SAVED "the repository of this run is damaged or its branch is gone; it is kept"
  [ -z "$expected" ] || [ "$head" = "$expected" ] || stop BRANCH_CHANGED "the kept repository is at $head, expected is $expected; nothing was saved"
  open_store "$repo" NOT_SAVED
  # Read back whole into an empty repository, as the next run will: only then may this run's repository go.
  fetch "$V" "$T/run" "+refs/heads/$branch:refs/heads/$branch" && fresh "$T/check" true "$url" && fetch "$T/check" "$V" "refs/heads/$branch:refs/heads/$branch" && [ "$(at "$T/check" "$branch")" = "$head" ] \
    && packs && setref "refs/heads/$branch" "$head" || stop NOT_SAVED "the branch could not be saved; the repository of this run is kept"
  printf '{"ok":true,"head":"%s"}\n' "$head" ;;
remove)
  [ ! -L "$G" ] || stop LINK "the repository of this run was replaced by a link; nothing was deleted"
  chmod -R u+rwX "$G" 2>/dev/null; rm -rf "$G"
  [ ! -e "$G" ] || stop FAILED "the repository of this run could not be deleted"
  printf '{"ok":true}\n' ;;
remove-old)
  old=$ROOT/worktrees/$1/$2
  chmod -R u+rwX "$old" 2>/dev/null; rm -rf "$old" "$ROOT/repos/$1.git/worktrees/$2" # the second: git's note of it, or an older release could not make it again
  [ ! -e "$old" ] || stop FAILED "the worktree could not be deleted"
  printf '{"ok":true}\n' ;;
info)
  look "$1" || stop STORE_DAMAGED "the branch store $1.git is missing or damaged, or has a link or an unreadable file in it"
  head=$(at "$V" "$2") || stop NO_BRANCH "$2 is not in the store"
  commits=$(git --git-dir="$V" rev-list --count "refs/remotes/origin/$3..refs/heads/$2" 2>/dev/null) || commits=null
  printf '{"ok":true,"head":"%s","commits":%s}\n' "$head" "$commits" ;;
bundle)
  look "$1" && git --git-dir="$V" bundle create --quiet - "refs/heads/$2" || stop NO_BRANCH "$2 could not be read from the store" >&2 ;;
check)
  look "$1" || stop STORE_DAMAGED "the branch store $1.git is missing or damaged, or has a link or an unreadable file in it"
  while read -r commit ref; do
    grep -qxF "$commit $ref" "$V/packed-refs" && git --git-dir="$V" bundle create --quiet - "$ref" > /dev/null 2>&1 || echo "damaged: $ref $commit"
  done < "$V/found"
  echo "$(wc -l < "$V/found") branches read" ;;
*) stop INVALID "unknown step" ;;
esac
