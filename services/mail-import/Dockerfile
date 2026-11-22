# Vandelay, the pinned release built from its tagged source, beside a small runner that starts runs and erases their
# archives (services/mail-import/README.md). Optional, and never part of the workspace's images.
FROM rust:1.91-bookworm AS vandelay
ARG VANDELAY_TAG=v1.1.0
ARG VANDELAY_COMMIT=08ccf5ddfe9bcdd973df6cab8f89374e454af091
RUN git clone --depth 1 --branch "$VANDELAY_TAG" https://github.com/stalwartlabs/vandelay /src \
 && test "$(git -C /src rev-parse HEAD)" = "$VANDELAY_COMMIT" \
 && cargo build --release --locked --manifest-path /src/Cargo.toml

FROM node:22-bookworm-slim
COPY --from=vandelay /src/target/release/vandelay /usr/local/bin/vandelay
COPY --from=vandelay /src/LICENSES /usr/share/doc/vandelay/LICENSES
COPY runner.ts /srv/runner.ts
USER node
VOLUME ["/data"]
ENV VANDELAY_DATA=/data PORT=8080
EXPOSE 8080
CMD ["node", "--experimental-strip-types", "/srv/runner.ts"]
