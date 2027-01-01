# Linux x64 build and sanitizer runner. The release stage and native builds
# install the same version of Tower and verify the archive before extracting it.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS base
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
 && apt-get update --snapshot 20261215T000000Z \
 && apt-get install -y --no-install-recommends --snapshot 20261215T000000Z \
      curl libc6-dev clang-19=1:19.1.1-1ubuntu1~24.04.2 lld-19=1:19.1.1-1ubuntu1~24.04.2 libllvm19=1:19.1.1-1ubuntu1~24.04.2 \
      libclang-rt-19-dev=1:19.1.1-1ubuntu1~24.04.2 \
 && rm -rf /var/lib/apt/lists/*
# libclang-rt-19-dev provides the sanitizers.
ENV PATH=/usr/lib/llvm-19/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

COPY --from=node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 /usr/local/bin/node /usr/local/bin/node

# wasi-sdk 35.0 (LLVM 23), checked by SHA-256.
FROM base AS wasi
RUN curl -fsSL --retry 5 --retry-all-errors -o /tmp/wasi-sdk.tar.gz https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/wasi-sdk-35.0-x86_64-linux.tar.gz \
 && echo "92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72  /tmp/wasi-sdk.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/wasi-sdk.tar.gz -C /opt && rm /tmp/wasi-sdk.tar.gz

FROM base AS tools
COPY --from=wasi /opt/wasi-sdk-35.0-x86_64-linux /opt/wasi-sdk
ENV H264_TOWER_HOME=/opt/tower WASI_SDK=/opt/wasi-sdk

FROM tools AS release
COPY build/tower/MANIFEST /scripts/build/tower/MANIFEST
COPY build.mjs /scripts/build.mjs
# The build runs as the source owner's UID on Linux.
RUN node /scripts/build.mjs --bootstrap && chmod -R a+rX /opt/tower
