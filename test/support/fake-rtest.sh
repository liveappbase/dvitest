#!/bin/bash
# A FAKE rtest client for the transport cells: it records what the transport gave it (RTEST_SSH,
# RTEST_NO_MUX, its arguments and the folder it would send) in FAKE_RTEST_LOG, and sends nothing.
# IGNORED= is what rtest v0.1.1 leaves out of that folder (and deletes from its mirror): the paths
# its own git lists as ignored there, asked as rtest asks it, with the environment it was given.
args=$*
root=''
while [ $# -gt 0 ]; do case $1 in -C) root=$2; break ;; *) shift ;; esac; done
{
  printf 'RTEST_SSH=%s\n' "${RTEST_SSH:-}"
  printf 'RTEST_NO_MUX=%s\n' "${RTEST_NO_MUX:-}"
  printf 'ARGS=%s\n' "$args"
  if [ -n "$root" ]; then
    printf 'IGNORED=%s\n' "$(git -C "$root" ls-files -z --others --ignored --exclude-standard --directory | tr '\0' ' ' | sed 's/ $//')"
  fi
} >> "$FAKE_RTEST_LOG"
exit 125
