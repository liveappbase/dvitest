#!/bin/bash
# A FAKE rtest client for the transport cells: it records what the transport gave it (RTEST_SSH,
# RTEST_NO_MUX, its arguments and the folder it would send) in FAKE_RTEST_LOG, and sends nothing.
{
  printf 'RTEST_SSH=%s\n' "${RTEST_SSH:-}"
  printf 'RTEST_NO_MUX=%s\n' "${RTEST_NO_MUX:-}"
  printf 'ARGS=%s\n' "$*"
} >> "$FAKE_RTEST_LOG"
exit 125
