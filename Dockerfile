FROM --platform=$BUILDPLATFORM rust:slim AS build
ARG TARGETARCH
ENV CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY static ./static
RUN case "$TARGETARCH" in \
        amd64) target=x86_64-unknown-linux-musl ;; \
        arm64) target=aarch64-unknown-linux-musl ;; \
        *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && rustup target add "$target" \
    && cargo build --locked --release --target "$target" \
    && cp "target/$target/release/quadlet-manager" /quadlet-manager

FROM scratch
COPY --from=build /quadlet-manager /usr/local/bin/quadlet-manager
ENV QM_QUADLET_DIR=/etc/containers/systemd \
    QM_LISTEN=0.0.0.0:8600
EXPOSE 8600
ENTRYPOINT ["/usr/local/bin/quadlet-manager"]
