#!/bin/bash
# A LOGIN SHELL THAT IS NOT POSIX, for the ssh cells (the fake ssh runs it as `<it> -c <command>`
# when FAKE_SSH_SHELL names it): it takes only a command that fish and tcsh read as a POSIX shell
# does. Outside single quotes: none of $ ; & | ( ) " \ ` < > and no newline, and no assignment as the
# first word (`X=1 cmd`, `X=1;`). Inside them: no newline (tcsh) and no \\ or \' (fish). Anything else
# is refused: one line on stderr, exit 127, nothing run. What it takes runs as `bash -c`.
export LC_ALL=C
[ "$1" = -c ] || { echo "strict-shell: usage: -c <command>" >&2; exit 2; }
c=$2
bad() { printf 'strict-shell: refused (%s)\n' "$1" >&2; exit 127; }
w=${c%% *}
case $w in *=*) bad 'an assignment as the first word' ;; esac
inq=0
n=${#c}
i=0
while [ "$i" -lt "$n" ]; do
  ch=${c:i:1}
  if [ "$inq" = 1 ]; then
    if [ "$ch" = "'" ]; then inq=0
    elif [ "$ch" = $'\n' ]; then bad 'a newline in quotes'
    elif [ "$ch" = '\' ]; then nx=${c:i+1:1}; { [ "$nx" = '\' ] || [ "$nx" = "'" ]; } && bad 'a backslash before \ or quote in quotes'
    fi
  else
    case $ch in
      "'") inq=1 ;;
      '$' | ';' | '&' | '|' | '(' | ')' | '"' | '\' | '`' | '<' | '>' | $'\n') bad "$ch outside quotes" ;;
    esac
  fi
  i=$((i + 1))
done
[ "$inq" = 0 ] || bad 'an open quote'
exec bash -c "$c"
