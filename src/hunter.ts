import { Bot } from './bot.js';
import { type PageState, type CellInfo, type DrinkTarget } from './parser.js';
import { metrics } from './metrics.js';
import { logEvent } from './db.js';
import {
  locationName,
  nearestBank,
  bankDistanceScore,
  nearestHighScoreCoord,
  getBuildingAt,
} from 'ravenblack';
import {
  AP_SECS_PER_TICK,
  BANK_THRESHOLD,
  BOT_MODE,
  FIGHT_HUNTERS,
  MAP_SIZE,
  SINGLE_RUN,
  SWEEP_DELAY_MS,
  SWEEP_MODE,
  THIEF_MIN_BANK_SCORE,
  MIN_AP_TO_HUNT,
  AP_CHECK_INTERVAL_SECS,
} from './config.js';

// Sentinel stored in a cell's drained-set once every human there is dry. Humans
// all share the POST form `t=0|0`, so they have no unique name to dedup on — we
// track "this cell's humans are drained" as a whole instead. Prefixed with a NUL
// so it can never collide with a real vampire name.
export const HUMANS_DRAINED = '\u0000humans-drained';

export function coordQuadrant(x: number, y: number): 'NW' | 'NE' | 'SW' | 'SE' {
  const ns = y <= 100 ? 'N' : 'S';
  const ew = x <= 100 ? 'W' : 'E';
  return `${ns}${ew}`;
}

export function coordRing(x: number, y: number): 'center' | 'mid' | 'outer' {
  const dist = Math.max(Math.abs(x - 100), Math.abs(y - 100));
  if (dist <= 33) return 'center';
  if (dist <= 66) return 'mid';
  return 'outer';
}

const UNSAFE_SLEEP_BUILDING_TYPES = new Set(['bank', 'transit', 'pub']);

export function isUnsafeSleepCoord(x: number, y: number): boolean {
  const b = getBuildingAt(x, y);
  return b !== undefined && UNSAFE_SLEEP_BUILDING_TYPES.has(b.type);
}

export class Hunter {
  private dirX = 1; // +1 = east, -1 = west
  private dirY = -1; // -1 = NE (y decreasing), +1 = SE (y increasing)
  private drained = new Map<string, Set<string>>(); // "x,y" → drained vampire names + HUMANS_DRAINED
  private robbed = new Map<string, Set<string>>(); // "x,y" → robbed vampire names
  private prevPos: { x: number; y: number } | null = null;
  private momentumDir: { dx: number; dy: number } | null = null;
  private bankingDisabled = false;
  private momentumLeft = 0;
  private spiralDirs = [
    { dx: 1, dy: 0 },
    { dx: 0, dy: 1 },
    { dx: -1, dy: 0 },
    { dx: 0, dy: -1 },
  ] as const;
  private spiralDirIdx = 0;
  private spiralLegLen = 1;
  private spiralStepInLeg = 0;
  private spiralLegsDone = 0;

  constructor(private readonly bot: Bot) {}

  private log(msg: string): void {
    const t = new Date().toTimeString().slice(0, 8);
    console.log(`[${t}] ${msg}`);
  }

  private drainedAt(x: number, y: number): Set<string> {
    const key = `${x},${y}`;
    if (!this.drained.has(key)) this.drained.set(key, new Set());
    return this.drained.get(key)!;
  }

  private robbedAt(x: number, y: number): Set<string> {
    const key = `${x},${y}`;
    if (!this.robbed.has(key)) this.robbed.set(key, new Set());
    return this.robbed.get(key)!;
  }

  private nextSweepPos(x: number, y: number): { x: number; y: number } {
    let ny = y + this.dirY;
    if (ny < 1) {
      this.dirY = 1;
      ny = y + 1;
    } else if (ny > MAP_SIZE) {
      this.dirY = -1;
      ny = y - 1;
    }
    return { x: x + this.dirX, y: ny };
  }

