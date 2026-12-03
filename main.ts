// Nonogram solver built on three layers, all deterministic (every limit is
// counted in line solves -- work -- never in wall-clock time, and no random
// source is read, so two runs on the same input are byte-identical):
//
//   1. Exact line deduction by placement dynamic programming: prefix counts
//      of known cells plus forward/backward tables over block placements
//      give, for every cell, whether it can still be filled / emptied.
//   2. Probing: each unknown cell is tried both ways on a copy with full
//      propagation; a value that contradicts is ruled out, and cells both
//      trials agree on are fixed. Repeated to a fixed point.
//   3. Depth-first search over the remaining cells (first unknown cell of
//      the line with the fewest unknowns), probing again at every node.
//
// A per-puzzle work budget bounds the search so one hard instance can never
// starve the rest of the set; on exhaustion the best propagated partial grid
// is written (unknown cells empty), which is always a well-formed answer.
//
// Cell encoding: 0 = unknown, 1 = filled, 2 = empty.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const parts = lines[0]!.trim().split(/\s+/).map(Number);
  const width = parts[0]!;
  const height = parts[1]!;
  const clue = (s: string): number[] => {
    const t = s.trim();
    if (t === '0' || t === '') return [];
    return t.split(/\s+/).map(Number);
  };
  const rows: number[][] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]!));
  const cols: number[][] = [];
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]!));
  return { width, height, rows, cols };
}

// ---- Solver state ------------------------------------------------------------
interface Solver {
  puzzle: Puzzle;
  lineClues: number[][];
  lineLen: Int32Array;
  temp: Int8Array;      // scratch line buffer
  before: Int8Array;    // copy of the line before deduction
  prefE: Int32Array;    // prefix counts of EMPTY cells
  prefF: Int32Array;    // prefix counts of FILLED cells
  fwd: Uint8Array;      // placement DP tables, reused across calls
  bwd: Uint8Array;
  canEmpty: Uint8Array;
  fillMark: Int32Array; // difference array of covering placements
  work: number;         // line solves spent on this puzzle
  workLimit: number;    // deterministic budget, in line solves
}

function makeSolver(puzzle: Puzzle, workLimit: number): Solver {
  const lineClues = [...puzzle.rows, ...puzzle.cols];
  const lineLen = new Int32Array(lineClues.length);
  for (let i = 0; i < puzzle.height; i++) lineLen[i] = puzzle.width;
  for (let i = 0; i < puzzle.width; i++) lineLen[puzzle.height + i] = puzzle.height;
  const maxLen = Math.max(puzzle.width, puzzle.height);
  let maxBlocks = 0;
  for (const c of lineClues) if (c.length > maxBlocks) maxBlocks = c.length;
  const tableSize = (maxBlocks + 1) * (maxLen + 2);
  return {
    puzzle, lineClues, lineLen,
    temp: new Int8Array(maxLen),
    before: new Int8Array(maxLen),
    prefE: new Int32Array(maxLen + 1),
    prefF: new Int32Array(maxLen + 1),
    fwd: new Uint8Array(tableSize),
    bwd: new Uint8Array(tableSize),
    canEmpty: new Uint8Array(maxLen),
    fillMark: new Int32Array(maxLen + 1),
    work: 0, workLimit,
  };
}

