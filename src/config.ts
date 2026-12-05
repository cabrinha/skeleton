import 'dotenv/config';

export const BASE_URL = 'https://quiz.ravenblack.net/blood.pl';
export const COOKIE_FILE = process.env.COOKIE_FILE ?? '.cookies.json';
export const METRICS_PORT = parseInt(process.env.METRICS_PORT ?? '8080', 10);
export const AP_SECS_PER_TICK = 900; // 1 AP per 15 minutes
export const MAP_SIZE = 200;

if (!process.env.VAMPIRE_NAME || !process.env.VAMPIRE_PASS) {
  throw new Error('VAMPIRE_NAME and VAMPIRE_PASS must be set in .env');
}

export const VAMPIRE_NAME = process.env.VAMPIRE_NAME;
export const VAMPIRE_PASS = process.env.VAMPIRE_PASS;
export const VAMPIRE_COOKIE_PQ = process.env.VAMPIRE_COOKIE_PQ;
export const VAMPIRE_COOKIE_IP = process.env.VAMPIRE_COOKIE_IP;
export const WAIT_FOR_FULL_AP = (process.env.WAIT_FOR_FULL_AP ?? 'true') === 'true';
export const SINGLE_RUN = (process.env.SINGLE_RUN ?? 'false') === 'true';
export const SWEEP_DELAY_MS = Math.max(3000, parseFloat(process.env.SWEEP_DELAY ?? '3') * 1000);
export const BOT_MODE = (process.env.BOT_MODE ?? 'hunt') as 'hunt' | 'thief';
export const BANK_THRESHOLD = parseInt(
  process.env.BANK_THRESHOLD ?? (BOT_MODE === 'thief' ? '5000' : '2000'),
  10,
);
export const THIEF_MIN_BANK_SCORE = parseFloat(process.env.THIEF_MIN_BANK_SCORE ?? '0.035');
export const FIGHT_HUNTERS = (process.env.FIGHT_HUNTERS ?? 'false') === 'true';
export const SWEEP_MODE = (process.env.SWEEP_MODE ?? 'spiral') as 'spiral' | 'diagonal';
export const MIN_AP_TO_HUNT = parseInt(process.env.MIN_AP_TO_HUNT ?? '85', 10);
export const AP_CHECK_INTERVAL_SECS = parseInt(process.env.AP_CHECK_INTERVAL_SECS ?? '14400', 10);
