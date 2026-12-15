ARG BASE_IMAGE=node:24-bookworm
FROM ${BASE_IMAGE}

ARG APT_MIRROR=""
ENV DEBIAN_FRONTEND=noninteractive

RUN if [ -n "$APT_MIRROR" ]; then \
      sed -i -E "s|https?://deb.debian.org/debian|$APT_MIRROR|g; s|https?://security.debian.org/debian-security|$APT_MIRROR-security|g" /etc/apt/sources.list.d/* /etc/apt/sources.list 2>/dev/null || true; \
    fi && \
    apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    rsync \
    tar \
    xz-utils \
    zstd \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /work/cogent
