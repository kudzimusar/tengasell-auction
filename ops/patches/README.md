# ops/patches — R3 Owner handoff artifacts

The R3 transport (the GitHub App integration used for repository writes)
returned **403 "Resource not accessible by integration"** on every file
write to this repository (tree creation refused) during the R3 session —
including `.github/workflows/*` and ordinary contents alike. Per the
programme custody rules **no permission bypass was attempted**; the
changes below are committed in the local custody chain and exported here
as **reusable, one-shot Owner artifacts**.

## `0001-ci-paynow-security-lane.patch`

The **§6 blocking CI lane** — the last release-blocking deliverable of
`TENGASELL-PAY-R1-SECURITY-01-R3`: the `paynow-security` job between
`build-and-smoke` and `quality` in `.github/workflows/ci.yml`.

- Adds **34 lines**: the job (5 steps — checkout, Node 22, `npm ci`,
  `npm install --no-save vitest@3.2.7`, `npx vitest run`) plus a
  two-line header comment mirroring the docs recipe.
- Every lane step was verified on this exact tree before export:
  `npm ci` (the `package-lock.json` is valid and in sync) →
  `npm install --no-save vitest@3.2.7` → `npx vitest run` =
  **Test Files 11 passed (11), Tests 91 passed (91)**.
- No `continue-on-error` — the lane is merge-blocking by construction.

### Applying the patch (one-shot, any ONE of these)

**Option A — GitHub web editor (no local tools needed):**
open `.github/workflows/ci.yml` on the PR branch in the GitHub UI, and
insert the `paynow-security:` job block between the `build-and-smoke`
job and the `quality:` key, exactly as rendered in the PR comment
"R3 §6 — the blocking CI lane patch". Commit directly to
`feat/tengasell-paynow-completion`.

**Option B — `git am` from an authenticated clone:**
```bash
git checkout feat/tengasell-paynow-completion
git am 0001-ci-paynow-security-lane.patch
git push origin feat/tengasell-paynow-completion
```

**Option C — re-authorize the App instead:** in GitHub →
Settings → Applications, add `kudzimusar/tengasell-auction` to the
integration's repository scope, then ask the agent to push the local
custody chain (commits `df1c26c…` onwards) directly — the identical
change is already committed and byte-verified locally.

### After the lane lands (Owner actions, cannot be done by the writer)

1. Watch the first run of **"Paynow security suite (blocking)"** on the
   new HEAD — expect `Test Files 11 passed (11) — Tests 91 passed (91)`.
2. **Branch protection:** Settings → Branches → ruleset for `main` →
   required status checks → tick *"Paynow security suite (blocking)"*.
   Until it is required, the lane runs but does not gate merges.
3. Confirm the lane runs on **PR #24's exact head** (it triggers on
   `pull_request` targeting `main`).

### Provenance

- Source commit: `df1c26cc331c75a184c6bc62bfef431ec1f82243`
  ("ci(paynow): add the blocking paynow-security lane (R3 §6)").
- Patch regenerated with `git format-patch --stdout -1`.
- The full evidence record lives in `ops/reports/paynow-r3-report.md`.
