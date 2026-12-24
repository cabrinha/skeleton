# --- build stage: compile Blood -> native binary ---
FROM debian:trixie-slim AS build

ARG BLOOD_VERSION=v0.0.22

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates clang curl git \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://raw.githubusercontent.com/anomalyco/blood/dev/tools/install/install.sh \
    | sh -s -- --version "${BLOOD_VERSION}"

ENV PATH="/root/.blood/bin:${PATH}"

WORKDIR /app

COPY package.blood package.lock ./
RUN blood pkg fetch

COPY src ./src
RUN blood build --release -o /app/skeleton

# --- runtime stage: minimal Debian image + native binary ---
FROM debian:trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 1000 --create-home skeleton \
    && mkdir -p /data \
    && chown -R skeleton:skeleton /data

WORKDIR /app
COPY --from=build /app/skeleton /app/skeleton

ENV COOKIE_FILE=/data/.cookies.json \
    METRICS_PORT=8080 \
    WAIT_FOR_FULL_AP=true \
    SINGLE_RUN=true

EXPOSE 8080
VOLUME ["/data"]

USER skeleton

ENTRYPOINT ["/app/skeleton"]
