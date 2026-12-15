// Fastest Nested JSON Flattener to Dotted CSV.
//
// Strategy (see STUDY.md for the study and benchmarks):
//  - JSON.parse does the decoding in native code; a hand scanner was slower.
//  - A path trie interns every dotted column name once. Each trie node keeps
//    a null-prototype map from child key to child node, so a repeated path
//    costs one short-key property lookup instead of building and hashing the
//    whole dotted name again. A full-name map merges the two spellings of a
//    column ({"a.b":1} and {"a":{"b":2}}) into the same node the first time
//    each spelling is seen; after that both spellings hit the trie directly.
//  - One walk collects, per row, the leaf nodes and their finished CSV cell
//    text in two flat arrays (row offsets alongside), registering each new
//    column name as it first appears.
//  - Columns are sorted with the default string sort (UTF-16 code units),
//    each node learns its column index, then rows render adaptively:
//    sparse rows are insertion-sorted by column index and emitted with
//    precomputed comma runs, dense rows scatter into a reused array and
//    join. That keeps wide sparse tables from paying for empty slots while
//    dense tables keep the native join.
// require, not import: an import line makes Node reparse this .ts file as an
// ES module, which measurably costs startup on every run.
const { readdirSync, readFileSync, writeFileSync } = require('node:fs');

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

let text = null;
let outPath = null;
try {
  const files = readdirSync(inDir);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f.endsWith('.in')) {
      text = readFileSync(inDir + '/' + f, 'utf8');
      outPath = outDir + '/' + f.slice(0, -3) + '.out';
      break;
    }
  }
} catch {
  // No input directory: fall through to stdin (the sample check).
}
if (text === null) text = readFileSync(0, 'utf8');

const rows = JSON.parse(text);

// A field is quoted exactly when it holds a comma, a quote, LF or CR.
const NEED = /[,"\n\r]/;
function quote(s) {
  if (!NEED.test(s)) return s;
  return '"' + (s.includes('"') ? s.replaceAll('"', '""') : s) + '"';
}

// Trie node: n = full dotted name, i = column index (-1 until sorted),
// k = null-prototype child map (key -> node) or null, c = is a column.
const root = { n: '', i: -1, k: Object.create(null), c: 0 };
const byName = Object.create(null); // full dotted name -> node (merges spellings)
const colNames = [];
const cellNodes = []; // leaf node per cell, row after row
const cellText = []; // finished CSV text per cell
const rowStart = [0];

function walk(obj, parent) {
  let kids = parent.k;
  if (kids === null) kids = parent.k = Object.create(null);
  for (const key in obj) {
    let node = kids[key];
    if (node === undefined) {
      const name = parent === root ? key : parent.n + '.' + key;
      node = byName[name];
      if (node === undefined) {
        node = { n: name, i: -1, k: null, c: 0 };
        byName[name] = node;
      }
      kids[key] = node;
    }
    const v = obj[key];
    const t = typeof v;
    if (t === 'object' && v !== null && !Array.isArray(v)) {
      walk(v, node);
    } else {
      if (node.c === 0) {
        node.c = 1;
        colNames.push(node.n);
      }
      cellNodes.push(node);
      // string: decoded text; array: compact JSON; null: empty cell;
      // number/boolean: String() matches JSON.stringify for JSON values.
      if (t === 'string') {
        cellText.push(quote(v));
      } else if (v === null) {
        cellText.push('');
      } else if (t === 'object') {
        // An array: compact JSON. With 2+ items its text always holds a
        // comma, so it is always quoted; only quotes inside need doubling,
        // and no scan for the other triggers is needed. Shorter arrays go
        // through the general check.
        const s = JSON.stringify(v);
        cellText.push(
          v.length >= 2
            ? '"' + (s.includes('"') ? s.replaceAll('"', '""') : s) + '"'
            : quote(s),
        );
      } else {
        // Number or boolean: String() matches JSON.stringify here.
        cellText.push(String(v));
      }
    }
  }
}

for (let r = 0; r < rows.length; r++) {
  walk(rows[r], root);
  rowStart.push(cellNodes.length);
}

colNames.sort();
const cols = colNames.length;
for (let i = 0; i < cols; i++) byName[colNames[i]].i = i;

let out;
if (cols === 0) {
  out = '\n'.repeat(rows.length + 1);
} else {
  const header = new Array(cols);
  for (let i = 0; i < cols; i++) header[i] = quote(colNames[i]);
  const parts = [header.join(',') + '\n'];

  // Precomputed comma runs for sparse rows.
  const runs = new Array(cols);
  runs[0] = '';
  for (let i = 1; i < cols; i++) runs[i] = runs[i - 1] + ',';

  const dense = new Array(cols).fill('');
  for (let r = 0; r < rows.length; r++) {
    const a = rowStart[r];
    const b = rowStart[r + 1];
    const k = b - a;
    if (k === 0) {
      parts.push(runs[cols - 1] + '\n');
    } else if (k * 4 < cols) {
      // Sparse: insertion-sort this row's cells by column index in place.
      for (let j = a + 1; j < b; j++) {
        const node = cellNodes[j];
        const cell = cellText[j];
        const idx = node.i;
        let m = j - 1;
        while (m >= a && cellNodes[m].i > idx) {
          cellNodes[m + 1] = cellNodes[m];
          cellText[m + 1] = cellText[m];
          m--;
        }
        cellNodes[m + 1] = node;
        cellText[m + 1] = cell;
      }
      let line = runs[cellNodes[a].i] + cellText[a];
      let prev = cellNodes[a].i;
      for (let j = a + 1; j < b; j++) {
        const idx = cellNodes[j].i;
        line += runs[idx - prev] + cellText[j];
        prev = idx;
      }
      parts.push(line + runs[cols - 1 - prev] + '\n');
    } else {
      // Dense: scatter into the reused array and let join do the commas.
      for (let j = a; j < b; j++) dense[cellNodes[j].i] = cellText[j];
      parts.push(dense.join(',') + '\n');
      for (let j = a; j < b; j++) dense[cellNodes[j].i] = '';
    }
  }
  out = parts.join('');
}

if (outPath !== null) writeFileSync(outPath, out);
else process.stdout.write(out);
