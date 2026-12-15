#!/bin/bash
# A FAKE ssh for the transport cells: it runs the remote command on this machine, in FAKE_HOME.
# FAKE_SSH_LOG=<file> gets one line per call: every argument (newlines as spaces). FAKE_SSH_DROP=<text>: a call whose
# command holds that text loses its connection (exit 255) and runs nothing. FAKE_SSH_RC=<file>: sourced by
# the login shell first (a user's rc file: its PATH and BASH_ENV reach the command). FAKE_SSH_SHELL=<program>:
# the login shell (`<program> -c <command>`), else bash. The script of dvitest's one ssh construction (its
# octal `printf "..."`) is decoded: the log line and FAKE_SSH_DROP read it after the command.
all="$*"
dec=''
case $all in *'printf "'*) p=${all#*printf \"}; p=${p%%\"*}; dec=$(printf "$p" 2>/dev/null) ;; esac
[ -n "${FAKE_SSH_LOG:-}" ] && { printf '%s' "$all"; [ -n "$dec" ] && printf ' %s' "$dec"; } | tr '\n' ' ' >> "$FAKE_SSH_LOG" && echo >> "$FAKE_SSH_LOG"
while [ $# -gt 0 ]; do case $1 in -o|-p|-i|-l) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
if [ -n "${FAKE_SSH_DROP:-}" ]; then case "$* $dec" in *"$FAKE_SSH_DROP"*) echo 'ssh: connection reset' >&2; exit 255 ;; esac; fi
export HOME="$FAKE_HOME"
cd "$HOME" || exit 255
# FAKE_SSH_RC=<file>: the login shell sources it before the command (as a user's rc file would)
if [ -n "${FAKE_SSH_RC:-}" ]; then set -- bash -c ". \"\$FAKE_SSH_RC\"; $*"
elif [ -n "${FAKE_SSH_SHELL:-}" ]; then set -- "$FAKE_SSH_SHELL" -c "$*"
else set -- bash -c "$*"; fi
# THE FAR SIDE IS A PROCESS OF ITS OWN, as with a real ssh: the client's TERM or KILL of this ssh ends
# this ssh alone, never the command (which sees only its input close). It keeps this ssh's input.
"$@" <&0 &
wait $!
