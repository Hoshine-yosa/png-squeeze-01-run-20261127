# makefun-png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Hoshine-yosa/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Hoshine-yosa/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG re-encoder for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty. One program, `main.ts`, answers all 8 instances of a set (1280×720 RGBA screenshots) in a single run, writing each as `/output/<id>/image.png`.

## How it works

1. **Decode** each stored RGBA PNG to raw pixels (own decoder: chunk walk, zlib inflate, all five PNG un-filters).
2. **Pick the cheapest exact representation** per image:
   - ≤ 256 distinct RGBA colours → palette (colour type 3), transparent entries first, ordered by frequency, luminance, or RGB value, with `tRNS` when any alpha < 255;
   - all grey + opaque → grey (type 0); all grey + alpha → grey+alpha (type 4);
   - opaque colour → RGB (type 2); otherwise RGBA (type 6);
   - when a single fully transparent value is all the transparency there is, a `tRNS` key stands in for the alpha channel (type 0/2 instead of 4/6).
3. **Filter + compress**: every form's filter choices are screened at zlib level 6 — fixed filters, per-row minimum-sum-of-|signed-byte|, fewest-distinct-byte-pairs, and brute force (each row's five filters compressed after the 32 KiB before it) — and the winner is written with zlib level 9 under the default and filtered strategies.
4. **Deterministic**: no clock, no randomness, no environment input beyond the input/output directories, so two runs write byte-identical outputs. If any instance fails to encode, the input file is copied through, which is still an exact, valid answer.

Only Node built-ins are used; nothing is installed or fetched at run time.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

In the grader it runs as `node /bot/main.ts`, reading `/input/<id>/image.png` and writing `/output/<id>/image.png`.

## Practice-set result

On the kit's practice set the entry scores **703,048** (all 8 instances exact), against **420,399** for make.fun's fixed-paeth 1.0.0 house baseline and 666,667 for the scale compressor's own size. One run over the set takes about 19 s wall on this machine, inside the 60 s budget, and two runs write byte-identical outputs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=532te6gz&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
