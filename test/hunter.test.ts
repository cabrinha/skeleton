import { describe, it, expect, vi } from 'vitest';
import {
  Hunter,
  HUMANS_DRAINED,
  coordQuadrant,
  coordRing,
  isUnsafeSleepCoord,
} from '../src/hunter.js';
import {
  BANKS,
  TRANSIT_STATIONS,
  BUILDINGS,
  nearestBank,
  bankDistanceScore,
  nearestHighScoreCoord,
} from 'ravenblack';
import type { Bot } from '../src/bot.js';
import type { CellInfo, DrinkTarget, PageState } from '../src/parser.js';

// The sweep/scoring logic lives in private methods; reach them through a typed cast.
type HunterInternals = {
  nextSweepPos(x: number, y: number): { x: number; y: number };
  nextSpiralPos(x: number, y: number): { x: number; y: number };
  stepToward(x: number, y: number, tx: number, ty: number): { x: number; y: number };
  pickSafeMove(state: PageState, desiredX: number, desiredY: number): { x: number; y: number };
  isDrained(drained: Set<string>, t: DrinkTarget): boolean;
  cellScore(cell: CellInfo): number;
  drainedAt(x: number, y: number): Set<string>;
};

function newHunter(): Hunter & HunterInternals {
  // The methods under test never touch the bot, so a stub is fine.
  return new Hunter(undefined as unknown as Bot) as unknown as Hunter & HunterInternals;
}

function cell(
  x: number,
  y: number,
  humans: string[],
  vampires: string[],
  threats: string[] = [],
): CellInfo {
  return {
    coord: { x, y },
    isCurrent: false,
    cellClass: 'street',
    intersectionName: null,
    vampires,
    humans,
    drinkTargets: [],
    robTargets: [],
    hunters: threats.filter(
      t => !t.toLowerCase().includes('paladin') && !t.toLowerCase().includes('werewolf'),
    ),
    threats,
  };
}

describe('nextSweepPos', () => {
  it('steps NE by default (east, y decreasing)', () => {
    expect(newHunter().nextSweepPos(100, 100)).toEqual({ x: 101, y: 99 });
  });

  it('bounces off the north boundary (y=1) and flips to SE', () => {
    const h = newHunter();
    expect(h.nextSweepPos(100, 1)).toEqual({ x: 101, y: 2 });
    // Direction now sticks going south.
    expect(h.nextSweepPos(101, 2)).toEqual({ x: 102, y: 3 });
  });

  it('bounces off the south boundary (y=200) and flips to NE', () => {
    const h = newHunter();
    expect(h.nextSweepPos(50, 200)).toEqual({ x: 51, y: 199 });
  });
});

describe('isDrained', () => {
  const getTarget: DrinkTarget = { name: 'Dracula', method: 'get', params: { target: 'Dracula' } };
  const postTarget: DrinkTarget = {
    name: 'Human(0|0)',
    method: 'post',
    params: { action: 'drink', t: '0|0' },
  };

  it('gates vampires by unique name', () => {
    const h = newHunter();
    const drained = new Set<string>();
    expect(h.isDrained(drained, getTarget)).toBe(false);
    drained.add('Dracula');
    expect(h.isDrained(drained, getTarget)).toBe(true);
  });

  it('gates humans by the per-cell sentinel, not by name', () => {
    const h = newHunter();
    const drained = new Set<string>();
    expect(h.isDrained(drained, postTarget)).toBe(false);
    drained.add(HUMANS_DRAINED);
    expect(h.isDrained(drained, postTarget)).toBe(true);
  });
});

