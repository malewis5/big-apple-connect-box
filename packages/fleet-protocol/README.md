# `@bac/fleet-protocol`

Wire contract and EdDSA JWS helpers shared between the TypeScript device API (`apps/checkin`) and the Go device agent (`apps/fleet-agent`).

- `openapi.yaml` — OpenAPI 3.0.3 schema for `POST /v1/enroll` and `POST /v1/checkin`.
- `types.gen.go` — Go structs generated from `openapi.yaml` via pinned `oapi-codegen` (`pnpm --filter @bac/fleet-protocol generate:go`).
- `jws.go` — Thin Go wrapper over `github.com/go-jose/go-jose/v4` for EdDSA JWS signing and forward-compatible response parsing.
- `src/schemas.ts` & `src/jws.ts` — Strict TypeScript Zod request validation and `jose` EdDSA JWS verification.
- `vectors/golden.json` — Single shared golden fixture verified by both Go and TypeScript tests.