// ---- Exact line deduction ------------------------------------------------------
// Writes every cell that all consistent placements agree on back into `cells`.
// Returns the number of cells changed, or -1 on contradiction.
function deduceLine(s: Solver, cells: Int8Array, clue: number[]): number {
  const L = cells.length;
  const k = clue.length;
  const { prefE, prefF, fwd, bwd, canEmpty, fillMark } = s;
  prefE[0] = 0; prefF[0] = 0;
  for (let i = 0; i < L; i++) {
    prefE[i + 1] = prefE[i]! + (cells[i] === EMPTY ? 1 : 0);
    prefF[i + 1] = prefF[i]! + (cells[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => prefE[b]! - prefE[a]! === 0;
  const noFilled = (a: number, b: number): boolean => prefF[b]! - prefF[a]! === 0;

  // fwd[j * W1 + i]: blocks 0..j-1 fit into the first i cells.
  const W1 = L + 1;
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W1;
    const prev = (j - 1) * W1;
    fwd[base] = 0;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[base + i - 1] === 1 && cells[i - 1] !== FILLED;
      if (!ok) {
        const st = i - len;
        if (st >= 0 && noEmpty(st, i)) {
          if (j === 1) ok = fwd[st] === 1;
          else ok = st >= 1 && cells[st - 1] !== FILLED && fwd[prev + st - 1] === 1;
        }
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return -1;

  // bwd[j * W2 + i]: blocks j..k-1 fit into cells [i, L).
  const W2 = L + 2;
  const kb = k * W2;
  for (let i = 0; i <= L; i++) bwd[kb + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W2;
    const next = (j + 1) * W2;
    bwd[base + L] = 0;
    for (let i = L - 1; i >= 0; i--) {
      let ok = cells[i] !== FILLED && bwd[base + i + 1] === 1;
      if (!ok) {
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          if (j === k - 1) ok = bwd[kb + e] === 1;
          else ok = e < L && cells[e] !== FILLED && bwd[next + e + 1] === 1;
        }
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }

  for (let c = 0; c < L; c++) {
    canEmpty[c] = 0;
    fillMark[c] = 0;
  }
  fillMark[L] = 0;
  for (let c = 0; c < L; c++) {
    if (cells[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) { canEmpty[c] = 1; break; }
    }
  }
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    const jb = j * W1;
    for (let st = 0; st + len <= L; st++) {
      if (!noEmpty(st, st + len)) continue;
      const left = j === 0 ? fwd[st] === 1
        : st >= 1 && cells[st - 1] !== FILLED && fwd[jb + st - 1] === 1;
      if (!left) continue;
      const e = st + len;
      const right = j === k - 1 ? bwd[kb + e] === 1
        : e < L && cells[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[st] = fillMark[st]! + 1;
      fillMark[e] = fillMark[e]! - 1;
    }
  }
  let changed = 0;
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c]!;
    const canFill = run > 0;
    const canEmp = canEmpty[c] === 1;
    if (!canFill && !canEmp) return -1;
    if (cells[c] === UNKNOWN) {
      if (canFill && !canEmp) { cells[c] = FILLED; changed++; }
      else if (canEmp && !canFill) { cells[c] = EMPTY; changed++; }
    }
  }
  return changed;
}

// ---- Propagation ---------------------------------------------------------------
// Status codes: 1 ok, 0 contradiction, -1 work budget exhausted.
function applyLine(s: Solver, grid: Int8Array, line: number, changedOut: number[]): number {
  const { width, height } = s.puzzle;
  const len = s.lineLen[line]!;
  const buf = s.temp.subarray(0, len);
  if (line < height) {
    const base = line * width;
    for (let x = 0; x < width; x++) buf[x] = grid[base + x]!;
  } else {
    const x = line - height;
    for (let y = 0; y < height; y++) buf[y] = grid[y * width + x]!;
  }
  s.before.set(buf);
  const r = deduceLine(s, buf, s.lineClues[line]!);
  if (r < 0) return 0;
  changedOut.length = 0;
  if (r > 0) {
    if (line < height) {
      const base = line * width;
      for (let x = 0; x < width; x++) {
        if (buf[x] !== s.before[x]) { grid[base + x] = buf[x]!; changedOut.push(base + x); }
      }
    } else {
      const x = line - height;
      for (let y = 0; y < height; y++) {
        if (buf[y] !== s.before[y]) { grid[y * width + x] = buf[y]!; changedOut.push(y * width + x); }
      }
    }
  }
  return 1;
}

function propagate(s: Solver, grid: Int8Array, startLines: number[]): number {
  const { width, height } = s.puzzle;
  const total = height + width;
  const inQueue = new Uint8Array(total);
  const queue: number[] = [];
  for (const l of startLines) if (!inQueue[l]) { inQueue[l] = 1; queue.push(l); }
  const changed: number[] = [];
  let head = 0;
  while (head < queue.length) {
    const line = queue[head++]!;
    inQueue[line] = 0;
    if (++s.work > s.workLimit) return -1;
    const st = applyLine(s, grid, line, changed);
    if (st === 0) return 0;
    for (const cellIdx of changed) {
      const y = (cellIdx / width) | 0;
      const x = cellIdx - y * width;
      const cross = line < height ? height + x : y;
      if (!inQueue[cross]) { inQueue[cross] = 1; queue.push(cross); }
    }
  }
  return 1;
}

function isSolved(grid: Int8Array): boolean {
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return false;
  return true;
}

function allLineList(s: Solver): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.puzzle.height + s.puzzle.width; i++) out.push(i);
  return out;
}

// ---- Probing ---------------------------------------------------------------------
// Returns 1 = solved (grid holds a full solution), 0 = contradiction,
// 2 = stuck after probing, -1 = work budget exhausted.
function probe(s: Solver, grid: Int8Array, startLines: number[]): number {
  const { width, height } = s.puzzle;
  let st = propagate(s, grid, startLines);
  if (st !== 1) return st === 0 ? 0 : -1;
  if (isSolved(grid)) return 1;
  for (let moved = true; moved;) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      const y = (cell / width) | 0;
      const x = cell - y * width;
      const lines = [y, height + x];
      const trialA = grid.slice();
      trialA[cell] = FILLED;
      const stA = propagate(s, trialA, lines);
      if (stA === -1) return -1;
      if (stA === 1 && isSolved(trialA)) { grid.set(trialA); return 1; }
      const trialB = grid.slice();
      trialB[cell] = EMPTY;
      const stB = propagate(s, trialB, lines);
      if (stB === -1) return -1;
      if (stB === 1 && isSolved(trialB)) { grid.set(trialB); return 1; }
      if (stA === 0 && stB === 0) return 0;
      let changed = false;
      if (stA === 0) {
        grid.set(trialB);
        changed = true;
      } else if (stB === 0) {
        grid.set(trialA);
        changed = true;
      } else {
        const dirty = new Set<number>();
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && trialA[i] !== UNKNOWN && trialA[i] === trialB[i]) {
            grid[i] = trialA[i]!;
            const cy = (i / width) | 0;
            dirty.add(cy);
            dirty.add(height + (i - cy * width));
            changed = true;
          }
        }
        if (changed) {
          const pst = propagate(s, grid, [...dirty]);
          if (pst === 0) return 0;
          if (pst === -1) return -1;
          if (isSolved(grid)) return 1;
        }
      }
      if (changed) moved = true;
    }
  }
  return isSolved(grid) ? 1 : 2;
}