describe('cellScore', () => {
  it('weights humans over vampires', () => {
    // 2 humans * 10 + 1 vampire * 3 = 23.
    expect(newHunter().cellScore(cell(10, 10, ['Human', 'Human'], ['V1']))).toBe(23);
  });

  it('drops drained targets to zero so the bot stops oscillating back onto them', () => {
    const h = newHunter();
    const drained = h.drainedAt(10, 10);
    drained.add(HUMANS_DRAINED); // all humans here are dry
    drained.add('V1'); // this vampire is dry
    expect(h.cellScore(cell(10, 10, ['Human', 'Human'], ['V1']))).toBe(0);
  });

  it('drops cells with hunters, paladins, or werewolves to zero', () => {
    const h = newHunter();
    expect(h.cellScore(cell(10, 10, ['Human', 'Human'], ['V1'], ['Hunter']))).toBe(0);
    expect(h.cellScore(cell(10, 10, ['Human'], [], ['Paladin']))).toBe(0);
    expect(h.cellScore(cell(10, 10, [], ['V1'], ['Werewolf']))).toBe(0);
  });
});

describe('pickSafeMove', () => {
  it('avoids threatened cells and picks a safe neighbor', () => {
    const h = newHunter();
    const grid = new Map<string, CellInfo>();
    grid.set('10,10', { ...cell(10, 10, [], []), isCurrent: true });
    grid.set('11,10', cell(11, 10, ['Human'], [], ['Paladin']));
    grid.set('10,11', cell(10, 11, [], []));
    const state: PageState = {
      loggedIn: true,
      ap: 50,
      maxAp: 90,
      coins: 0,
      position: { x: 10, y: 10 },
      zToken: null,
      bankForm: null,
      grid,
    };
    const move = h.pickSafeMove(state, 11, 10);
    expect(move).toEqual({ x: 10, y: 11 });
  });
});

describe('nextSpiralPos', () => {
  it('moves outward from the center and stays within map bounds', () => {
    const h = newHunter();
    let pos = { x: 100, y: 100 };
    const visited = new Set<string>([`${pos.x},${pos.y}`]);
    for (let i = 0; i < 40; i++) {
      pos = h.nextSpiralPos(pos.x, pos.y);
      expect(pos.x).toBeGreaterThanOrEqual(1);
      expect(pos.x).toBeLessThanOrEqual(200);
      expect(pos.y).toBeGreaterThanOrEqual(1);
      expect(pos.y).toBeLessThanOrEqual(200);
      visited.add(`${pos.x},${pos.y}`);
    }
    expect(visited.size).toBeGreaterThan(20);
  });
});

describe('stepToward', () => {
  it('steps one square toward the target', () => {
    const h = newHunter();
    expect(h.stepToward(10, 10, 15, 7)).toEqual({ x: 11, y: 9 });
    expect(h.stepToward(10, 10, 10, 10)).toEqual({ x: 10, y: 10 });
  });
});

describe('coord helpers & nearestBank', () => {
  it('classifies quadrants and rings', () => {
    expect(coordQuadrant(50, 50)).toBe('NW');
    expect(coordQuadrant(150, 50)).toBe('NE');
    expect(coordQuadrant(50, 150)).toBe('SW');
    expect(coordQuadrant(150, 150)).toBe('SE');
    expect(coordRing(100, 100)).toBe('center');
    expect(coordRing(140, 100)).toBe('mid');
    expect(coordRing(180, 20)).toBe('outer');
  });

  it('finds the nearest bank by Chebyshev distance', () => {
    const bank = nearestBank(174, 27);
    expect(bank.x).toBeGreaterThanOrEqual(1);
    expect(bank.y).toBeGreaterThanOrEqual(1);
    const dist = Math.max(Math.abs(bank.x - 174), Math.abs(bank.y - 27));
    expect(dist).toBeLessThanOrEqual(25);
  });
});