  private nextSpiralPos(x: number, y: number): { x: number; y: number } {
    const dir = this.spiralDirs[this.spiralDirIdx]!;
    this.spiralStepInLeg++;
    if (this.spiralStepInLeg >= this.spiralLegLen) {
      this.spiralStepInLeg = 0;
      this.spiralDirIdx = (this.spiralDirIdx + 1) % 4;
      this.spiralLegsDone++;
      if (this.spiralLegsDone % 2 === 0) {
        this.spiralLegLen++;
      }
    }
    const nx = x + dir.dx;
    const ny = y + dir.dy;
    if (nx < 1 || nx > MAP_SIZE || ny < 1 || ny > MAP_SIZE) {
      // Reset spiral leg length if we hit the map edge so we don't march off-map.
      this.spiralLegLen = 1;
      this.spiralStepInLeg = 0;
      this.spiralLegsDone = 0;
      return {
        x: Math.max(1, Math.min(MAP_SIZE, nx)),
        y: Math.max(1, Math.min(MAP_SIZE, ny)),
      };
    }
    return { x: nx, y: ny };
  }

  private stepToward(x: number, y: number, tx: number, ty: number): { x: number; y: number } {
    return {
      x: Math.max(1, Math.min(MAP_SIZE, x + Math.sign(tx - x))),
      y: Math.max(1, Math.min(MAP_SIZE, y + Math.sign(ty - y))),
    };
  }

  private pickSafeMove(
    state: PageState,
    desiredX: number,
    desiredY: number,
    avoidUnsafeSleep = false,
  ): { x: number; y: number } {
    const isAllowed = (cx: number, cy: number, cell?: CellInfo): boolean => {
      if (cell && cell.threats.length > 0) return false;
      if (avoidUnsafeSleep && isUnsafeSleepCoord(cx, cy)) return false;
      return true;
    };
    const desired = state.grid.get(`${desiredX},${desiredY}`);
    if (isAllowed(desiredX, desiredY, desired)) {
      return { x: desiredX, y: desiredY };
    }
    // Avoid cell with hunter/paladin/werewolf (and unsafe sleep buildings when requested):
    // pick closest safe adjacent cell.
    let best: { x: number; y: number } | null = null;
    let bestDist = Infinity;
    for (const cell of state.grid.values()) {
      if (cell.isCurrent) continue;
      if (!isAllowed(cell.coord.x, cell.coord.y, cell)) continue;
      const d = Math.abs(cell.coord.x - desiredX) + Math.abs(cell.coord.y - desiredY);
      if (d < bestDist) {
        bestDist = d;
        best = { x: cell.coord.x, y: cell.coord.y };
      }
    }
    return best ?? { x: desiredX, y: desiredY };
  }

  // True if this drink target should be skipped as already-drained. Vampires dedup
  // by their unique name; humans (POST `t=0|0`) share one name, so they're gated by
  // the per-cell HUMANS_DRAINED sentinel instead.
  private isDrained(drained: Set<string>, t: DrinkTarget): boolean {
    return t.method === 'post' ? drained.has(HUMANS_DRAINED) : drained.has(t.name);
  }

