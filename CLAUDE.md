# skeleton — Vampire Bot

Automated hunting bot for [RavenBlack Vampires](https://quiz.ravenblack.net/blood.pl).
Plays as **Vespertine**. Written in [Blood](https://github.com/anomalyco/blood) (`v0.0.19`), compiled to a native Linux binary.

## Game mechanics

- **Map**: 200×200 grid, coordinates 1–200 on each axis. City Limits at edges (can't enter).
- **AP**: max 90, 1 AP per 15 min. Every move or drink costs 1 AP.
- **Targets**:
  - Vampires: drink via GET `?action=drink&target=Name&z=TOKEN` (z-token required). Uniquely named, so dedup drained ones by name.
  - Humans: drink via POST `action=drink&t=0|0` (NOT `target=`, it's `t=`). **Every** co-located human uses the identical `t=0|0` form — there is NO unique per-human id. So a cell with N humans still yields one drink target; you must drink `t=0|0` repeatedly (re-parsing the grid the drink response returns) until a drink yields 0 pints, which means all humans in the cell are dry.
- **Per-cell drain**: once you've drunk from a target, they're "drained" at that position until they move. Track this to avoid retry loops. Vampires: track by name. Humans: track with a per-cell `HUMANS_DRAINED` sentinel (they can't be name-deduped) — set it when a drink returns 0 pints. `cellScore`/adjacent-target checks must honour this sentinel, else drained humans keep scoring as "available" and the bot oscillates back onto them, burning AP (the `(172,12) ⇄ (173,11)` loop bug).
- **Hunters**: enemy vampires with fight links — fight before sweeping.
- **Z-token**: session CSRF token in all nav links (`?z=...`). Required for GET drink, not for POST moves.

## HTML quirks (critical for parsing)

- **Current cell**: the center `<td>` with **no** `input[name="x"]`. Contains `<b>VampireName</b>`.
- **City Limits cells**: `<td class="cityblock">` at map edges ALSO have no `input[name="x"]`. The parser must skip them (by class or `(City Limits)` text) — otherwise every one collapses onto the current-cell key `(cx,cy)` and an empty edge cell clobbers the real current cell, wiping out its human/drink target. This was the "seen but not drunk near the border" bug.
- **Adjacent cells**: have a move form with `input[name="x"]` and `input[name="y"]`.
- **Vampire in cell**: `<a href*="viewvamp=Name">` link + drink GET link with `action=drink&target=Name`.
- **Human in current cell**: `<span class="human">Human</span>` + POST form with `input[name="action" value="drink"]` and `input[name="t" value="0|0"]`.
- **Human in adjacent cell**: `<span class="human">Human</span>` only — no form.
- **Human detection**: read `td span.human` directly. Do NOT strip forms/links and scan leftover text — that counts our own `<b>Name</b>` (and bold vampire names) as a phantom human in the current cell.
- **Position**: derive from **grid geometry**, NOT the median of visible coordinates. Find the current cell (the `<td>` with no move form that isn't City Limits) and read an orthogonal neighbour's `x`/`y`: right → `(x-1,y)`, left → `(x+1,y)`, below → `(x,y-1)`, above → `(x,y+1)`. Median-of-coordinates is wrong at every map edge — the 3×3 window is asymmetric there (e.g. north edge shows y-values `{0,1}`; the median picks the adjacent row `(182,1)` instead of the true hole `(182,0)`), so moves read as "position unchanged" and the sweeper loops forever reversing direction without spending AP.
- **AP**: text node `"Action Points: 81/90"` inside a bordered `<div>`.
- **Anti-bot**: JS call `anti_robot(Array("hex",...), 'pixels', 'fieldName')` — decode pixel data, render as PNG, get user input, POST `action=robot&fieldName=answer`. After clearing, **retry the original request** (gate clears but does not re-authenticate).

## Sweep strategy

- **No targets visible**: move diagonally (NE/SE/NW/SW) to reveal the most new squares per move.
- **Targets visible in adjacent cells**: move directly to the highest-scoring cell (no forced diagonal).
- **Scoring**: `humans × 10 + vampires × 3` — prioritise human clusters.
- **Direction**: `dirX` (±1 east/west) + `dirY` (±1 NE/SE). Bounce on y-boundary (1 or 200). Reverse `dirX` when a move is rejected by the server (City Limits detected by position not changing after move).
- **After every move**: immediately evaluate the new cell for targets and drink without waiting for the next tick.

## File map

| File | Purpose |
|---|---|
| `package.blood` / `package.lock` | Blood package manifest, capability grants, and locked dependencies (`config`, `http`, `image`, `metrics`, `pg`) |
| `src/main.blood` | Entry: config → metrics server → DB → cookie jar → signal watcher → login → `hunter_run` |
| `src/config.blood` | All env vars (`.env` + process env via `config.Loader`) and constants |
| `src/session.blood` | `http.Client` + `http.CookieJar` + exponential backoff retry, cookie persistence, anti-bot PNG solver (`image.png_encode`) |
| `src/bot.blood` | `BotApi` effect service + `LiveBot` layer (login, move, drink, rob, fight, deposit) |
| `src/parser.blood` | Pure Blood HTML DOM parser → `PageState` + `CellInfo` grid + Omnibank Deposit safety guard |
| `src/ravenblack.blood` | 100 streets, 410 buildings (banks, transit, pubs, lairs), `location_name`, `nearest_bank`, `bank_distance_score`, `nearest_high_score_coord`, `is_unsafe_sleep_coord` |
| `src/hunter.blood` | Sweep logic (spiral/diagonal/thief), target scoring, banking circuit breaker, safe-sleep relocation, AP sleep, drained tracking |
| `src/db.blood` | `HuntLog` effect service + `PgHuntLog` layer (`pg`, `skeleton_hunt_log` table only) |
| `src/metrics.blood` | Prometheus registry (`metrics`) + HTTP `/metrics` handler (`http.Handler`) on `:8080` |
| `src/*_tests.blood` | Unit tests for `ravenblack`, `parser`, `config`, `metrics`, `session`, and `hunter` |

## Running

```bash
# check, lint, test, build
blood check
blood lint
blood test
blood build --release -o ./skeleton

# run
WAIT_FOR_FULL_AP=false ./skeleton

# skip AP wait and stop after AP exhausted
WAIT_FOR_FULL_AP=false SINGLE_RUN=true ./skeleton
```

## Environment variables

```
VAMPIRE_NAME=       # required
VAMPIRE_PASS=       # required
VAMPIRE_COOKIE_PQ=  # optional, injected session cookie (Docker/K8s)
VAMPIRE_COOKIE_IP=  # optional, injected session cookie (Docker/K8s)
WAIT_FOR_FULL_AP=   # default true — wait for full AP before sweep
SINGLE_RUN=         # default false — exit after AP exhausted
SWEEP_DELAY=        # seconds between ticks (default 3, min 3)
METRICS_PORT=       # default 8080
DATABASE_URL=       # optional PostgreSQL — enables hunt logging
COOKIE_FILE=        # default .cookies.json
```

## Database

Only writes to `skeleton_hunt_log`. Never touches city-crawler tables.
Shares the same PostgreSQL instance as city-crawler (vampires.terrible.engineering) — that is a public site, skeleton must never write to its tables.

## Known issues / things to verify

- **Human detection**: parser reads `td span.human`. Verify with `logGrid()` output that humans appear when visible and that the current cell does NOT show a phantom human.
- **Anti-bot image path**: logged as `[anti-bot] Image: <path>` — path occasionally appears blank in terminal output but image still opens.
- **City Limits**: detected by position not changing after a move attempt. `dirX` reverses on detection.

## Related repos

- `city-crawler` at `../city-crawler` — public React map app (vampires.terrible.engineering). Shares DB but must remain separate. Navigation util: `src/services/navigation.ts` (Chebyshev distance). City data: `src/data/cityData.ts` (200 streets, buildings, transit, banks).