describe('single-run waitForFull behavior', () => {
  it('exits immediately when SINGLE_RUN=true and AP is below maxAp', async () => {
    vi.stubEnv('SINGLE_RUN', 'true');
    vi.resetModules();
    const { Hunter: FreshHunter } = await import('../src/hunter.js');
    const fetchPage = vi.fn().mockResolvedValue({
      loggedIn: true,
      ap: 48,
      maxAp: 90,
      coins: 0,
      position: { x: 100, y: 100 },
      zToken: null,
      bankForm: null,
      grid: new Map(),
    });
    const h = new FreshHunter({ fetchPage } as unknown as Bot);
    await h.run(true);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('starts hunting when AP reaches MIN_AP_TO_HUNT', async () => {
    vi.stubEnv('MIN_AP_TO_HUNT', '85');
    vi.resetModules();
    const { Hunter: FreshHunter } = await import('../src/hunter.js');
    const fetchPage = vi.fn().mockResolvedValue({
      loggedIn: true,
      ap: 85,
      maxAp: 90,
      coins: 0,
      position: { x: 100, y: 100 },
      zToken: null,
      bankForm: null,
      grid: new Map(),
    });
    const h = new FreshHunter({ fetchPage } as unknown as Bot);
    await h.waitForFullAp();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
    vi.resetModules();
  });
});

describe('thief mode', () => {
  it('computes bankDistanceScore=0 at a bank and finds high-score zones', () => {
    expect(bankDistanceScore(3, 165)).toBe(0);
    const zone = nearestHighScoreCoord(3, 165, 0.035);
    expect(bankDistanceScore(zone.x, zone.y)).toBeGreaterThanOrEqual(0.035);
  });

  it('robs rich vampires first, skips humans and drinking, and banks above 5000', async () => {
    vi.stubEnv('BOT_MODE', 'thief');
    vi.resetModules();
    const { Hunter: ThiefHunter } = await import('../src/hunter.js');
    const { BANK_THRESHOLD } = await import('../src/config.js');
    expect(BANK_THRESHOLD).toBe(5000);

    const grid = new Map<string, CellInfo>();
    grid.set('100,100', {
      ...cell(100, 100, ['Human'], ['PoorVamp', 'RichVamp']),
      isCurrent: true,
      drinkTargets: [{ name: 'Human(0|0)', method: 'post', params: { action: 'drink', t: '0|0' } }],
      robTargets: [
        {
          name: 'PoorVamp',
          action: 'rob',
          method: 'get',
          params: { target: 'PoorVamp' },
          isRich: false,
        },
        {
          name: 'RichVamp',
          action: 'rob',
          method: 'get',
          params: { target: 'RichVamp' },
          isRich: true,
        },
      ],
    });

    const emptyState: PageState = {
      loggedIn: true,
      ap: 80,
      maxAp: 90,
      coins: 1500,
      position: { x: 100, y: 100 },
      zToken: '1',
      bankForm: null,
      grid: new Map([['100,100', { ...cell(100, 100, ['Human'], []), isCurrent: true }]]),
    };

    const rob = vi.fn().mockResolvedValue({ state: emptyState, coins: 1500 });
    const drink = vi.fn();
    const deposit = vi.fn().mockResolvedValue(emptyState);
    const h = new ThiefHunter({ rob, drink, deposit } as unknown as Bot);

    await h.tick({
      ...emptyState,
      coins: 0,
      grid,
    });

    expect(drink).not.toHaveBeenCalled();
    expect(rob).toHaveBeenCalledTimes(1);
    expect(rob.mock.calls[0][0].name).toBe('RichVamp');

    // Above 5000 coins at a bank cell -> deposits
    const bankForm = { action: 'deposit', amountField: 'amount', params: { action: 'deposit' } };
    await h.tick({ ...emptyState, coins: 5200, bankForm });
    expect(deposit).toHaveBeenCalledWith(bankForm, 5200, '1');

    vi.unstubAllEnvs();
    vi.resetModules();
  });
});

describe('banking safety & safe sleep relocation', () => {
  it('flags banks, transit stations, and pubs as unsafe sleep coordinates', () => {
    const bank = BANKS[0];
    const transit = TRANSIT_STATIONS[0];
    const pub = BUILDINGS.find(b => b.type === 'pub')!;
    expect(isUnsafeSleepCoord(bank.coordinate.x, bank.coordinate.y)).toBe(true);
    expect(isUnsafeSleepCoord(transit.coordinate.x, transit.coordinate.y)).toBe(true);
    expect(isUnsafeSleepCoord(pub.coordinate.x, pub.coordinate.y)).toBe(true);
  });

  it('relocates off a bank cell when AP=1 instead of banking or sleeping there', async () => {
    const bank = BANKS[0];
    const bx = bank.coordinate.x;
    const by = bank.coordinate.y;
    const safeX = bx + 1;
    const safeY = by;
    const grid = new Map<string, CellInfo>([
      [`${bx},${by}`, { ...cell(bx, by, ['Human'], []), isCurrent: true }],
      [`${safeX},${safeY}`, cell(safeX, safeY, [], [])],
    ]);
    const afterMove: PageState = {
      loggedIn: true,
      ap: 0,
      maxAp: 90,
      coins: 5000,
      position: { x: safeX, y: safeY },
      zToken: '1',
      bankForm: null,
      grid: new Map([[`${safeX},${safeY}`, { ...cell(safeX, safeY, [], []), isCurrent: true }]]),
    };
    const move = vi.fn().mockResolvedValue(afterMove);
    const deposit = vi.fn();
    const h = new Hunter({ move, deposit } as unknown as Bot);

    await h.tick({
      loggedIn: true,
      ap: 1,
      maxAp: 90,
      coins: 5000,
      position: { x: bx, y: by },
      zToken: '1',
      bankForm: { action: 'bank', amountField: 'amount', params: { action: 'bank', t: 'deposit' } },
      grid,
    });

    expect(deposit).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledTimes(1);
    const [mx, my] = move.mock.calls[0] as [number, number];
    expect(mx !== bx || my !== by).toBe(true);
    expect(isUnsafeSleepCoord(mx, my)).toBe(false);
  });

  it('trips banking circuit breaker if deposit fails to reduce coins, and leaves the bank', async () => {
    const bank = BANKS[0];
    const bx = bank.coordinate.x;
    const by = bank.coordinate.y;
    const safeX = bx + 1;
    const safeY = by;
    const grid = new Map<string, CellInfo>([
      [`${bx},${by}`, { ...cell(bx, by, [], []), isCurrent: true }],
      [`${safeX},${safeY}`, cell(safeX, safeY, [], [])],
    ]);
    const bankForm = {
      action: 'bank',
      amountField: 'amount',
      params: { action: 'bank', transtype: 'deposit' },
    };
    const badDepositResp: PageState = {
      loggedIn: true,
      ap: 40,
      maxAp: 90,
      coins: 5832, // increased instead of decreasing!
      position: { x: bx, y: by },
      zToken: '2',
      bankForm,
      grid,
    };
    const afterMove: PageState = {
      ...badDepositResp,
      ap: 39,
      position: { x: safeX, y: safeY },
      bankForm: null,
    };
    const deposit = vi.fn().mockResolvedValue(badDepositResp);
    const move = vi.fn().mockResolvedValue(afterMove);
    const h = new Hunter({ deposit, move } as unknown as Bot);

    await h.tick({
      loggedIn: true,
      ap: 41,
      maxAp: 90,
      coins: 2916,
      position: { x: bx, y: by },
      zToken: '1',
      bankForm,
      grid,
    });

    expect(deposit).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenCalledTimes(1);
    const [mx, my] = move.mock.calls[0] as [number, number];
    expect(mx !== bx || my !== by).toBe(true);
    expect(isUnsafeSleepCoord(mx, my)).toBe(false);

    // Second tick on bank with high coins must NOT call deposit again (circuit breaker tripped)
    deposit.mockClear();
    move.mockClear();
    await h.tick(badDepositResp);
    expect(deposit).not.toHaveBeenCalled();
  });
});
