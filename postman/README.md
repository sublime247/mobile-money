# Postman collections

This directory holds the Postman collections used to manually and semi-automatically
exercise the API, plus the shared environment they run against.

- `mobile_money_core.postman_collection.json` - core transaction/admin API.
- `mobile-money-bridge.json` - the bridge API (auth, KYC, quotes, deposits, withdrawals).
- `AML_Audit_Dashboard.postman_collection.json` - AML audit dashboard endpoints.
- `mobile_money.postman_environment.json` - shared environment (`base_url`, `token`).
  Some collections also define their own collection-level `variable` array
  (e.g. `jwt_token`, `stellar_public_key`) instead of relying on the shared
  environment; both are honored by the validator below.

## Local setup

1. Import `mobile_money.postman_environment.json` as an environment in Postman,
   and import the collection(s) you need.
2. Set `base_url` to wherever your server is running (`http://localhost:3000`
   for the local dev server started with `npm run dev`).
3. Run requests from the Postman UI, or see "Automated checks" below to run
   them from the command line.

## Automated checks

Two scripts back these collections in CI and locally:

- `npm run postman:validate` (`scripts/validatePostman.ts`): parses every
  `*.json` file in this directory and confirms every `{{variable}}` a request
  references is defined somewhere a real Postman run would resolve it from -
  either the collection's own `variable` array or the shared environment
  file. This catches a typo'd variable name or a collection that forgot to
  declare one, without needing a server running at all.
- `npm run postman:smoke` (`scripts/runPostmanSmoke.ts`): runs the three
  collections above via [Newman](https://github.com/postmanlabs/newman)
  against a running server. It validates first (same check as
  `postman:validate`) and aborts before sending any request if that fails.
  By default it targets `http://localhost:3000`; override with
  `--base-url <url>` or the `MOCK_SERVER_URL` environment variable.

  This does **not** start the backend for you - the backend's own
  health/quotes/auth routes need a real database and Redis connection to
  boot (see the root `README.md` / `docs/LOCAL_NETWORK.md`), which is out of
  scope for this script. Start `npm run dev` (or point `--base-url` at any
  environment exposing those routes) before running the smoke script.

  Unrelated to this: `scripts/provider-mock-server.ts` (`npm run
  provider-mock:dev`) mocks upstream telco providers (MTN, Airtel, Moov,
  etc.), not this service's own API, so it's not a substitute for a running
  backend when smoke-testing these collections.
