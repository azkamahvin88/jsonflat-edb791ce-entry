# Study — Fastest Nested JSON Flattener to Dotted CSV

## Evidence gathered before building

- Leaderboard (dev phase, sources withheld for every entry): five timed
  entries at 140 ms ("Path-Trie JSON Flattener: Sparse Comma-Run CSV Rows"),
  156 ms (trie-cached), 210 ms, 230 ms (pair-index chunked) and 320 ms
  (one-pass). The bar to beat is therefore a path trie with sparse
  comma-run row rendering; the title alone says where the time goes:
  interning paths and not paying for empty cells.
- Kit rules (`RULES.txt`): hidden tests are ~16,000 rows over 10 tests of
  0.4–2.7 MB — a log (~5,000 dense short rows), a wide sparse table
  (~1,100 rows, ~300 columns, few fields per row), arrays (~400 rows),
  deep nesting (~1,100 rows, chains to the 32-level bound, ~40 columns),
  key order (~1,200 rows, ~100 columns, dotted/comma/quote keys,
  `__proto__`/`constructor`/`toString`, emoji), long values (~100 rows,
  text to ~2,300 chars, keys to a few hundred chars), mixed shapes
  (~1,100 rows, ~200 columns, same key changing kind), numbers
  (~2,400 rows), API-like users (~900 rows, ~90 columns) and text
  (~2,500 rows, commas/quotes/LF/CR/tabs). Every row's keys are in random
  order. Inputs are valid JSON ≤ 4 MiB, nesting ≤ 32, keys non-empty and
  never duplicated in one object; inside arrays values are already in
  `JSON.stringify` form apart from whitespace.
- Reference timings on the kit's test machine (whole run, Node start
  included; do-nothing 0.08–0.13 s): recursive walk into a per-row `Map`
  0.24 s worst hidden test; null-prototype objects as maps, output in
  pieces 0.20 s; whole output in one string 0.23 s; text scanner without
  `JSON.parse` 0.34–0.35 s; explicit-stack walk with column index 0.36 s.
  So `JSON.parse` plus cheap maps beats hand scanning, and output
  assembly matters at the same order as the walk.
- Contract traps that shape the design: column names join keys with `.`
  unescaped, so `{"a.b":1}` and `{"a":{"b":2}}` are the same column and
  must merge; sort is the default JS string sort (UTF-16 code units,
  whole name); quote a field exactly when it holds comma, quote, LF or
  CR (header included), doubling inner quotes; `null` is an empty cell
  that still names its column; `{}` names no column; arrays are compact
  `JSON.stringify` text; every line ends with one LF; `[]` is one LF;
  no columns means an empty header line plus an empty line per row.

## Candidates considered

1. **JSON.parse + per-row Map, dense render** (the reference shape).
   Simple and correct, but builds and hashes the full dotted name for
   every leaf of every row, allocates a Map per row, and pays
   rows × columns lookups plus a dense join even for the wide sparse
   test. Benchmarked below (`map-row`).
