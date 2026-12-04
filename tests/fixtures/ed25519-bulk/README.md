# One bulk export page of Ed25519-signed entries

`page-01.json` is a whole walk of `GET /v1/audit-vault/export` in one page:
the corpus dump's `valid` vault rows, each Server-signed under an Ed25519 key,
served as the bulk export serves them, with the `bulkExport.queryHash` of an
unfiltered first page an org admin read. `pin.json` holds that key's pin. It
runs under a preload that refuses Ed25519 as an active FIPS provider does, so
a walk reads COULD NOT VERIFY on that host and nowhere else.

Generated once with `ed25519BulkPage()` and `ed25519Pin()` in
`@agledger/verify-core`'s `src/__tests__/bulk-fixtures.ts`, run under that
repo's vitest.
