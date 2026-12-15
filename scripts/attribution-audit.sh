#!/bin/sh
# attribution-audit.sh — find code in our history that came from another fork
# without credit.
#
# Usage:
#   scripts/attribution-audit.sh <remote-or-url> [their-branch] [our-range]
#
#   <remote-or-url>  a configured remote name (e.g. `openbook`; uses the
#                    already-fetched refs/remotes/<remote>/<branch> — run
#                    `git fetch <remote>` first) OR a git URL (fetched into
#                    FETCH_HEAD for this run only; no refs are written).
#   [their-branch]   default: master
#   [our-range]      default: <theirs>..HEAD (commits on HEAD not in theirs,
#                    i.e. everything we did since the merge-base). Any
#                    rev-list range works, e.g. master..import/some-branch.
#
# Their side is always "their branch minus our tip" (commits since the
# merge-base). Merge commits are ignored on both sides.
#
# Checks (each match is then classified by the credit rules below):
#   1. Whole-commit patch equivalence (git patch-id --stable; the same test
#      `git cherry` / `git log --cherry-mark` use).
#   2. Per-file partial matches: per-file patch-id of every our/their commit
#      (one patch-id table per side, built in a single pass), plus post-image
#      blob equality (catches `git checkout <their-sha> -- file`, binaries
#      included, when the blob did not exist at the merge-base).
#   3. Line overlap heuristic: share of an our-commit's added non-trivial lines
#      (skips blank, brace-only, import/require, < 20 chars, and lines already
#      present anywhere in the merge-base tree) that also appear among their
#      added lines. >= 30% with >= 3 matching lines -> WARN for human review.
#   4. Trailer sanity: Based-on shas must resolve in their history (WARN if
#      unknown/not fetched or not on their branch); Co-authored-by should use
#      the <id>+<login>@users.noreply.github.com form (WARN otherwise). AI
#      co-author lines (anthropic.com) are ignored entirely.
#
# Credit rules for a match between our commit O and their commit T:
#   OK    O carries `(cherry picked from commit <T>)` or `Based-on: x/y@<T>`,
#         or a later commit on our side says `Credit-for: <O>` (late credit),
#         or O predates T (our commit time < their author time: they copied us).
#   WARN  O credits a person (Co-authored-by / Design-by / Idea-by /
#         Reported-by / Reviewed-by) or a different sha, but not T.
#   FLAG  no credit at all.
#
# Output: one line per finding (LEVEL our-sha their-sha file reason), then
# FLAG/WARN/OK counts. Exit 1 if any FLAG, 2 on usage/setup error, else 0.
#
# Limits: it only sees textual reuse. It cannot detect rewritten ideas,
# re-typed or reformatted code, or code from forks you did not point it at.
# Patch-id matches can be coincidental for tiny edits (e.g. one-line version
# bumps); the overlap check is a heuristic, not proof. Shas are prefix-matched
# (>= 7 chars). Requires only POSIX sh, awk and git.

set -u

die() { echo "attribution-audit: $*" >&2; exit 2; }