  private async drinkAll(state: PageState): Promise<void> {
    let cur = state;
    const { x, y } = cur.position; // drinking never moves us
    const drained = this.drainedAt(x, y);
    const key = `${x},${y}`;

    // Re-inspect the cell after every drink (the drink response carries a fresh
    // grid). Vampires are drunk once each; humans are drunk repeatedly — each POST
    // `t=0|0` drains one of possibly several humans in the cell — until a drink
    // yields 0 pints (all dry). The iteration cap is a safety net against any page
    // that keeps offering a form we can't clear.
    for (let i = 0; i < 30; i++) {
      // Reserve 1 AP to leave if standing on a bank, transit station, or pub.
      const minAp = isUnsafeSleepCoord(x, y) || cur.bankForm !== null ? 1 : 0;
      if (cur.ap <= minAp) return;
      const cell = cur.grid.get(key);
      if (!cell) return;

      const available = cell.drinkTargets
        .filter(t => !this.isDrained(drained, t))
        // Prioritize humans (POST) before vampires (GET)
        .sort((a, b) => (a.method === b.method ? 0 : a.method === 'post' ? -1 : 1));
      const target = available[0];
      if (!target) return;

      this.log(`Drinking from '${target.name}' (${target.method}) at ${locationName(x, y)}`);
      const { state: next, pints } = await this.bot.drink(target, cur.zToken);
      cur = next;
      if (target.method === 'get') drained.add(target.name); // this vampire is now dry

      if (pints === 0) {
        this.log(`  → already drained`);
        if (target.method === 'post') drained.add(HUMANS_DRAINED); // no more drinkable humans here
        continue;
      }

      this.log(`  → got ${pints} pint(s)`);
      metrics.pintsTotal.inc(pints);
      if (target.method === 'post') {
        metrics.humansBitten.inc();
        metrics.sessionHumans.inc();
        metrics.humanSightings.inc({ quadrant: coordQuadrant(x, y), ring: coordRing(x, y) });
      } else {
        metrics.vampiresBitten.inc();
      }
      metrics.sessionPints.inc(pints);
      await logEvent('drink', { target: target.name, pints, pos: { x, y }, ap: next.ap });
      // update AP metrics after each drink
      metrics.ap.set(next.ap);
      metrics.apEta.set(Math.max(0, (next.maxAp - next.ap) * AP_SECS_PER_TICK));
    }
  }

  private async robAll(state: PageState): Promise<void> {
    let cur = state;
    const { x, y } = cur.position; // robbing never moves us
    const robbed = this.robbedAt(x, y);
    const key = `${x},${y}`;

    for (let i = 0; i < 30; i++) {
      // Reserve 1 AP to leave if standing on a bank, transit station, or pub.
      const minAp = isUnsafeSleepCoord(x, y) || cur.bankForm !== null ? 1 : 0;
      if (cur.ap <= minAp) return;
      const cell = cur.grid.get(key);
      if (!cell) return;

      const available = cell.robTargets
        .filter(t => !robbed.has(t.name))
        // Prioritize yellow-highlighted (.rich) targets first
        .sort((a, b) => Number(b.isRich) - Number(a.isRich));
      const target = available[0];
      if (!target) return;

      const richTag = target.isRich ? ' [RICH]' : '';
      this.log(`Robbing '${target.name}'${richTag} at ${locationName(x, y)}`);
      const prevCoins = cur.coins;
      const { state: next, coins } = await this.bot.rob(target, cur.zToken);
      cur = next;
      robbed.add(target.name);

      const delta =
        prevCoins !== null && next.coins !== null ? Math.max(coins, next.coins - prevCoins) : coins;
      metrics.robsTotal.inc();
      if (target.isRich) metrics.richRobsTotal.inc();
      if (delta > 0) {
        metrics.coinsStolenTotal.inc(delta);
        metrics.sessionCoinsStolen.inc(delta);
      }
      if (next.coins !== null) metrics.coins.set(next.coins);
      this.log(`  → stole ${delta} coin(s)`);
      await logEvent('rob', {
        target: target.name,
        pos: { x, y },
        ap: next.ap,
      });
      metrics.ap.set(next.ap);
      metrics.apEta.set(Math.max(0, (next.maxAp - next.ap) * AP_SECS_PER_TICK));
    }
  }

  private async actOnCurrentCell(state: PageState): Promise<void> {
    if (BOT_MODE === 'thief') {
      await this.robAll(state);
    } else {
      await this.drinkAll(state);
    }
  }

  private async fightAll(state: PageState): Promise<void> {
    const cell = state.grid.get(`${state.position.x},${state.position.y}`);
    if (!cell?.hunters.length) return;
    metrics.huntersEncountered.inc(cell.hunters.length);
    for (const hunter of cell.hunters) {
      this.log(`Fighting hunter '${hunter}'`);
      const next = await this.bot.fight(hunter, state.zToken);
      const killed =
        next.grid.get(`${state.position.x},${state.position.y}`)?.hunters.includes(hunter) ===
        false;
      if (killed) {
        metrics.huntersKilled.inc();
        this.log(`  → killed`);
      }
    }
  }

  private targetAp(maxAp: number): number {
    return MIN_AP_TO_HUNT > 0 ? Math.min(MIN_AP_TO_HUNT, maxAp) : maxAp;
  }

