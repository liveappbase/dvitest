#!/bin/bash
# A FAKE ssh for the transport cells: it runs the remote command on this machine, in FAKE_HOME.
# FAKE_SSH_LOG=<file> gets one line per call: every argument (newlines as spaces). FAKE_SSH_DROP=<text>: a call whose
# command holds that text loses its connection (exit 255) and runs nothing.
[ -n "${FAKE_SSH_LOG:-}" ] && { printf '%s' "$*" | tr '\n' ' '; echo; } >> "$FAKE_SSH_LOG"
while [ $# -gt 0 ]; do case $1 in -o|-p|-i|-l) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
if [ -n "${FAKE_SSH_DROP:-}" ]; then case "$*" in *"$FAKE_SSH_DROP"*) echo 'ssh: connection reset' >&2; exit 255 ;; esac; fi
export HOME="$FAKE_HOME"
cd "$HOME" || exit 255
exec bash -c "$*"
