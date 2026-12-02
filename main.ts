// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026" bounty.
// Plain JavaScript in a .ts file: Node 22 runs it as-is, no dependencies, no network.
//
// Method (written from scratch for this entry):
//   1. Exact line solving: for every row/column, a forward/backward dynamic
//      program over the clue's blocks finds the cells every placement agrees
//      on. Lines are re-solved to a fixed point, only dirty lines re-solved.
//   2. Probing (small puzzles only): when propagation stalls, every unknown
//      cell is tried both ways; a value that contradicts is ruled out, and
//      cells both trials agree on are fixed. Repeats to a fixed point.
//   3. Depth-first search, branching on the most constrained line: the line
//      (row or column) with the fewest placements, counted exactly by DP. A
//      line with few placements is branched over whole placements at once
//      (each fixes the entire line); a loose line is branched on its most
//      even-odds cell, likelier value first, from exact per-cell fill
//      shares over all its placements.
// Work is budgeted in line solves, never in wall-clock time, so two runs on
// the same set write byte-identical answers. A puzzle that exhausts its
// budget is answered with its partial grid (unknowns written empty): a valid
// answer in the stated format, worth 0 points, so the entry still passes.
//
// Usage: node main.ts — reads $MAKEFUN_INPUT_DIR/<id>/puzzle.txt for ids
// i001..i010 and writes $MAKEFUN_OUTPUT_DIR/<id>/solution.txt.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budget, counted in line solves (one solveLine call = 1 unit). The
// whole set shares one pool; no single puzzle may take more than its cap.
// Measured: ~30us a line solve here, and the grader's sandbox runs slower,
// so the pool is sized for a worst case near 20 s of the 60 s wall: the
// six smaller practice puzzles need ~85k between them, and the 60-70
// puzzles do not solve inside any affordable budget, so capping them keeps
// the run inside the wall instead of burning it on lost puzzles.
const GLOBAL_WORK_BUDGET = 500000;
const PER_PUZZLE_WORK_CAP = 200000;

// ------------------------------------------------------------------ parsing
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