  async waitForFullAp(): Promise<void> {
    metrics.hunting.set(0);
    while (true) {
      let state = await this.bot.fetchPage();
      if (!state.loggedIn) {
        this.log('Session expired while waiting for AP — re-authenticating');
        if (!(await this.bot.login())) {
          this.log('Re-login failed while waiting for AP, retrying in 5m');
          await sleep(300_000);
          continue;
        }
        state = await this.bot.fetchPage();
      }
      const { ap, maxAp } = state;
      const goal = this.targetAp(maxAp);
      metrics.ap.set(ap);
      metrics.apMax.set(maxAp);
      if (ap >= goal) {
        metrics.apEta.set(0);
        this.log(`AP ready (${ap}/${maxAp}, target ${goal})`);
        return;
      }
      const remainingSecs = (goal - ap) * AP_SECS_PER_TICK;
      const waitSecs = Math.min(remainingSecs, AP_CHECK_INTERVAL_SECS);
      const wakeTime = new Date(Date.now() + waitSecs * 1000).toTimeString().slice(0, 5);
      this.log(
        `AP ${ap}/${maxAp} (target ${goal}) — sleeping ${Math.round(waitSecs / 60)}m (until ~${wakeTime})`,
      );
      metrics.apEta.set(remainingSecs);
      await this.sleepUpdatingMetrics(waitSecs, ap, goal);
    }
  }

  private async sleepUpdatingMetrics(
    totalSecs: number,
    apStart: number,
    maxAp: number,
  ): Promise<void> {
    const started = Date.now();
    while (true) {
      const elapsed = (Date.now() - started) / 1000;
      if (elapsed >= totalSecs) break;
      const current = Math.min(maxAp, apStart + elapsed / AP_SECS_PER_TICK);
      metrics.ap.set(current);
      metrics.apEta.set(Math.max(0, (maxAp - current) * AP_SECS_PER_TICK));
      await sleep(Math.min(60_000, (totalSecs - elapsed) * 1000));
    }
  }

  // Count of still-actionable humans / vampires in a cell.
  private availableTargets(cell: CellInfo): { h: number; v: number } {
    if (BOT_MODE === 'thief') {
      const rb = this.robbedAt(cell.coord.x, cell.coord.y);
      const v = cell.vampires.filter(n => !rb.has(n)).length;
      return { h: 0, v };
    }
    const cd = this.drainedAt(cell.coord.x, cell.coord.y);
    // Humans can't be deduped by name (all "Human"); once the cell is drained the
    // sentinel zeroes them out, otherwise every visible human still counts.
    const h = cd.has(HUMANS_DRAINED) ? 0 : cell.humans.length;
    const v = cell.vampires.filter(n => !cd.has(n)).length;
    return { h, v };
  }

  private cellScore(cell: CellInfo): number {
    if (cell.threats.length > 0) return 0;
    const { h, v } = this.availableTargets(cell);
    if (BOT_MODE === 'thief') {
      if (v === 0) return 0;
      return v * 10 + bankDistanceScore(cell.coord.x, cell.coord.y) * 10;
    }
    // Humans weighted heavier — clusters of them are the main food source
    return h * 10 + v * 3;
  }

  private nextThiefSweepPos(state: PageState, x: number, y: number): { x: number; y: number } {
    if (bankDistanceScore(x, y) < THIEF_MIN_BANK_SCORE) {
      const zone = nearestHighScoreCoord(x, y, THIEF_MIN_BANK_SCORE);
      return this.stepToward(x, y, zone.x, zone.y);
    }

    const rawSweep = SWEEP_MODE === 'spiral' ? this.nextSpiralPos(x, y) : this.nextSweepPos(x, y);
    const sweepCell = state.grid.get(`${rawSweep.x},${rawSweep.y}`);
    if (
      bankDistanceScore(rawSweep.x, rawSweep.y) >= THIEF_MIN_BANK_SCORE &&
      (!sweepCell || sweepCell.threats.length === 0)
    ) {
      return rawSweep;
    }

    // Stay inside the high-score bank-far zone: pick the best safe adjacent square.
    let best: { x: number; y: number } | null = null;
    let bestScore = -1;
    for (const cell of state.grid.values()) {
      if (cell.isCurrent || cell.threats.length > 0) continue;
      const cx = cell.coord.x,
        cy = cell.coord.y;
      const bScore = bankDistanceScore(cx, cy);
      if (bScore < THIEF_MIN_BANK_SCORE) continue;
      const isPrev = this.prevPos && this.prevPos.x === cx && this.prevPos.y === cy;
      const isDiag = cx !== x && cy !== y;
      const score = bScore + (isDiag ? 0.005 : 0) - (isPrev ? 0.1 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = { x: cx, y: cy };
      }
    }
    return best ?? rawSweep;
  }