[ $# -ge 1 ] || die "usage: $0 <remote-or-url> [their-branch] [our-range]"
SRC=$1
BRANCH=${2:-master}
RANGE=${3:-}

git rev-parse --git-dir >/dev/null 2>&1 || die "not inside a git repository"

if git remote get-url "$SRC" >/dev/null 2>&1; then
  THEIRS=$(git rev-parse --verify -q "refs/remotes/$SRC/$BRANCH^{commit}") \
    || die "refs/remotes/$SRC/$BRANCH not found — run: git fetch $SRC"
  THEIR_LABEL="$SRC/$BRANCH"
else
  git fetch -q --no-tags "$SRC" "$BRANCH" || die "could not fetch $BRANCH from $SRC"
  THEIRS=$(git rev-parse --verify FETCH_HEAD^{commit}) || die "fetch gave no commit"
  THEIR_LABEL="$SRC $BRANCH"
fi

[ -n "$RANGE" ] || RANGE="$(git rev-parse --short "$THEIRS")..HEAD"
# shellcheck disable=SC2086
OURTIP=$(git rev-list -n 1 $RANGE 2>/dev/null) || die "bad range: $RANGE"
[ -n "$OURTIP" ] || OURTIP=$(git rev-parse HEAD)
MB=$(git merge-base "$OURTIP" "$THEIRS") || die "no merge-base between our tip and $THEIR_LABEL"

T=$(mktemp -d 2>/dev/null || mktemp -d -t attraudit) || die "mktemp failed"
trap 'rm -rf "$T"' EXIT INT TERM

START=$(date +%s)
# shellcheck disable=SC2086
OUR_N=$(git rev-list --no-merges --count $RANGE)
THEIR_N=$(git rev-list --no-merges --count "$THEIRS" --not "$OURTIP")

echo "attribution audit"
echo "  theirs : $THEIR_LABEL ($(git rev-parse --short "$THEIRS")), $THEIR_N commits since merge-base"
echo "  ours   : $RANGE ($OUR_N commits)"
echo "  base   : $(git rev-parse --short "$MB")"
echo

ourlog()   { git log --no-merges --no-renames "$@" $RANGE; }
theirlog() { git log --no-merges --no-renames "$@" "$THEIRS" --not "$OURTIP"; }

# --- patch tables -----------------------------------------------------------
# Split `git log -p` into one pseudo-commit per file, each with a synthetic
# 40-hex id, so a single `git patch-id` call yields per-file ids. Map file:
# n \t sha \t path \t usable(0/1). Unusable = binary, deletion, or no added lines.
SPLIT_AWK='
/^AUDITCOMMIT /{ flush(); cur=$2; next }
/^diff --git /{ flush(); n++; f=$0; sub(/^diff --git a\/.* b\//,"",f); bin=0; del=0; add=0
  printf "commit %040x\n", n > PATCH }
/^$/ { next }
n==0 { next }
/^Binary files / { bin=1 }
/^deleted file mode/ { del=1 }
/^\+/ && !/^\+\+\+ / { add++ }
{ print > PATCH }
function flush(){ if (n && !done[n]) { done[n]=1; print n "\t" cur "\t" f "\t" ((bin||del||add==0)?0:1) > MAP } }
END { flush() }'

build_tables() { # side
  side=$1
  if [ "$side" = our ]; then L=ourlog; else L=theirlog; fi
  $L -p --format='AUDITCOMMIT %H' | awk -v PATCH="$T/$side.filepatch" -v MAP="$T/$side.filemap" "$SPLIT_AWK"
  git patch-id --stable < "$T/$side.filepatch" > "$T/$side.filepid"
  awk 'NR==FNR{ if ($4==1) { s[$1]=$2; p[$1]=$3 } next }
       { k=$2; sub(/^0+/,"",k); n=0; for(i=1;i<=length(k);i++) n=n*16+index("0123456789abcdef",substr(k,i,1))-1
         if (n in s) print $1 "\t" s[n] "\t" p[n] }' FS='\t' "$T/$side.filemap" FS=' ' "$T/$side.filepid" > "$T/$side.file"
  $L -p --format='commit %H' | git patch-id --stable > "$T/$side.whole"
  $L --raw --no-abbrev --format='AUDITCOMMIT %H' | awk '
    /^AUDITCOMMIT /{cur=$2; next}
    /^:/ { split($0,a,"\t"); split(a[1],m," "); if (m[5]!="D" && m[4]!~/^0+$/) print m[4] "\t" cur "\t" a[2] }' > "$T/$side.blobs"
  $L --format='%H %ct %at' > "$T/$side.dates"
}
build_tables our
build_tables their
git ls-tree -r "$MB" | awk '{print $3}' > "$T/base.blobs"

# --- candidates: kind \t our \t their \t ourfile \t theirfile \t detail ------
awk -F' ' 'NR==FNR{ t[$1]=t[$1] " " $2; next }
  ($1 in t){ n=split(t[$1],a," "); for(i=1;i<=n;i++) if(a[i]!="") print "whole\t" $2 "\t" a[i] "\t-\t-\twhole commit is patch-identical" }' \
  "$T/their.whole" "$T/our.whole" > "$T/cand"
awk -F'\t' 'NR==FNR{ t[$1]=t[$1] "\n" $2 "\t" $3; next }
  ($1 in t){ n=split(t[$1],a,"\n"); for(i=1;i<=n;i++) if(a[i]!=""){ split(a[i],b,"\t"); print "file\t" $2 "\t" b[1] "\t" $3 "\t" b[2] "\tper-file patch identical" } }' \
  "$T/their.file" "$T/our.file" >> "$T/cand"
awk -F'\t' 'FILENAME==ARGV[1]{ base[$1]=1; next }
  FILENAME==ARGV[2]{ t[$1]=t[$1] "\n" $2 "\t" $3; next }
  (($1 in t) && !($1 in base)){ n=split(t[$1],a,"\n"); for(i=1;i<=n;i++) if(a[i]!=""){ split(a[i],b,"\t"); print "blob\t" $2 "\t" b[1] "\t" $3 "\t" b[2] "\tidentical file content (blob " substr($1,1,10) ")" } }' \
  "$T/base.blobs" "$T/their.blobs" "$T/our.blobs" >> "$T/cand"

# --- check 3: line overlap --------------------------------------------------
LINE_AWK='
function norm(s){ sub(/^[ \t]+/,"",s); sub(/[ \t\r]+$/,"",s); return s }
function trivial(s){
  if (length(s) < 20) return 1
  if (s ~ /^[][{}();,]+$/) return 1
  if (s ~ /^(import |export \* from|export \{[^}]*\} from|from [^ ]+ import |#include|using |require\(|(const|let|var) [A-Za-z0-9_${}, ]+ = require\()/) return 1
  return 0 }'
git grep -I -h -e '' "$MB" 2>/dev/null | awk "$LINE_AWK"'{ s=norm($0); if(!trivial(s)) print s }' | sort -u > "$T/base.lines"
theirlog -p --format='AUDITCOMMIT %H' | awk "$LINE_AWK"'
  /^AUDITCOMMIT /{cur=$2; next} /^\+\+\+ /{next}
  /^\+/{ s=norm(substr($0,2)); if(!trivial(s)) print cur "\t" s }' > "$T/their.lines"
ourlog -p --format='AUDITCOMMIT %H' | awk -v STATS="$T/overlap.stats" "$LINE_AWK"'
  FILENAME==ARGV[1]{ base[$0]=1; next }
  FILENAME==ARGV[2]{ i=index($0,"\t"); l=substr($0,i+1); if(!(l in th)) th[l]=substr($0,1,i-1); next }
  /^AUDITCOMMIT /{ out(); cur=$2; e=0; m=0; delete cnt; next }
  /^\+\+\+ /{next}
  /^\+/{ s=norm(substr($0,2)); if(trivial(s) || (s in base)) next; e++
         if (s in th){ m++; cnt[th[s]]++ } }
  function out(  k,best,bn){ if(cur=="" || e==0) return; best="-"; bn=0
    for(k in cnt) if(cnt[k]>bn){bn=cnt[k]; best=k}
    pct=int(m*100/e); print cur "\t" pct "\t" m "\t" e "\t" best > STATS
    if (pct>=30 && m>=3) print "overlap\t" cur "\t" best "\t-\t-\t" pct "% of " e " added lines (" m ") appear in their added lines" }
  END{ out() }' "$T/base.lines" "$T/their.lines" - >> "$T/cand"

# --- credits: our sha \t kind \t value --------------------------------------
# kinds: sha (cherry-pick / Based-on), person, creditfor (target our sha),
# basedon (for sanity), coauthor (for sanity)
git log --format='AUDITCOMMIT %H%n%B' "$OURTIP" | awk '
  /^AUDITCOMMIT /{cur=$2; next}
  { l=$0; ll=tolower(l) }
  ll ~ /^\(cherry picked from commit [0-9a-f]+\)/ { s=l; sub(/^.*commit /,"",s); sub(/\).*/,"",s); print cur "\tsha\t" s; next }
  ll ~ /^based-on:/ { s=l; sub(/^[^:]*:[ \t]*/,"",s); print cur "\tbasedon\t" s; if (s ~ /@[0-9a-fA-F]+/){ h=s; sub(/^.*@/,"",h); sub(/[^0-9a-fA-F].*$/,"",h); print cur "\tsha\t" tolower(h) } next }
  ll ~ /^credit-for:/ { s=l; sub(/^[^:]*:[ \t]*/,"",s); sub(/[^0-9a-fA-F].*$/,"",s); print cur "\tcreditfor\t" tolower(s); next }
  ll ~ /^(co-authored-by|design-by|idea-by|reported-by|reviewed-by):/ {
    if (ll ~ /anthropic\.com/) next
    s=l; sub(/^[^:]*:[ \t]*/,"",s); print cur "\tperson\t" s
    if (ll ~ /^co-authored-by:/) print cur "\tcoauthor\t" s }' > "$T/credits"

# --- classify -----------------------------------------------------------------
awk -F'\t' '
  function pre(a,b){ return length(a)>=7 && length(b)>=7 && (index(a,b)==1 || index(b,a)==1) }
  FILENAME==ARGV[1]{ split($0,d," "); oct[d[1]]=d[2]; next }
  FILENAME==ARGV[2]{ split($0,d," "); tat[d[1]]=d[3]; next }
  FILENAME==ARGV[3]{
    if ($2=="sha") shas[$1]=shas[$1] " " $3
    else if ($2=="person") person[$1]=1
    else if ($2=="creditfor") cf[$3]=cf[$3] " " substr($1,1,10)
    next }
  { kind=$1; o=$2; t=$3; of=$4; tf=$5; why=$6
    if (kind!="whole" && ((o SUBSEP t) in wholeseen)) next
    key=o SUBSEP t SUBSEP of; if (kind!="overlap" && (key in seen)) next; seen[key]=1
    if (kind=="whole") wholeseen[o SUBSEP t]=1
    if (kind=="overlap" && ((o SUBSEP t) in anyseen)) next
    anyseen[o SUBSEP t]=1
    lvl="FLAG"; note="no credit"
    n=split(shas[o],a," "); for(i=1;i<=n;i++) if (pre(a[i],t)) { lvl="OK"; note="credited " substr(a[i],1,10) }
    if (lvl!="OK") for (c in cf) if (pre(c,o)) { lvl="OK"; note="late credit via Credit-for in" cf[c] }
    if (lvl!="OK" && (o in oct) && (t in tat) && oct[o] < tat[t]) { lvl="OK"; note="ours predates theirs" }
    if (lvl=="FLAG" && (n>0 || (o in person))) { lvl="WARN"; note="has credit trailers but none name " substr(t,1,10) }
    if (kind=="overlap" && lvl=="FLAG") lvl="WARN"
    file=(of=="-") ? "-" : (of==tf ? of : of " <- " tf)
    printf "%-4s our=%s their=%s file=%s  [%s] %s; %s\n", lvl, substr(o,1,10), (t=="-"?"-":substr(t,1,10)), file, kind, why, note
  }' "$T/our.dates" "$T/their.dates" "$T/credits" "$T/cand" > "$T/findings"

# --- check 4: trailer sanity (only trailers on commits in our range) ------
# shellcheck disable=SC2086
git rev-list --no-merges $RANGE > "$T/our.shas"
awk -F'\t' 'NR==FNR{r[$1]=1; next} ($1 in r) && ($2=="basedon" || $2=="coauthor" || $2=="creditfor")' "$T/our.shas" "$T/credits" |
while IFS="$(printf '\t')" read -r o k v; do
  os=$(printf %.10s "$o")
  case $k in
    basedon)
      h=$(printf '%s' "$v" | sed -n 's/.*@\([0-9a-fA-F]\{7,\}\).*/\1/p')
      if [ -z "$h" ]; then echo "WARN our=$os their=- file=-  [trailer] Based-on has no @<sha>: $v"
      elif ! git cat-file -e "$h^{commit}" 2>/dev/null; then echo "WARN our=$os their=$(printf %.10s "$h") file=-  [trailer] Based-on sha not in local repo (not fetched?)"
      elif ! git merge-base --is-ancestor "$h" "$THEIRS"; then echo "WARN our=$os their=$(printf %.10s "$h") file=-  [trailer] Based-on sha is not on $THEIR_LABEL (other fork/branch?)"
      fi ;;
    coauthor)
      case $v in
        *'<'[0-9]*'+'*'@users.noreply.github.com>'*) : ;;
        *) echo "WARN our=$os their=- file=-  [trailer] Co-authored-by not in <id>+<login>@users.noreply.github.com form: $v" ;;
      esac ;;
    creditfor)
      if [ -z "$v" ] || ! git cat-file -e "$v^{commit}" 2>/dev/null; then
        echo "WARN our=$os their=- file=-  [trailer] Credit-for target does not resolve: ${v:-<empty>}"
      fi ;;
  esac
done >> "$T/findings"

{ grep "^FLAG" "$T/findings"; grep "^WARN" "$T/findings"; grep "^OK" "$T/findings"; } | awk '{print} /^FLAG/{f++} /^WARN/{w++} /^OK/{o++}
  END{ if(NR==0) print "(no matches)"; printf "\nsummary: FLAG %d  WARN %d  OK %d\n", f, w, o }'
sort -t "$(printf '\t')" -k2,2nr "$T/overlap.stats" 2>/dev/null | head -1 | awk -F'\t' '{printf "max line overlap: %s%% (%s/%s lines) in %s\n", $2, $3, $4, substr($1,1,10)}'
echo "runtime: $(( $(date +%s) - START ))s"

grep -q '^FLAG' "$T/findings" && exit 1
exit 0
