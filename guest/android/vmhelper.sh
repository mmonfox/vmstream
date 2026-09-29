#!/system/bin/sh
TTY=${VMHELPER_TTY:-/dev/ttyS0}
TMP=${TMPDIR:-/data/local/tmp}/vmhelper.xml

dump() {
  if [ -n "$VMHELPER_DUMP" ]; then eval "$VMHELPER_DUMP"; return; fi
  for try in 1 2; do
    rm -f "$TMP"
    uiautomator dump "$TMP" >/dev/null 2>&1
    [ -s "$TMP" ] && { cat "$TMP"; return; }
    sleep 1
  done
}

xmlesc() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g" -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

nodes() {
  dump | sed 's/<node /\
<node /g' | grep '^<node '
}

find_box() {
  want=$(xmlesc "$1")
  all=$(nodes)
  pick=''
  for pat in "text=\"$want\"" "content-desc=\"$want\"" "text=\"$want" "content-desc=\"$want"; do
    hits=$(printf '%s\n' "$all" | grep -i -F -- "$pat")
    [ -z "$hits" ] && continue
    pick=$(printf '%s\n' "$hits" | grep -F 'clickable="true"' | head -n 1)
    [ -z "$pick" ] && case $pat in *\") pick=$(printf '%s\n' "$hits" | head -n 1) ;; esac
    [ -n "$pick" ] && break
  done
  [ -z "$pick" ] && return
  b=$(printf '%s' "$pick" | sed -n 's/.*bounds="\[\([0-9]*\),\([0-9]*\)\]\[\([0-9]*\),\([0-9]*\)\]".*/\1 \2 \3 \4/p')
  [ -z "$b" ] && return
  set -- $b
  [ "$3" -le "$1" ] || [ "$4" -le "$2" ] && return
  cls=$(printf '%s' "$pick" | sed -n 's/.* class="\([^"|]*\)".*/\1/p')
  txt=$(printf '%s' "$pick" | sed -n 's/.* text="\([^"]*\)".*/\1/p')
  [ -z "$txt" ] && txt=$(printf '%s' "$pick" | sed -n 's/.* content-desc="\([^"]*\)".*/\1/p')
  txt=$(printf '%s' "$txt" | sed -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&amp;/\&/g')
  echo "$1 $2 $(($3 - $1)) $(($4 - $2)) ${cls:-view}|$txt"
}

answer() {
  line=$1 tag=''
  case $line in
    '#'*' '*) tag="${line%% *} "; line=${line#* } ;;
  esac
  case $line in
    PING|ping) out='PONG vmhelper-android 1' ;;
    'FIND '*|'find '*)
      name=${line#* }
      box=''
      [ -n "$name" ] && box=$(find_box "$name")
      if [ -n "$box" ]; then out="BOX $box"; else out='NONE'; fi ;;
    'TIME '*|'time '*)
      secs=${line#* }
      out=ERR
      case $secs in
        ''|*[!0-9]*) ;;
        *) if [ "$secs" -ge 1577836800 ] 2>/dev/null; then
             stamp=$(date -u -d "@$secs" +%m%d%H%M%Y.%S 2>/dev/null) &&
               ${VMHELPER_SETDATE:-date -u} "$stamp" >/dev/null 2>&1 && out=OK
           fi ;;
      esac ;;
    *) out='ERR' ;;
  esac
  printf '%s%s\n' "$tag" "$out"
}

[ "$1" = --answer ] && { shift; answer "$*"; exit; }

stty -F "$TTY" 115200 raw -echo -iuclc 2>/dev/null
while :; do
  while IFS= read -r req; do
    answer "$(printf '%s' "$req" | tr -d '\r')"
  done <"$TTY" >"$TTY"
  sleep 2
done