  private logGrid(state: PageState): void {
    const rows: string[] = [];
    for (const cell of state.grid.values()) {
      const h = cell.humans.length,
        v = cell.vampires.length;
      if (!h && !v) continue;
      const { h: avH, v: avV } = this.availableTargets(cell);
      const here = cell.isCurrent ? '*' : ' ';
      rows.push(
        `  ${here} ${locationName(cell.coord.x, cell.coord.y)}  ${v}v/${h}h  (${avV}v/${avH}h available)`,
      );
    }
    if (rows.length) this.log('Visible:\n' + rows.join('\n'));
  }

  private findBestAdjacentTarget(state: PageState, x: number, y: number): CellInfo | null {
    let best: CellInfo | null = null;
    let bestScore = 0;
    let bestIsDiagonal = false;
    const avoidUnsafeSleep = state.ap <= 1;

    for (const cell of state.grid.values()) {
      if (cell.isCurrent) continue;
      if (avoidUnsafeSleep && isUnsafeSleepCoord(cell.coord.x, cell.coord.y)) continue;
      const score = this.cellScore(cell);
      if (score === 0) continue;
      const isDiagonal = cell.coord.x !== x && cell.coord.y !== y;
      if (score > bestScore || (score === bestScore && isDiagonal && !bestIsDiagonal)) {
        best = cell;
        bestScore = score;
        bestIsDiagonal = isDiagonal;
      }
    }
    return best;
  }

