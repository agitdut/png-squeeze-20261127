[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/agitdut/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/agitdut/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# PNG Squeeze — smallest lossless PNG

A lossless PNG encoder for make.fun's ["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty. One program, `main.ts` (Node 22, stdlib only), reads 8 screenshots of 1280×720 RGBA from `/input/<id>/image.png` and writes each back as `/output/<id>/image.png` in as few bytes as it can — every pixel's red, green, blue and alpha decode exactly, including a fully transparent pixel's colour — inside one 60-second wall for the whole set.

## How it squeezes

Per image, it screens every lossless shape the pixels can take and keeps the
smallest by a real zlib run:

- **Colour-type reduction** — palette (type 3, with per-entry tRNS) when the image holds at most 256 colours, in three palette orders (by count, by luminance, by first appearance); grey (type 0) or grey+alpha (type 4) when every pixel is grey; RGB (type 2) or RGBA (type 6) otherwise, with a single-colour tRNS key when the only non-opaque pixels share one fully transparent value.
- **Per-row filter choice** — every row unfiltered, every row one fixed filter (Sub / Up / Paeth), or each row its own filter by the minimum-sum heuristic, the fewest-distinct-byte-pairs heuristic, or brute force (each of the five filters weighed by a real deflate of that row against the 32 KiB written before it). Screened at zlib level 6.
- **Final squeeze** — the winning filtered data is re-compressed at zlib level 9 (default and filtered strategies, plus the level-6 stream itself, which sometimes wins on noisy rows) and with the stream split into 8 blocks behind sync flushes so each block gets its own Huffman table; the smallest stream wins. Block splitting helps because screenshots mix flat UI, text and photo-like patches.

Only the chunks IHDR, PLTE (type 3 only), tRNS, IDAT and IEND are written; bit depth is always 8, never interlaced. The program is deterministic: no clock, no randomness, a fixed amount of work per image, so two runs produce byte-identical outputs.

## Run

```sh
node main.ts
# or, on the practice set:
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice set results

On the kit's practice set (8 screenshots, 1280×720), the program writes the set in **552,539 bytes total**, against **708,151 bytes** for the house baseline (fixed-paeth 1.0.0) and **582,079 bytes** for the kit's scale compressor — about 22% smaller than the baseline — scoring **711,412** (baseline: 420,399) in ~17 s on one CPU, well inside the 60 s wall. Two runs on the practice set produce byte-identical outputs (verified by sha256).

## Files

- `main.ts` — the whole encoder: PNG decoder, analysis, palette forms, filters, screen, final deflate variants.
- `LICENSE` — MIT.
