# TENGASELL-BACKEND-READINESS-01 — preservation-archive forensics

Order: 11-11 TECH moderator P0 `TENGASELL-BACKEND-READINESS-01-LR01-SOURCE-PUBLICATION`.
Subject archive: PR #26 comments 7505264258 (part 1) + 7505342722 (part 2) —
base64 tar.gz claimed 59,179 bytes, SHA-256
`3ec4d099ee2f11a743b6fffa1a98dc2633ead07614369275045a2122e00ab9db`.

## Verification (order §2.1): NOT REPRODUCIBLE AS PUBLISHED

- The concatenated base64 (1,039 lines: 520 + 519) satisfies NONE of the
  published hashes: the full-archive SHA-256 and both per-part hashes
  (`abb8d00a…`, `102d0d0b…`) mismatch under every newline convention tested.
- Structural defect (mathematically pinned): 1,037 lines of 76 chars +
  line 194 = 75 chars + last line = 20 (18 data + `==` padding). Total =
  78,905 data characters (mod 4 = 1 — invalid base64 as posted). Exactly ONE
  data character is missing from line 194 (flat positions [14744, 14820)).
- With the +1-character realignment the tail decodes to the true gzip
  trailer: **CRC32 = 1dc87cbf, ISIZE = 204800 (400 tar blocks)**.

## Deflate-level forensics

- The clean prefix (decoded bytes [0, 11058)) decompresses validly through
  output byte 29,353. Tar entries 1–3 parse with valid checksums:
  `patches/` (dir), `patches/0006-…-r.patch` (10,844 B — FULLY INTACT),
  `patches/0007-…-re.patch` (22,825 B — clean prefix intact).
- The decompressed content is mangled from tar offset 13,971 onward (0007's
  diff body and everything after). Two further entry headers are partially
  visible at tar offsets 35,840 and 45,568 (ustar magic present, checksums
  invalid, names corrupted).

## Exhaustive repair attempts — ALL NEGATIVE

| # | Search | Space | Criterion | Result |
|---|--------|-------|-----------|--------|
| 1 | single-char insertion, all positions | 78,905 × 64 = 5.06M | gzip trailer/CRC (Z_STREAM_END) | 0 hits |
| 2 | single-char insertion (line-194 span) | 76 × 64 = 4,864 | SHA-256 == 3ec4d099… | 0 hits |
| 3 | joint (substitution near the manifest region [6380,6520) and [6436,6440)) × insertion | (8,820 + 252) × 4,864 | CRC | 0 hits |
| 4 | char-pair swaps (|Δ| ≤ 40, pre-deletion range) × insertion | ~590K needle survivors × 4,864 | SHA + CRC | 0 hits |
| 5 | same-line delete+insert pairs (lines 83–86) | ~1.5M | dual content needles | 0 true hits |
| 6 | two-char replacements (full pre-deletion range) | 60M | content needles | no true hits |
| 7 | exhaustive 4-char window at manifest group [6436,6440) | 16.7M | dual content needles | 2 near-hits (`bzhg`/`bzlg`); × insertion × SHA/CRC: 0 |
| 8 | 44 substitution needle survivors × 4,864 insertions | 213K | SHA | 0 hits |

## Conclusion

The published base64 encodes a gzip whose DEFLATE stream is internally
 corrupted beyond the single posting deletion. No tested repair (single or
 joint defect models) produces a CRC-valid gzip or the claimed SHA-256.
Most consistent explanation: the source tar.gz was already corrupted before
 base64 encoding — the custody comment's hashes describe a different byte
 sequence than the bytes actually posted.

## Recovered verifiable artifacts (published alongside this report)

1. `patches-restored/0006-…-r.patch` — commit 56733192 (6/7), 6 files,
   147 insertions(+), 2 deletions(-). Local SHA-256
   `77541c1dda340ee9ad0f7c9bd15473afa18a168e788e930ec8588a79115bce0b`.
   Recovered from the intact tar region; fully readable and reviewable.
2. `patches-restored/0007-metadata.txt` — the clean prefix of commit
   d4108df (7/7): author `Z User <z@container>`, date 2026-12-08T03:30:46Z,
   subject, message, diffstat (EXECUTION-PLAN.md 12+-, LR01.md 126+++).

## NOT recovered (exactly what is missing)

- `patches/0001…0005` — the SEC-01 P0 property-merge, §4A commercial
  policy, B06 backup coverage, journey-driver implementation commits (the
  substantive backend work of the seven).
- `patches/0007` diff body (the LR01 report content and the plan edits).
- The archive README, journey/payment/state/restart evidence, the restore
  receipt, and any remaining tar entries (headers at 35,840 / 45,568 are
  corrupted; the tar totals 400 blocks per the true ISIZE).

These cannot be reconstructed from the published archive bytes; the local
 commits were recycled with the sandbox (custody event already recorded in
 PR #26 comment 7505004446).