  async tick(state: PageState): Promise<void> {
    const { x, y } = state.position;
    if (state.coins !== null) metrics.coins.set(state.coins);

    // 0. Never sleep in a bank, transit station, or pub: if down to our last AP on one,
    // immediately relocate to a safe adjacent street cell before AP hits 0.
    if (state.ap <= 1 && (isUnsafeSleepCoord(x, y) || state.bankForm !== null)) {
      const fallback = this.nextSweepPos(x, y);
      const safe = this.pickSafeMove(state, fallback.x, fallback.y, true);
      if (safe.x !== x || safe.y !== y) {
        this.log(
          `AP=${state.ap} on unsafe sleep square (${locationName(x, y)}) — relocating to ${locationName(safe.x, safe.y)}`,
        );
        const next = await this.bot.move(safe.x, safe.y);
        metrics.movesTotal.inc();
        if (next.position.x !== x || next.position.y !== y) {
          this.prevPos = { x, y };
          metrics.posX.set(next.position.x);
          metrics.posY.set(next.position.y);
          metrics.ap.set(next.ap);
          metrics.apEta.set(Math.max(0, (next.maxAp - next.ap) * AP_SECS_PER_TICK));
        }
      }
      return;
    }

    const current = state.grid.get(`${x},${y}`);

    // 1. Act on available targets in current cell (rob in thief mode, drink in hunt mode)
    if (BOT_MODE === 'thief') {
      const robbed = this.robbedAt(x, y);
      const availableRobs = current?.robTargets.filter(t => !robbed.has(t.name)) ?? [];
      if (availableRobs.length) {
        await this.robAll(state);
        return;
      }
    } else {
      const drained = this.drainedAt(x, y);
      const available = current?.drinkTargets.filter(t => !this.isDrained(drained, t)) ?? [];
      if (available.length) {
        await this.drinkAll(state);
        return;
      }
    }

    // 2. Bank coins if carrying more than BANK_THRESHOLD (deposit only; keep >= 2 AP so we
    // can step off the bank cell immediately after depositing and never sleep inside a bank).
    if (
      !this.bankingDisabled &&
      state.coins !== null &&
      state.coins > BANK_THRESHOLD &&
      state.ap >= 2
    ) {
      if (state.bankForm) {
        this.log(`Depositing ${state.coins} coins at ${locationName(x, y)}`);
        const after = await this.bot.deposit(state.bankForm, state.coins, state.zToken);
        if (after.coins !== null && after.coins >= state.coins) {
          this.log(
            `ERROR: Bank deposit did not reduce coins (${state.coins} -> ${after.coins}) — disabling banking for this session`,
          );
          this.bankingDisabled = true;
        } else {
          const deposited = after.coins !== null ? state.coins - after.coins : state.coins;
          metrics.coinsBanked.inc(deposited);
          metrics.coins.set(after.coins ?? 0);
        }
        // Step off the bank cell right away so we don't linger or sleep in a bank.
        if (
          after.ap >= 1 &&
          (isUnsafeSleepCoord(after.position.x, after.position.y) || after.bankForm !== null)
        ) {
          const fallback = this.nextSweepPos(after.position.x, after.position.y);
          const safe = this.pickSafeMove(after, fallback.x, fallback.y, true);
          if (safe.x !== after.position.x || safe.y !== after.position.y) {
            this.log(`Leaving bank → ${locationName(safe.x, safe.y)}`);
            const moved = await this.bot.move(safe.x, safe.y);
            metrics.movesTotal.inc();
            metrics.posX.set(moved.position.x);
            metrics.posY.set(moved.position.y);
            metrics.ap.set(moved.ap);
            metrics.apEta.set(Math.max(0, (moved.maxAp - moved.ap) * AP_SECS_PER_TICK));
          }
        }
        return;
      }
      const bank = nearestBank(x, y);
      const step = this.stepToward(x, y, bank.x, bank.y);
      const safe = this.pickSafeMove(state, step.x, step.y);
      this.log(
        `Coins=${state.coins} > ${BANK_THRESHOLD} — heading to bank at ${locationName(bank.x, bank.y)} via ${locationName(safe.x, safe.y)}`,
      );
      const next = await this.bot.move(safe.x, safe.y);
      metrics.movesTotal.inc();
      if (next.position.x !== x || next.position.y !== y) {
        metrics.posX.set(next.position.x);
        metrics.posY.set(next.position.y);
        metrics.ap.set(next.ap);
        metrics.apEta.set(Math.max(0, (next.maxAp - next.ap) * AP_SECS_PER_TICK));
      }
      return;
    }

    // 3. Avoid hunters/paladins/werewolves by default (only fight if FIGHT_HUNTERS=true)
    if (FIGHT_HUNTERS) {
      await this.fightAll(state);
    }

    // 4. Move directly toward highest-scoring safe adjacent cell (most humans, then vampires)
    this.logGrid(state);
    const target = this.findBestAdjacentTarget(state, x, y);
    if (target) {
      const { h: avH, v: avV } = this.availableTargets(target);
      const tx = target.coord.x,
        ty = target.coord.y;
      if (avH > 0) {
        this.momentumDir = { dx: Math.sign(tx - x), dy: Math.sign(ty - y) };
        this.momentumLeft = 5;
      }
      this.log(`Best target ${locationName(tx, ty)} [${avH}h/${avV}v] — moving there`);
      const next = await this.bot.move(tx, ty);
      metrics.movesTotal.inc();
      if (next.position.x !== x || next.position.y !== y) {
        this.prevPos = { x, y };
        metrics.posX.set(next.position.x);
        metrics.posY.set(next.position.y);
        metrics.ap.set(next.ap);
        metrics.apEta.set(Math.max(0, (next.maxAp - next.ap) * AP_SECS_PER_TICK));
        this.logGrid(next);
        await this.actOnCurrentCell(next);
      }
      return;
    }

    // 5. Continue in last human-discovery direction if momentum remains, else spiral/sweep
    let rawNext: { x: number; y: number };
    if (BOT_MODE === 'thief') {
      rawNext = this.nextThiefSweepPos(state, x, y);
    } else if (this.momentumDir && this.momentumLeft > 0) {
      this.momentumLeft--;
      const mx = Math.max(1, Math.min(MAP_SIZE, x + this.momentumDir.dx));
      const my = Math.max(1, Math.min(MAP_SIZE, y + this.momentumDir.dy));
      if (mx === x && my === y) {
        this.momentumLeft = 0;
        rawNext = SWEEP_MODE === 'spiral' ? this.nextSpiralPos(x, y) : this.nextSweepPos(x, y);
      } else {
        rawNext = { x: mx, y: my };
      }
    } else {
      rawNext = SWEEP_MODE === 'spiral' ? this.nextSpiralPos(x, y) : this.nextSweepPos(x, y);
    }

    const { x: nx, y: ny } = this.pickSafeMove(state, rawNext.x, rawNext.y, state.ap <= 1);
    this.log(`Sweeping → ${locationName(nx, ny)}  AP=${state.ap}`);
    const next = await this.bot.move(nx, ny);
    metrics.movesTotal.inc();

    if (next.position.x === x && next.position.y === y) {
      // Move rejected by server (City Limits) — reverse x direction & clear momentum
      this.log(`Hit city edge at ${locationName(x, y)} — reversing direction`);
      this.dirX *= -1;
      this.momentumLeft = 0;
    } else {
      this.prevPos = { x, y };
      metrics.posX.set(next.position.x);
      metrics.posY.set(next.position.y);
      metrics.ap.set(next.ap);
      metrics.apEta.set(Math.max(0, (next.maxAp - next.ap) * AP_SECS_PER_TICK));
      this.logGrid(next);
      await this.actOnCurrentCell(next);
    }
  }

