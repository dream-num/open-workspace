# syntax=docker/dockerfile:1
# Build from the repository root. The two Linux targets use release-asset SHA256s from Vandelay v1.0.8.
FROM node:24-bookworm-slim AS binary
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) arch=x86_64; sha=adc6c985515f27c2288b60e5638c67ab9993e66154d6f0de6d5f152f974dbbc0 ;; \
      arm64) arch=aarch64; sha=326c09b5db7bbdc546bb0350ed487ae9160f387d408ba9fadb9d24e9f99cff8a ;; \
      *) exit 1 ;; esac && \
    file="vandelay-$arch-unknown-linux-gnu" && \
    node -e 'fetch(process.argv[1]).then(async r => { if (!r.ok) throw Error(r.status); await require("node:fs/promises").writeFile("/tmp/vandelay.tgz",Buffer.from(await r.arrayBuffer())); })' "https://github.com/stalwartlabs/vandelay/releases/download/v1.0.8/$file.tar.gz" && \
    echo "$sha  /tmp/vandelay.tgz" | sha256sum -c - && \
    tar -xzOf /tmp/vandelay.tgz "$file/vandelay" > /usr/local/bin/vandelay && chmod 0755 /usr/local/bin/vandelay
FROM node:24-bookworm-slim
WORKDIR /workspace/services/mail-import
COPY --from=binary /usr/local/bin/vandelay /usr/local/bin/vandelay
COPY platform/server-core/package.json /workspace/platform/server-core/
COPY platform/server-core/src/config/sealer.ts /workspace/platform/server-core/src/config/
COPY modules/mail/server/package.json modules/mail/server/import-identities.ts /workspace/modules/mail/server/
COPY modules/mail/server/providers/imap-client.ts /workspace/modules/mail/server/providers/
COPY services/mail-import/package.json services/mail-import/main.ts services/mail-import/server.ts services/mail-import/copy.ts services/mail-import/export-archive.ts services/mail-import/verified-export.ts ./
RUN mkdir -p node_modules/@open-workspace /var/lib/open-workspace-mail-import && \
    ln -s /workspace/modules/mail/server node_modules/@open-workspace/mail-server && \
    ln -s /workspace/platform/server-core node_modules/@open-workspace/server-core && \
    chown node:node /var/lib/open-workspace-mail-import && chmod 0700 /var/lib/open-workspace-mail-import
ENV WORKSPACE_MAIL_IMPORT_HOST=0.0.0.0 PORT=8091
USER node
EXPOSE 8091
CMD ["node","main.ts"]