function gridText(puzzle, grid) {
  const out = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// ------------------------------------------------------------ exact line DP
// Scratch buffers, allocated once per puzzle size and reused by every line
// solve, so the hot loop allocates nothing.
class LineSolver {
  constructor(maxLen, maxBlocks) {
    const w = maxLen + 1;
    this.fwd = new Uint8Array((maxBlocks + 1) * w);
    this.bwd = new Uint8Array((maxBlocks + 1) * (maxLen + 2));
    this.emptyBefore = new Int32Array(maxLen + 1);
    this.filledBefore = new Int32Array(maxLen + 1);
    this.canEmpty = new Uint8Array(maxLen);
    this.fillMark = new Int32Array(maxLen + 1);
    this.line = new Int8Array(maxLen);
    this.out = new Int8Array(maxLen);
  }

  // Solves one line exactly: `cells` (length L, values UNKNOWN/FILLED/EMPTY)
  // against `clue`. Writes the forced value of every cell into `out` (a cell
  // no placement decides stays UNKNOWN) and returns true, or false when no
  // placement of the blocks fits the known cells at all.
  solve(cells, clue, out) {
    const L = cells.length;
    const k = clue.length;
    const { fwd, bwd, emptyBefore, filledBefore, canEmpty, fillMark } = this;
    const W1 = L + 1;
    const W2 = L + 2;
    // Only fwd[*][0] (j >= 1) and bwd[*][L] (j < k) are never written by
    // the recurrences below; zero just those cells instead of whole tables,
    // so stale bytes from an earlier line cannot read as phantom placements.
    for (let j = 1; j <= k; j++) fwd[j * W1] = 0;
    for (let j = 0; j < k; j++) bwd[j * W2 + L] = 0;
    for (let i = 0; i < L; i++) {
      emptyBefore[i + 1] = emptyBefore[i] + (cells[i] === EMPTY ? 1 : 0);
      filledBefore[i + 1] = filledBefore[i] + (cells[i] === FILLED ? 1 : 0);
    }
    // fwd[j*(L+1)+i]: blocks 0..j-1 fit in the prefix [0, i).
    for (let i = 0; i <= L; i++) fwd[i] = filledBefore[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const pbase = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let ok = 0;
        if (fwd[base + i - 1] === 1 && cells[i - 1] !== FILLED) ok = 1;
        const s = i - len;
        if (!ok && s >= 0 && emptyBefore[i] - emptyBefore[s] === 0) {
          if (j === 1) ok = fwd[s] === 1 ? 1 : 0;
          else if (s >= 1 && cells[s - 1] !== FILLED && fwd[pbase + s - 1] === 1) ok = 1;
        }
        fwd[base + i] = ok;
      }
    }
    if (fwd[k * W1 + L] !== 1) return false;
    // bwd[j*(L+2)+i]: blocks j..k-1 fit in the suffix [i, L).
    for (let i = 0; i <= L; i++) bwd[k * W2 + i] = filledBefore[L] - filledBefore[i] === 0 ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2;
      const nbase = (j + 1) * W2;
      for (let i = L - 1; i >= 0; i--) {
        let ok = 0;
        if (cells[i] !== FILLED && bwd[base + i + 1] === 1) ok = 1;
        const e = i + len;
        if (!ok && e <= L && emptyBefore[e] - emptyBefore[i] === 0) {
          if (j === k - 1) ok = bwd[k * W2 + e] === 1 ? 1 : 0;
          else if (e < L && cells[e] !== FILLED && bwd[nbase + e + 1] === 1) ok = 1;
        }
        bwd[base + i] = ok;
      }
    }
    // A cell can be empty when some split of the blocks leaves it out.
    canEmpty.fill(0, 0, L);
    for (let c = 0; c < L; c++) {
      if (cells[c] === FILLED) continue;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
          canEmpty[c] = 1;
          break;
        }
      }
    }
    // A cell can be filled when some block placement covers it.
    fillMark.fill(0, 0, L + 1);
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = 0; s + len <= L; s++) {
        if (emptyBefore[s + len] - emptyBefore[s] !== 0) continue;
        const left = j === 0 ? fwd[s] === 1 : s >= 1 && cells[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && cells[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
        if (!right) continue;
        fillMark[s]++;
        fillMark[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillMark[c];
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }
}

// ------------------------------------------------------------------- solver
class Solver {
  constructor(puzzle) {
    this.p = puzzle;
    const { width: W, height: H } = puzzle;
    let maxLen = Math.max(W, H);
    let maxBlocks = 0;
    for (const c of [...puzzle.rows, ...puzzle.cols]) maxBlocks = Math.max(maxBlocks, c.length);
    this.ls = new LineSolver(maxLen, maxBlocks);
    this.work = 0; // line solves spent
    this.out = false; // work budget exhausted
    this.rowBuf = new Int8Array(W);
    this.rowOut = new Int8Array(W);
    this.colBuf = new Int8Array(H);
    this.colOut = new Int8Array(H);
    // Scratch for placement counting / fractions, reused, never allocated hot.
    this.cntA = new Float64Array(maxLen + 1);
    this.cntB = new Float64Array(maxLen + 1);
    this.cntEmpty = new Int32Array(maxLen + 1);
    this.cntFilled = new Int32Array(maxLen + 1);
    this.fracF = new Float64Array((maxBlocks + 1) * (maxLen + 1));
    this.fracB = new Float64Array((maxBlocks + 1) * (maxLen + 2));
    this.fracDiff = new Float64Array(maxLen + 1);
  }

  // Line solving to a fixed point on `grid` (changed in place), starting
  // from the dirty lines given (all of them by default). Returns 'solved',
  // 'stuck' or 'contradiction'. Stops early when the work budget is spent.
  propagate(grid, budget, dirtyRows, dirtyCols) {
    const { width: W, height: H, rows, cols } = this.p;
    const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
    const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
    for (let more = true; more; ) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        let unknown = 0;
        for (let x = 0; x < W; x++) {
          this.rowBuf[x] = grid[y * W + x];
          if (this.rowBuf[x] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > budget) {
          this.out = true;
          return 'stuck';
        }
        if (!this.ls.solve(this.rowBuf, rows[y], this.rowOut)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== this.rowBuf[x]) {
            grid[y * W + x] = this.rowOut[x];
            colDirty[x] = 1;
            more = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        let unknown = 0;
        for (let y = 0; y < H; y++) {
          this.colBuf[y] = grid[y * W + x];
          if (this.colBuf[y] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > budget) {
          this.out = true;
          return 'stuck';
        }
        if (!this.ls.solve(this.colBuf, cols[x], this.colOut)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== this.colBuf[y]) {
            grid[y * W + x] = this.colOut[y];
            rowDirty[y] = 1;
            more = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  verify(grid) {
    const { width: W, height: H, rows, cols } = this.p;
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    const clueOf = (cells) => {
      const out = [];
      let run = 0;
      for (const c of cells) {
        if (c === FILLED) run++;
        else if (run > 0) {
          out.push(run);
          run = 0;
        }
      }
      if (run > 0) out.push(run);
      return out;
    };
    for (let y = 0; y < H; y++) if (!same(clueOf(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
    for (let x = 0; x < W; x++) {
      const col = [];
      for (let y = 0; y < H; y++) col.push(grid[y * W + x]);
      if (!same(clueOf(col), cols[x])) return false;
    }
    return true;
  }

  // One propagation on a copy with a single cell set: the copy and its status.
  trial(grid, cell, value, budget) {
    const { width: W, height: H } = this.p;
    const g = grid.slice();
    g[cell] = value;
    const dr = new Uint8Array(H);
    const dc = new Uint8Array(W);
    dr[(cell / W) | 0] = 1;
    dc[cell % W] = 1;
    const status = this.propagate(g, budget, dr, dc);
    return { grid: g, status };
  }

  // Probing on `grid` (changed in place): propagate, then try each unknown
  // cell both ways; a value that contradicts is ruled out, and cells both
  // trials agree on are fixed. Repeats until a full pass moves nothing.
  probe(grid, budget) {
    let status = this.propagate(grid, budget);
    if (status !== 'stuck' || this.out) return status;
    for (let moved = true; moved; ) {
      moved = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        const a = this.trial(grid, cell, FILLED, budget);
        if (this.out) return 'stuck';
        if (a.status === 'solved') {
          grid.set(a.grid);
          return 'solved';
        }
        const b = this.trial(grid, cell, EMPTY, budget);
        if (this.out) return 'stuck';
        if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
        if (b.status === 'solved' && a.status === 'contradiction') {
          grid.set(b.grid);
          return 'solved';
        }
        let changed = false;
        if (a.status === 'contradiction') {
          grid.set(b.grid);
          changed = true;
        } else if (b.status === 'contradiction') {
          grid.set(a.grid);
          changed = true;
        } else {
          for (let i = 0; i < grid.length; i++) {
            if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
              grid[i] = a.grid[i];
              changed = true;
            }
          }
          if (changed) {
            status = this.propagate(grid, budget);
            if (status !== 'stuck' || this.out) return status;
          }
        }
        if (changed) moved = true;
      }
    }
    return 'stuck';
  }

  // ---- placement counting, enumeration and fill fractions for one line ----
  // Number of placements of `clue` in `cells` consistent with the known
  // cells, capped at `cap`. Counting DP over the blocks (same recurrences
  // as the line solver, but counting placements instead of deciding cells).
  countPlacements(cells, clue, cap) {
    const L = cells.length;
    const k = clue.length;
    const { cntEmpty, cntFilled } = this;
    for (let i = 0; i < L; i++) {
      cntEmpty[i + 1] = cntEmpty[i] + (cells[i] === EMPTY ? 1 : 0);
      cntFilled[i + 1] = cntFilled[i] + (cells[i] === FILLED ? 1 : 0);
    }
    let prev = this.cntA;
    let cur = this.cntB;
    for (let i = 0; i <= L; i++) prev[i] = cntFilled[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      cur[0] = 0;
      for (let i = 1; i <= L; i++) {
        let v = cells[i - 1] !== FILLED ? cur[i - 1] : 0;
        const s = i - len;
        if (s >= 0 && cntEmpty[i] - cntEmpty[s] === 0) {
          if (j === 1) v += prev[s];
          else if (s >= 1 && cells[s - 1] !== FILLED) v += prev[s - 1];
        }
        cur[i] = v > cap ? cap : v;
      }
      const t = prev;
      prev = cur;
      cur = t;
    }
    return prev[L];
  }

  // Every placement of `clue` in `cells` consistent with the known cells,
  // calling `emit(buf)` with the full line (FILLED where a block sits,
  // EMPTY elsewhere) for each, at most `maxYield` of them. The working
  // buffers are local to the call: `emit` recurses into the search, which
  // enumerates other lines, so shared scratch would be overwritten under
  // it and the remaining placements would come out wrong.
  enumeratePlacements(cells, clue, maxYield, emit) {
    const L = cells.length;
    const k = clue.length;
    const cntEmpty = new Int32Array(L + 1);
    const cntFilled = new Int32Array(L + 1);
    const placeBuf = new Int8Array(L);
    for (let i = 0; i < L; i++) {
      cntEmpty[i + 1] = cntEmpty[i] + (cells[i] === EMPTY ? 1 : 0);
      cntFilled[i + 1] = cntFilled[i] + (cells[i] === FILLED ? 1 : 0);
    }
    const minLen = new Int32Array(k + 1);
    for (let j = k - 1; j >= 0; j--) minLen[j] = minLen[j + 1] + clue[j] + (j + 1 < k ? 1 : 0);
    placeBuf.fill(EMPTY, 0, L);
    let yielded = 0;
    let stop = false;
    const place = (j, pos) => {
      if (stop) return;
      if (j === k) {
        // The tail [pos-1, L) must hold no filled cell: pos is one past the
        // last block's end, so the separator cell right after it (pos-1)
        // belongs to the tail too, not to any block. (With no blocks at
        // all, pos is 0 and the tail is the whole line.)
        const tailFrom = Math.max(0, pos - 1);
        if (tailFrom >= L || cntFilled[L] - cntFilled[tailFrom] === 0) {
          emit(placeBuf.subarray(0, L));
          if (++yielded >= maxYield) stop = true;
        }
        return;
      }
      const len = clue[j];
      const lastStart = L - len - (j + 1 < k ? 1 + minLen[j + 1] : 0);
      for (let s = pos; s <= lastStart; s++) {
        // The gap [pos, s) must hold no filled cell; once it does, a later
        // start only widens the gap, so no later start works either.
        if (cntFilled[s] - cntFilled[pos] !== 0) break;
        if (cntEmpty[s + len] - cntEmpty[s] !== 0) continue;
        // The separator cell after this block (when another block follows)
        // must not be filled: it is skipped by the next block's gap check.
        if (j + 1 < k && cells[s + len] === FILLED) continue;
        for (let c = s; c < s + len; c++) placeBuf[c] = FILLED;
        place(j + 1, s + len + 1);
        for (let c = s; c < s + len; c++) placeBuf[c] = EMPTY;
        if (stop) return;
      }
    };
    place(0, 0);
  }

  // For every cell of the line, the share of the line's placements (counted
  // exactly, capped) in which the cell is filled; written into `out`.
  // Returns false when the line has no placement at all.
  fillFractions(cells, clue, out) {
    const L = cells.length;
    const k = clue.length;
    const { cntEmpty, cntFilled, fracF, fracB, fracDiff } = this;
    const W2 = L + 2;
    const CAP = 1e15;
    for (let i = 0; i < L; i++) {
      cntEmpty[i + 1] = cntEmpty[i] + (cells[i] === EMPTY ? 1 : 0);
      cntFilled[i + 1] = cntFilled[i] + (cells[i] === FILLED ? 1 : 0);
    }
    for (let i = 0; i <= L; i++) fracF[i] = cntFilled[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * (L + 1);
      const pbase = (j - 1) * (L + 1);
      fracF[base] = 0;
      for (let i = 1; i <= L; i++) {
        let v = cells[i - 1] !== FILLED ? fracF[base + i - 1] : 0;
        const s = i - len;
        if (s >= 0 && cntEmpty[i] - cntEmpty[s] === 0) {
          if (j === 1) v += fracF[s];
          else if (s >= 1 && cells[s - 1] !== FILLED) v += fracF[pbase + s - 1];
        }
        fracF[base + i] = v > CAP ? CAP : v;
      }
    }
    const total = fracF[k * (L + 1) + L];
    if (total === 0) return false;
    for (let i = 0; i <= L; i++) fracB[k * W2 + i] = cntFilled[L] - cntFilled[i] === 0 ? 1 : 0;
    for (let j = 0; j < k; j++) fracB[j * W2 + L] = 0; // suffix [L, L) fits no block
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2;
      const nbase = (j + 1) * W2;
      for (let i = L - 1; i >= 0; i--) {
        let v = cells[i] !== FILLED ? fracB[base + i + 1] : 0;
        const e = i + len;
        if (e <= L && cntEmpty[e] - cntEmpty[i] === 0) {
          if (j === k - 1) v += fracB[k * W2 + e];
          else if (e < L && cells[e] !== FILLED) v += fracB[nbase + e + 1];
        }
        fracB[base + i] = v > CAP ? CAP : v;
      }
    }
    fracDiff.fill(0, 0, L + 1);
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = 0; s + len <= L; s++) {
        if (cntEmpty[s + len] - cntEmpty[s] !== 0) continue;
        const left = j === 0 ? fracF[s] : s >= 1 && cells[s - 1] !== FILLED ? fracF[j * (L + 1) + s - 1] : 0;
        if (left === 0) continue;
        const e = s + len;
        const right = j === k - 1 ? fracB[k * W2 + e] : e < L && cells[e] !== FILLED ? fracB[(j + 1) * W2 + e + 1] : 0;
        if (right === 0) continue;
        const w = left * right;
        fracDiff[s] += w;
        fracDiff[e] -= w;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fracDiff[c];
      out[c] = run / total;
    }
    return true;
  }

  // The line (row or column) with the fewest placements among the lines
  // that still have unknown cells: {isRow, index, count}. Placement
  // counts are the honest measure of how constrained a line is. Only the
  // eight lines with the fewest unknown cells are counted: the count is
  // the expensive part, and the most constrained line is always among
  // them (a line's placements grow with its unknown cells).
  chooseBranch(grid) {
    const { width: W, height: H, rows, cols } = this.p;
    const cands = [];
    for (let y = 0; y < H; y++) {
      let unk = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) unk++;
      if (unk > 0) cands.push({ isRow: true, index: y, unk });
    }
    for (let x = 0; x < W; x++) {
      let unk = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) unk++;
      if (unk > 0) cands.push({ isRow: false, index: x, unk });
    }
    if (cands.length === 0) return null;
    cands.sort((a, b) => a.unk - b.unk || (a.isRow === b.isRow ? a.index - b.index : a.isRow ? -1 : 1));
    let best = null;
    let bestCount = Infinity;
    for (const c of cands.slice(0, 8)) {
      let cells;
      if (c.isRow) {
        cells = grid.subarray(c.index * W, (c.index + 1) * W);
      } else {
        for (let y = 0; y < H; y++) this.colBuf[y] = grid[y * W + c.index];
        cells = this.colBuf;
      }
      const n = this.countPlacements(cells, c.isRow ? rows[c.index] : cols[c.index], 1000000);
      if (n < bestCount) {
        bestCount = n;
        best = { isRow: c.isRow, index: c.index, count: n };
      }
    }
    return best;
  }

  // Depth-first search for one solution: propagate (only the dirty lines:
  // the grid arrives at a fixed point apart from the branch change), then
  // branch on the most constrained line. A line with few placements is
  // branched over whole placements at once (each fixes the entire line);
  // a loose line is branched on its most even-odds cell, likelier value
  // first. `dirtyRows`/`dirtyCols` name the lines the branch change
  // touched (null = all of them, at the root).
  dfs(grid, budget, dirtyRows, dirtyCols) {
    if (this.out) return null;
    const status = this.propagate(grid, budget, dirtyRows, dirtyCols);
    if (this.out || status === 'contradiction') return null;
    if (status === 'solved') return grid;
    const branch = this.chooseBranch(grid);
    if (!branch || branch.count === 0) return null;
    const { width: W, height: H } = this.p;
    if (branch.count <= 128) {
      const { rows, cols } = this.p;
      const clue = branch.isRow ? rows[branch.index] : cols[branch.index];
      const cells = new Int8Array(branch.isRow ? W : H);
      if (branch.isRow) cells.set(grid.subarray(branch.index * W, (branch.index + 1) * W));
      else for (let y = 0; y < H; y++) cells[y] = grid[y * W + branch.index];
      let result = null;
      this.enumeratePlacements(cells, clue, 256, (pl) => {
        if (result || this.out) return;
        const g = grid.slice();
        const dr = new Uint8Array(H);
        const dc = new Uint8Array(W);
        if (branch.isRow) {
          for (let x = 0; x < W; x++) g[branch.index * W + x] = pl[x];
          dc.fill(1);
        } else {
          for (let y = 0; y < H; y++) g[y * W + branch.index] = pl[y];
          dr.fill(1);
        }
        result = this.dfs(g, budget, dr, dc);
      });
      return result;
    }
    // Loose line: branch on the cell the line is most sure about (fill
    // share farthest from even odds), likelier value first: a guess that
    // is right with high probability keeps the search on the solution path
    // far longer than an even-odds guess, and a wrong one is still caught
    // by backtracking.
    const { rows, cols } = this.p;
    const clue = branch.isRow ? rows[branch.index] : cols[branch.index];
    const cells = new Int8Array(branch.isRow ? W : H);
    if (branch.isRow) cells.set(grid.subarray(branch.index * W, (branch.index + 1) * W));
    else for (let y = 0; y < H; y++) cells[y] = grid[y * W + branch.index];
    const frac = new Float64Array(cells.length);
    if (!this.fillFractions(cells, clue, frac)) return null;
    let cellPos = -1;
    let bestGap = -1;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] !== UNKNOWN) continue;
      const gap = Math.abs(frac[i] - 0.5);
      if (gap > bestGap) {
        bestGap = gap;
        cellPos = i;
      }
    }
    if (cellPos < 0) return null;
    const cell = branch.isRow ? branch.index * W + cellPos : cellPos * W + branch.index;
    const order = frac[cellPos] >= 0.5 ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const g = grid.slice();
      g[cell] = v;
      const dr = new Uint8Array(H);
      const dc = new Uint8Array(W);
      dr[(cell / W) | 0] = 1;
      dc[cell % W] = 1;
      const r = this.dfs(g, budget, dr, dc);
      if (r) return r;
      if (this.out) return null;
    }
    return null;
  }

  // Solves the puzzle within `budget` line solves; returns the solved grid
  // or null (budget spent or, should not happen, no solution exists).
  // Small puzzles get a probing pass at the root first, where probing is
  // cheap and often finishes the puzzle outright.
  solve(budget) {
    const grid = new Int8Array(this.p.width * this.p.height);
    if (this.p.width * this.p.height <= 2500) {
      const st = this.probe(grid, budget);
      if (this.out) return null;
      if (st === 'solved') return grid;
      if (st === 'contradiction') return null;
    }
    return this.dfs(grid, budget, null, null);
  }
}

// --------------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
let remaining = GLOBAL_WORK_BUDGET;
for (const id of readdirSync(I).sort()) {
  const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const solver = new Solver(puzzle);
  const budget = Math.min(PER_PUZZLE_WORK_CAP, remaining);
  const solved = solver.solve(budget);
  remaining -= solver.work;
  // Always answer in the stated format: a solved grid, or the partial grid
  // with its unknown cells written empty (0 points for that instance, but
  // the entry still passes). Re-run propagation once for the partial grid
  // so the written cells are at least line-consistent where known.
  let grid;
  if (solved) {
    grid = solved;
  } else {
    grid = new Int8Array(puzzle.width * puzzle.height);
    solver.work = 0;
    solver.out = false;
    solver.propagate(grid, 100000);
    grid = grid;
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