// ---- Search ------------------------------------------------------------------------
function branchCell(s: Solver, grid: Int8Array): number {
  const { width, height } = s.puzzle;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < height; y++) {
    let n = 0;
    let first = -1;
    const base = y * width;
    for (let x = 0; x < width; x++) {
      if (grid[base + x] === UNKNOWN) { n++; if (first < 0) first = base + x; }
    }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  for (let x = 0; x < width; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < height; y++) {
      if (grid[y * width + x] === UNKNOWN) { n++; if (first < 0) first = y * width + x; }
    }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  return best;
}

function search(s: Solver, grid: Int8Array, startLines: number[]): Int8Array | null {
  const { width, height } = s.puzzle;
  const st = probe(s, grid, startLines);
  if (st === 1) return grid;
  if (st !== 2) return null;
  const cell = branchCell(s, grid);
  if (cell < 0) return null;
  const y = (cell / width) | 0;
  const x = cell - y * width;
  for (const v of [FILLED, EMPTY]) {
    const copy = grid.slice();
    copy[cell] = v;
    const out = search(s, copy, [y, height + x]);
    if (out !== null) return out;
    if (s.work > s.workLimit) return null;
  }
  return null;
}

function solvePuzzle(puzzle: Puzzle): Int8Array {
  const area = puzzle.width * puzzle.height;
  // Deterministic work budget in line solves, scaled by area. The caps keep
  // the whole 10-puzzle set comfortably inside its shared wall budget even
  // when every large puzzle uses its full allowance.
  const workLimit = area <= 1000 ? 12000 : area <= 2600 ? 100000 : 18000;
  const s = makeSolver(puzzle, workLimit);
  const grid = new Int8Array(area);
  const out = search(s, grid, allLineList(s));
  return out !== null ? out : grid;
}

// ---- Entry point ---------------------------------------------------------------------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(INPUT_DIR).sort();
for (const id of ids) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8'));
  const grid = solvePuzzle(puzzle);
  const lines: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    const base = y * puzzle.width;
    for (let x = 0; x < puzzle.width; x++) row += grid[base + x] === FILLED ? '#' : '.';
    lines.push(row);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), lines.join('\n') + '\n');
}
