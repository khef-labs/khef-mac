# Memory search golden set

Version 1 uses 20 synthetic memories and 16 queries. Each query has an expected answer in the fixture and one or more memory handles that support it. The runner scores retrieval; it does not generate an answer or grade an LLM. All three routes search the same isolated PostgreSQL corpus in keyword mode. Hybrid timeout behavior is covered separately in the enclosing suite.

## Scoring

The first acceptable memory must appear in the top five (top one for identifier lookups). It must also outrank every listed distractor. Excluded records must be absent from the returned 20 results. The no-match query must return an empty list. Exact prose is never required. Fixed IDs and timestamps make ties reproducible.

## December 9 comparison

The baseline uses API source from commit `d54c8b8397d2b6765c1e76f5133bd3396b2417fe`. The candidate is the December 9 working-tree implementation. Counts are passed judgments out of 16. Global and project each improved from 9 to 13. Unified improved from 11 to 13. These tiny fixtures measure relevance; they provide no production latency estimate.

Each cell gives the best acceptable rank. A dash means absent. “Miss” means a judgment failed, including a distractor ordered ahead of the answer or an excluded record returned. Route-specific scores are labeled G/P/U (global, project, unified).

| Query | Expected answer | Before | Candidate |
|---|---|---|---|
| PDOA SSRF private address | Reject internal destinations and recheck redirects. | — miss | 1 |
| PDOA public IP guard | Recheck redirects against the public IP guard. | 1 | 1 |
| Linden OAuth token expiry | Refresh the bearer credential sixty seconds before expiration. | — miss | 2 miss |
| Linden bearer credential expiration | Refresh sixty seconds before expiration. | 1 | 2 |
| Marlin restore duplicate tabs | Reuse the open page with the same URL. | 1 | 1 |
| what happens when Marlin reopens a saved window | Reuse an already-open page at the same address. | 2 miss | 2 miss |
| Sorrel queued jobs survive a reboot | Pending exports are written to disk and resumed after restart. | 1 | 1 |
| Sorrel pending exports disk | Write pending exports to disk before acknowledgment. | 1 | 1 |
| Hearth shortcut to annotate a highlight | Select text and press Option+C. | 2 miss | 2 miss |
| what typeface does Hearth use for printed documents | The export embeds the reading view’s serif font. | 1 | 1 |
| gold-ticket-481 | The OPS-481 spooler record. | 1 | 1 |
| OPS-481 | The stuck print queue, not the invoice-export ticket. | 1 | 1 |
| "pending exports" | Sorrel persists pending exports. | 1 miss / 1 miss / 1 | 1 |
| Juniper startup -legacy | Warm the index and retry once. | 1 miss / 1 miss / 1 | 1 |
| Beacon schedule created recently | The more recently created of the two otherwise identical records. | 2 miss | 1 |
| unobtainiumquokka | No matching memory. | empty | empty |

## Replay

Run from the repository root with the API dependencies and test PostgreSQL available. Both commands use the same fixture and current test harness. The first reads historical API source from Git objects without changing the checkout.

```bash
cd apps/api
KHEF_GOLDEN_SOURCE_REF=d54c8b8397d2b6765c1e76f5133bd3396b2417fe KHEF_GOLDEN_REPORT="$PWD/../../shadow/golden-before.json" npx --no-install vitest run --config vitest.memory-recall.config.mts -t "frozen golden"
KHEF_GOLDEN_REPORT="$PWD/../../shadow/golden-after.json" npx --no-install vitest run --config vitest.memory-recall.config.mts -t "frozen golden"
```

The reports contain the query ID, route, pass/fail, best rank and top five handles. The ordinary test gates every currently passing judgment. Set `KHEF_GOLDEN_STRICT=1` to require all 48, including known misses. When a known miss is fixed on every route, remove its exemption from the helper. For future comparisons, keep fixtures and judgments fixed between runs; version any changes in expected behavior.
