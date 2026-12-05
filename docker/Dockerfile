# ha-mockup's runtime image: Bun, Debian's Chromium (pinned through snapshot.debian.org), the Inter UI font, the app.
# Run only through `ha-mockup up`, which adds the isolation flags (no network, read-only, non-root, no capabilities).
FROM oven/bun:1.4.5-debian@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa

ARG SNAPSHOT=20261120T000000Z
ARG CHROMIUM=156.0.8078.79-1~deb13u1
ARG INTER_URL=https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip
ARG INTER_SHA256=9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e

RUN rm -f /etc/apt/sources.list.d/* \
 && printf 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/%s trixie main\ndeb [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/%s trixie-security main\n' "$SNAPSHOT" "$SNAPSHOT" > /etc/apt/sources.list \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get install -y --no-install-recommends "chromium=$CHROMIUM" fonts-dejavu-core fontconfig lsof procps curl unzip \
 && curl -fsSL -o /tmp/inter.zip "$INTER_URL" \
 && echo "$INTER_SHA256  /tmp/inter.zip" | sha256sum -c - \
 && mkdir -p /usr/share/fonts/truetype/inter \
 && unzip -j -q /tmp/inter.zip 'extras/ttf/Inter-*.ttf' LICENSE.txt -d /usr/share/fonts/truetype/inter \
 && rm /tmp/inter.zip \
 && apt-get purge -y curl unzip && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
# Apple's system font isn't on Linux: Inter (SIL OFL) stands in for -apple-system / system-ui / BlinkMacSystemFont
COPY docker/fonts.conf /etc/fonts/local.conf
RUN fc-cache -f >/dev/null

WORKDIR /app
# no runtime dependencies (the MCP transport is src/jsonrpc.ts); the SDK is used by the tests only
COPY package.json ./
COPY bin bin
COPY src src
COPY harness harness
COPY icons icons
COPY docker/ha-mockup docker/ha-mockup-mcp /usr/local/bin/
RUN chmod 0755 /usr/local/bin/ha-mockup /usr/local/bin/ha-mockup-mcp \
 && useradd -u 10001 -M -d /tmp/home -s /usr/sbin/nologin mockup

ENV HA_MOCKUP_IN_CONTAINER=1 CHROME=/usr/bin/chromium HOME=/tmp/home TMPDIR=/tmp \
    XDG_CONFIG_HOME=/tmp/home/.config XDG_CACHE_HOME=/tmp/home/.cache
USER 10001:10001
ENTRYPOINT ["bun", "/app/bin/ha-mockup.ts", "watchdog"]
