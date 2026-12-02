# Nonogram Solver — make.fun bounty entry

[![make.fun](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/Sixtyseconds5/makefun-nonogram-solver-01/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/Sixtyseconds5/makefun-nonogram-solver-01/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A fast, deterministic nonogram solver in a single file, built for
[make.fun's "Build the best nonogram solver, 2 December 2026" bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202)
($150 in USDC). Referral: `bny55a6b`.

## What it does

`main.ts` reads ten nonogram puzzles (`puzzle.txt`: width and height, then
the block lengths of every row and every column) from
`$MAKEFUN_INPUT_DIR/<id>/` and writes a satisfying grid for each to
`$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` (`#` filled, `.` empty, one line a
row), in one run of well under the 60-second wall budget.

It is written from scratch in plain JavaScript (Node 22 runs the `.ts` file
as-is, no dependencies, no network):

- **Exact line solving**: a forward/backward dynamic program over each
  line's blocks finds the cells every placement agrees on. Lines are
  re-solved to a fixed point, only dirty lines re-solved, with scratch
  buffers reused so the hot loop allocates nothing.
- **Probing** (small puzzles): when propagation stalls, every unknown cell
  is tried both ways; a value that contradicts is ruled out, and cells both
  trials agree on are fixed.
- **Depth-first search, branching on the most constrained line**: the line
  (row or column) with the fewest placements, counted exactly by DP. A line
  with few placements is branched over whole placements at once (each fixes
  the entire line); a loose line is branched on the cell the line is most
  sure about (fill share farthest from even odds), likelier value first.
- **Work budgets, never the clock**: the search is budgeted in line solves
  (500,000 for the whole set, 200,000 per puzzle), so two runs on the same
  set write byte-identical answers. A puzzle that exhausts its budget is
  answered with its partial grid (unknowns written empty): a valid answer
  in the stated format, worth 0 points, so the entry still passes.

## Local results

On the kit's practice set (`grade-local` data): **600,000 / 1,000,000**
— 6 of 10 puzzles solved (i001–i006, every puzzle up to 49×40), against
the house baseline line-guess 1.0.0's **200,000** (2 of 10). The four
60–70 puzzles are not solved inside the work budget: at those sizes line
solving settles almost nothing (over 99% of cells stay unknown) and every
line still holds 10^5–10^8 placements, so the search has no constrained
line to branch on. Two fresh generator draws (new seeds, same tiers)
scored 600,000 (6/10) and 500,000 (5/10; the 49×47 puzzle there needs
more search than the budget allows). Full practice run takes ~12 s here,
deterministic across runs (verified byte-identical).

## Run it

Requires Node 22 (the grader runs Node 22.23.4; the file is plain
JavaScript in a `.ts` file, so no build step or install is needed):

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` is the whole entry: it reads `$MAKEFUN_INPUT_DIR` (default
`/input`) and `$MAKEFUN_OUTPUT_DIR` (default `/output`), creating each
output directory itself.

## License

MIT — see [LICENSE](LICENSE).
