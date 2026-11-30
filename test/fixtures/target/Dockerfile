# syntax=docker/dockerfile:1.7
# A TARGET for the remote cells: an sshd with rsync, git and Node.js, that runs rtest's own server
# scripts (github.com/tomMoulard/rtest, MIT) at a pinned commit, checked by their sha256. The full
# rtest image also carries Go, Rust, Python and Docker-in-Docker; the cells need none of them, and
# this image builds in seconds. The same container is also the ssh transport's target.
ARG NODE_VERSION=24
FROM node:${NODE_VERSION}-bookworm-slim

# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server rsync git procps util-linux ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

ARG RTEST_COMMIT=2fa224e9b75927846edae1242577c71b8cf4f681
ARG RTEST_RAW=https://raw.githubusercontent.com/tomMoulard/rtest/${RTEST_COMMIT}/rootfs/usr/local
ADD --chmod=0755 --checksum=sha256:14f04ede897e901f47702d2bb90448e27d2e92ff80981f1f113f75d28f935f2f ${RTEST_RAW}/bin/rtest-sync /usr/local/bin/rtest-sync
ADD --chmod=0755 --checksum=sha256:a7c32370827da9f7187034078bae6370aea2c4b19bbd588c52492273150b2088 ${RTEST_RAW}/bin/rtest-exec /usr/local/bin/rtest-exec
ADD --chmod=0755 --checksum=sha256:2c05592766cf57529d04f513faeced355eab64fa24119cc59fc9ee1dbeb8c160 ${RTEST_RAW}/bin/rtest-info /usr/local/bin/rtest-info
ADD --chmod=0644 --checksum=sha256:6e3f3c03fb736a585cf1a9de4d07d3ff0a7d4458a8fdea110bf1a9289720b048 ${RTEST_RAW}/lib/rtest/common.sh /usr/local/lib/rtest/common.sh

# ADD --chmod also sets the mode of the folder it makes: open it again
RUN chmod 0755 /usr/local/lib/rtest \
 && useradd --create-home --shell /bin/bash runner \
 && passwd -d runner >/dev/null \
 && mkdir -p /run/sshd
COPY environment /etc/environment
COPY sshd.conf /etc/ssh/sshd_config.d/target.conf
COPY --chmod=0755 entrypoint.sh /usr/local/bin/target-entrypoint
EXPOSE 22
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/target-entrypoint"]
