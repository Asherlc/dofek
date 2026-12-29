FROM golang:1.27.4-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS source
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .

FROM source AS test
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go test ./... -count=1

FROM source AS build
ARG TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} go build \
    -ldflags '-X xprem/internal/version.Version=3.2.7-dofek.4' -o /out/main ./cmd/api

FROM ghcr.io/mercuretechnologies/xprem:v3.2.9@sha256:dfc851628edfbfa08edbac4c7591a4cfc11fcbafe95366c4d944a365bac16c7a
COPY --from=build /out/main /app/main
COPY --from=build /src/LICENSE.md /usr/share/licenses/xprem/LICENSE.md
COPY --from=build /src/ee/LICENSE /usr/share/licenses/xprem/EE-LICENSE
LABEL org.opencontainers.image.source="https://github.com/Asherlc/dofek" \
      org.opencontainers.image.version="3.2.7-dofek.4" \
      org.opencontainers.image.upstream.revision="071f6d907527d7de1ba21dd0be23a6ba669a2b1c"