2. **Path-trie interning + sparse comma-run rows** (the leader's shape).
   Each trie node maps child key → child node in a null-prototype
   object, so a repeated path costs one short-key lookup instead of
   building and hashing the whole dotted name. A full-name map, touched
   only when a spelling is first seen, merges `a.b`-the-key with
   `a`→`b`-the-path into one node. Rows render from precomputed comma
   runs so empty stretches cost one string piece, not one slot each.
3. **Null-prototype full-name maps + output in pieces** (the kit's
   fastest timed variant, 0.20 s). Still hashes full dotted names per
   leaf and renders rows × columns lookups. Benchmarked (`nullproto`).
4. **Scanner over the raw text/bytes, no JSON.parse.** Copies array text
   verbatim (less whitespace) and never builds objects, but must decode
   string escapes, handle every whitespace/escape style, and reimplement
   number formatting checks; the kit timed it at 0.34–0.35 s, well
   behind parse-based entries. Rejected on that evidence.
5. **Pair-index chunked** (230 ms on the board): store (column, cell)
   pairs and render in chunks. The pair storage is sound — this entry
   keeps it — but chunking the render did not beat rendering row by row
   once rows are already materialised as cell text.
6. **Dense scatter for every row** (reused array + `join`). The native
   join is excellent when most columns are filled, but on the practice
   test (~900 columns, sparse rows) it was by far the slowest trie
   variant locally (median 292 ms vs 208 ms hybrid in the first bench).
   Kept only as the dense branch of an adaptive render.
7. **Two-pass trie** (collect columns, re-walk to render; no pair
   storage). Benchmarked (`twopass`): the second walk's repeated trie
   lookups cost more than storing pairs once.

## Chosen design

Candidate 2 with candidate 6 as its dense branch, plus three measured
micro-choices:

- One walk collects per-row leaf nodes and finished cell text in two
  flat arrays with row offsets; columns register on first sight.
- Render adapts per row: if `cells * 4 < columns`, insertion-sort the
  row's cells by column index and emit comma runs; otherwise scatter
  into a reused dense array and `join(',')`. The factor 4 bounds the
  insertion sort while still taking the sparse path on the wide and
  practice shapes.
- `require('node:fs')`, not an `import` line: an import makes Node
  reparse the `.ts` file as an ES module (first bench: 2,029 ms vs
  1,923 ms median-sum over the same cases). A `package.json` type field
  made no further difference locally, so none is shipped.
- Arrays with 2+ items always contain a comma in their JSON text, so
  they are quoted without scanning for the other triggers; only inner
  quotes are doubled. Strings and 0/1-item arrays go through one regex
  test for `, " LF CR`.

## Benchmarks

Method: full-process runs (`node main.ts`, input/output dirs via env),
median of 11 interleaved repetitions per case on this machine (Node 24;
bare startup here is ~140 ms, so absolute numbers are not comparable to
the grader — only the ordering is). Cases: the public practice test
(812 KB in, 1.46 MB out, ~900 columns) plus ten synthetic hidden-like
cases generated to the kit's profiles (wide sparse 300 cols/1,100 rows,
deep chains to 29 nested objects with indentation, arrays incl.
300-item and object arrays, quote/comma/newline text, long values with
a 300-char key, key-order/`__proto__`/emoji keys, 5,000-row log,
numbers, mixed shapes, API-like users). Every variant's output was
hash-checked identical on every case.

Median-sum over all 11 cases (ms, lower is better):

| variant | total | practice |
| --- | ---: | ---: |
| trie, sparse threshold ×3 | 1856.9 | 214.8 |
| trie, always sparse | 1857.7 | 212.7 |
| **trie, sparse threshold ×4 (shipped)** | **1863.3** | **208.3** |
| trie, sparse threshold ×8 | 1869.3 | 219.1 |
| trie, sparse threshold ×2 | 1875.6 | 211.0 |
| trie, two-pass re-walk | 1905.7 | 214.7 |
| per-row Map, dense | 1959.9 | 257.5 |
| null-prototype full-name maps | 2036.5 | 291.4 |

Per-case highlights (median ms): wide-sparse — trie 163.5 vs Map 181.0
vs null-proto 202.8; deep — trie 171.8 vs Map 192.1 vs null-proto
194.9; key-order — trie 182.0 vs Map 194.3 vs null-proto 199.7;
practice — trie 208.3 vs Map 257.5 vs null-proto 291.4. The ×3/×4/
always-sparse totals are within noise of each other; ×4 is shipped
because it was fastest on the practice test (the heaviest public case)
and bounds insertion-sort work on denser rows.

## Correctness checks

- All five public examples byte-exact (`cmp`) against the kit
  reference, including practice.
- Edge cases cross-checked against an independent Map-based
  implementation and spot-checked by hand: `[]`, `[{}]`, no-column
  rows, `null` vs missing, dotted key merging with nested path,
  `__proto__`/`constructor`/`toString` as keys and as parents, empty /
  nested / object arrays, comma/quote/LF/CR/tab/space-padded strings,
  emoji vs U+E000 vs fullwidth sort order, `1e+21`/`1e-7`/`-0`/
  `9007199254740991`, keys needing quotes, 32-level nesting, unicode
  escapes and surrogate pairs, 300-column sparse rows, stdin→stdout
  sample mode.
