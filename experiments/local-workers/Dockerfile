FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2 AS builder
RUN set -eu; \
    case "$(uname -m)" in \
      x86_64) arch=x64; hash=9573bb2233aab0f9ea7647d5cca9726113cc1768de61d66b17267f4db84488f6 ;; \
      aarch64) arch=arm64; hash=a96dbfa41d3ef5dbd1ef22b1c10d5187be9267e86093a870f06402a7ec931596 ;; \
      *) exit 1 ;; \
    esac; \
    wget -qO /builder.tgz "https://registry.npmjs.org/@esbuild/linux-${arch}/-/linux-${arch}-0.28.2.tgz"; \
    echo "$hash  /builder.tgz" | sha256sum -c -; \
    tar -xzf /builder.tgz package/bin/esbuild

FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
COPY --from=builder --chmod=0555 /package/bin/esbuild /opt/esbuild
COPY --chmod=0555 pressure.sh /opt/hive-worker
