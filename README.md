# PNG Squeeze — Pure-JavaScript Lossless PNG Recompressor

[![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![make.fun](https://img.shields.io/badge/make.fun-bounty-ff69b4)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor written in pure JavaScript (Node.js built-ins only, no
dependencies) for the [make.fun](https://make.fun) competition
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127).

## What it does

`main.ts` reads 8 screenshots (`/input/<id>/image.png`, 1280×720 RGBA) and writes
losslessly recompressed PNGs to `/output/<id>/image.png`, in one run, deterministically
(same input always produces the same bytes).

1. **Decode** — a small self-contained PNG decoder (all colour types, bit depth 8).
2. **Analyse** — one pass per image: grey?, opaque?, distinct colours, single
   transparent-colour key.
3. **Reduce** — the smallest exact representation per image:
   - ≤ 256 distinct colours → palette (type 3), entries ordered by frequency or
     by luminance, transparent entries first so `tRNS` stays short;
   - all grey → grey (type 0) or grey+alpha (type 4);
   - all opaque, or a single transparent colour key → RGB (type 2) with a `tRNS`
     key, otherwise RGBA (type 6).
4. **Filter search** — a small portfolio of per-row filter strategies, keeping the
   smallest real output:
   - `none`: every row unfiltered (wins on flat/solid screenshots, where long runs
     and repeated rows stay matchable by LZ77);
   - `pairs`: per row, the filter with the fewest distinct adjacent byte pairs
     (a cheap proxy for LZ77 matchability);
   - `brute`: per row, the filter whose zlib level-4 encoding of that row, with
     the previous 32 KiB as dictionary, is smallest (grey forms only).
5. **Deflate** — Node's built-in `zlib` at level 9 (default and filtered
   strategies), keeping the smallest stream. Output is a strict PNG: only `IHDR`,
   `PLTE`, `tRNS`, `IDAT`, `IEND`, bit depth 8, not interlaced, one zlib stream.

## Practice-set result

Grade-local on the kit practice set: **702,921 / 1,000,000** (per-instance
664–742 points; every instance answered, outputs byte-identical across runs).
Local wall for all 8 instances: ~10 s (sandbox budget is 60 s).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