  async run(waitForFull: boolean): Promise<void> {
    if (waitForFull) {
      if (SINGLE_RUN) {
        let state = await this.bot.fetchPage();
        if (!state.loggedIn) {
          this.log('Session expired — re-authenticating');
          if (!(await this.bot.login())) {
            this.log('Re-login failed, stopping');
            return;
          }
          state = await this.bot.fetchPage();
        }
        const goal = this.targetAp(state.maxAp);
        metrics.ap.set(state.ap);
        metrics.apMax.set(state.maxAp);
        if (state.ap < goal) {
          metrics.apEta.set((goal - state.ap) * AP_SECS_PER_TICK);
          metrics.hunting.set(0);
          this.log(
            `AP ${state.ap}/${state.maxAp} below target ${goal} — exiting (single-run mode)`,
          );
          return;
        }
        metrics.apEta.set(0);
      } else {
        await this.waitForFullAp();
      }
    }

    metrics.sessionPints.set(0);
    metrics.sessionHumans.set(0);
    metrics.sessionCoinsStolen.set(0);
    metrics.hunting.set(1);
    this.log(`${BOT_MODE === 'thief' ? 'Thief' : 'Hunt'} started`);

    while (true) {
      const state = await this.bot.fetchPage();

      if (!state.loggedIn) {
        this.log('Session expired — re-authenticating');
        if (!(await this.bot.login())) {
          this.log('Re-login failed, stopping');
          return;
        }
        continue;
      }

      const {
        ap,
        maxAp,
        position: { x, y },
      } = state;
      metrics.ap.set(ap);
      metrics.apMax.set(maxAp);
      metrics.posX.set(x);
      metrics.posY.set(y);

      this.log(`AP=${ap}/${maxAp}  at ${locationName(x, y)}`);

      if (ap <= 0) {
        metrics.hunting.set(0);
        if (SINGLE_RUN) {
          this.log('AP exhausted — done (single-run mode)');
          return;
        }
        this.log('AP exhausted — waiting for next hunt threshold');
        await this.waitForFullAp();
        metrics.hunting.set(1);
        metrics.sessionPints.set(0);
        metrics.sessionHumans.set(0);
        metrics.sessionCoinsStolen.set(0);
        continue;
      }

      await this.tick(state);
      await sleep(SWEEP_DELAY_MS);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
