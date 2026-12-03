#!/usr/bin/env bash
# The target's start: the one public key the cell made (TARGET_AUTHORIZED_KEY), a host key, the
# folders rtest's server scripts use, then sshd in the foreground.
set -euo pipefail
install -d -m 0700 -o runner -g runner /home/runner/.ssh
printf '%s\n' "${TARGET_AUTHORIZED_KEY:?a public key is needed}" > /home/runner/.ssh/authorized_keys
chown runner:runner /home/runner/.ssh/authorized_keys
chmod 0600 /home/runner/.ssh/authorized_keys
install -d -m 0700 /work/ssh
[ -f /work/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /work/ssh/ssh_host_ed25519_key
install -d -o runner -g runner /work/sources /work/runs /work/state /work/locks /work/queue /work/active /work/caches
: > /run/rtest.env
exec /usr/sbin/sshd -D -e
