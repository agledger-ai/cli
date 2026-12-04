# Anchor documents, an acknowledgement of lost history, and a compliance record

Built for the `/audit-export` inputs `--anchor-doc` and `--compliance-record`
read. Every envelope here is signed by one ML-DSA-87 vault key, whose pin is
`pins.json`'s `mlDsa87`.

| File | What it is |
|---|---|
| `anchors/export.json` | a record's `/audit-export`, three entries, with an embedded checkpoint whose `anchorsJudgedThroughIat` is 1796285503 |
| `anchors/export-acknowledged.json` | the same export, its `checkpointEvidence.acknowledgedRewinds` holding a RESTORE_EPOCH acknowledgement that covers positions 3 to 5 of the record |
| `anchors/bucket/vault-anchors/default/<recordId>/2.json` | an anchor document over position 2, at the path the anchor bucket stores it under: agrees with the export |
| `anchors/cut.json` | an anchor document over position 5, above the export's last entry: `ANCHOR_CHAIN_CUT`, accounted for by the acknowledgement in `export-acknowledged.json` |
| `anchors/late.json` | an anchor document over position 9 signed one second after `anchorsJudgedThroughIat`: listed, not judged |
| `attestation/export.json` | a record's `/audit-export` whose third entry is a `COMPLIANCE_ATTESTATION` signing a compliance record's `contentHash` |
| `attestation/compliance-record.json` | that compliance record, as `GET /v1/records/{id}/compliance-records/{complianceRecordId}` serves it: matches |
| `attestation/compliance-record-edited.json` | the same with its attestation body edited: `CONTENT_HASH_MISMATCH` |
| `attestation/compliance-record-unsigned.json` | a compliance record of the same record that no entry names: `CONTENT_ROW_UNSIGNED` |

They were generated once with the builders in `@agledger/verify-core`'s
`src/__tests__/anchor-fixtures.ts` and `export-fixtures.ts` (run under that
repo's vitest, each written with `JSON.stringify(value, null, 2)`). The key was
generated for them and its private half discarded, so a regeneration produces
another pin: update `pins.json`.
