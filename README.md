# Nonogram Solver — Probe & Search

[![Competition](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/c/nonogram-solver-01-run-20261202)
[![Rank](https://make.fun/badge/nonogram-solver-01-run-20261202/chenzui9577/nonogram-solver/rank.svg)](https://make.fun/c/nonogram-solver-01-run-20261202)
[![Reward](https://make.fun/badge/nonogram-solver-01-run-20261202/chenzui9577/nonogram-solver/reward.svg)](https://make.fun/c/nonogram-solver-01-run-20261202)

A nonogram (picross) solver for [make.fun's nonogram solver bounty](https://make.fun/c/nonogram-solver-01-run-20261202).
One run reads every instance under `/input/<id>/puzzle.txt` and writes a grid
that satisfies every row and column clue to `/output/<id>/solution.txt`.

## Algorithm

Three layers, all in `main.ts` (Node 22, built-in modules only):

1. **Exact line deduction** — for each row/column, a placement dynamic
   program (prefix counts of known cells + forward/backward tables over
   block placements) computes which values each cell can still take; cells
   every consistent placement agrees on are fixed. Iterated across rows and
   columns to a fixed point.
2. **Probing** — every unknown cell is tried both ways on a copy with full
   propagation. A value that leads to a contradiction is ruled out, and
   cells both trials agree on are fixed. Repeated until a full pass moves
   nothing. This is the layer that cracks the randomly drawn puzzles, where
   line deduction alone settles almost nothing on the large instances.
3. **Search** — depth-first branching on the first unknown cell of the line
   with the fewest unknowns, probing again at every node.

Determinism is a hard rule of the contest, so every limit is counted in
**line solves (work)**, never in wall-clock time, and no random source or
environment value influences the result: two runs on the same set produce
byte-identical output (verified locally). A per-puzzle work budget, scaled
by puzzle area, bounds the search so a single hard instance cannot starve
the rest of the set; if it is exhausted, the best propagated partial grid
is written, which is always a well-formed answer.

## Local results (kit practice set, kit checker)

- This solver: **600,000 / 1,000,000** — 6 of 10 instances fully solved
  (both 15–25, both 20–30 and both 40–50 tier puzzles), ~15 s for the whole
  set on a local machine.
- House baseline `line-guess 1.0.0` on the same set: **200,000 / 1,000,000**
  (2 of 10 solved).
- The four 60–70 tier puzzles resist line solving almost completely (a
  fixed point leaves ~4,400 of ~4,420 cells unknown) and are bounded by the
  work budget; on self-generated random sets of other sizes the solver
  shows the same profile (small and mid-size solved, largest bounded).

## Layout

- `main.ts` — the whole solver and entry point.
- `.makefun/owner.json` — wallet claim file for the entry.

MIT licensed — see `LICENSE`.
