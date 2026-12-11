# Dependency overrides

The API keeps ExcelJS 4.4 because its latest published release still declares
older archive dependencies. The scoped ExcelJS overrides retain its Archiver 5
API and replace Unzipper 0.10 with 0.12.5. Updating Archiver also changes stream
normalization and breaks ExcelJS's custom buffer stream, so it is deliberately
left on its original compatible API.

Within ExcelJS's archive utilities, the existing `glob.sync()` interface is
retained while Glob is constrained to a patched 14.x release (at least 14.0.6).
This removes the legacy Glob 7 paths, including the
Fstream/Rimraf path eliminated by the Unzipper update, and fixes
[GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g).
The existing Minimatch override now requires 11.0.10 for affected modern ranges
to fix [GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w).
Legacy callable Minimatch 3 and 5 consumers retain their separate patched lines.

Run `npx vitest run --config vitest.dependencies.config.mts` from `apps/api` to
check CSV/XLSX round trips, ExcelJS streaming writes/reads, archive ignore rules
in literal brace directories, and matcher cache isolation. These tests do not
reset the shared test database. Revisit the scoped overrides when ExcelJS
publishes supported dependency updates.

The UI lockfile updates DOMPurify to a patched release for
[GHSA-qm7q-q8h9-jg8q](https://github.com/advisories/GHSA-qm7q-q8h9-jg8q) and
[GHSA-hrxw-jjj6-2g2j](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j).
`apps/ui/tests/dependency-sanitization.spec.ts` checks the nested-form reparse
boundary and preservation of safe SVG content in Chromium.
