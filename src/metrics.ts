import { createServer } from 'http';
import { Registry, Counter, Gauge } from 'prom-client';
import { METRICS_PORT } from './config.js';

const registry = new Registry();

export const metrics = {
  pintsTotal: new Counter({
    name: 'skeleton_pints_total',
    help: 'Pints consumed',
    registers: [registry],
  }),
  humansBitten: new Counter({
    name: 'skeleton_humans_bitten_total',
    help: 'Humans bitten',
    registers: [registry],
  }),
  vampiresBitten: new Counter({
    name: 'skeleton_vampires_bitten_total',
    help: 'Vampires bitten',
    registers: [registry],
  }),
  humanSightings: new Counter({
    name: 'skeleton_human_sightings_total',
    help: 'Human sightings by map quadrant and distance ring from center',
    labelNames: ['quadrant', 'ring'] as const,
    registers: [registry],
  }),
  coins: new Gauge({
    name: 'skeleton_coins',
    help: 'Current coins on hand',
    registers: [registry],
  }),
  coinsBanked: new Counter({
    name: 'skeleton_coins_banked_total',
    help: 'Total coins deposited at banks',
    registers: [registry],
  }),
  robsTotal: new Counter({
    name: 'skeleton_robs_total',
    help: 'Vampires robbed',
    registers: [registry],
  }),
  richRobsTotal: new Counter({
    name: 'skeleton_rich_robs_total',
    help: 'Rich (yellow-highlighted) vampires robbed',
    registers: [registry],
  }),
  coinsStolenTotal: new Counter({
    name: 'skeleton_coins_stolen_total',
    help: 'Total coins stolen by robbing',
    registers: [registry],
  }),
  sessionCoinsStolen: new Gauge({
    name: 'skeleton_session_coins_stolen',
    help: 'Coins stolen this session',
    registers: [registry],
  }),
  huntersEncountered: new Counter({
    name: 'skeleton_hunters_encountered_total',
    help: 'Hunters encountered',
    registers: [registry],
  }),
  huntersKilled: new Counter({
    name: 'skeleton_hunters_killed_total',
    help: 'Hunters killed',
    registers: [registry],
  }),
  movesTotal: new Counter({
    name: 'skeleton_moves_total',
    help: 'Map moves made',
    registers: [registry],
  }),
  posX: new Gauge({
    name: 'skeleton_position_x',
    help: 'Current X coordinate',
    registers: [registry],
  }),
  posY: new Gauge({
    name: 'skeleton_position_y',
    help: 'Current Y coordinate',
    registers: [registry],
  }),
  ap: new Gauge({ name: 'skeleton_ap_current', help: 'Current AP', registers: [registry] }),
  apMax: new Gauge({ name: 'skeleton_ap_max', help: 'Max AP', registers: [registry] }),
  apEta: new Gauge({
    name: 'skeleton_ap_seconds_until_full',
    help: 'Seconds until AP full',
    registers: [registry],
  }),
  hunting: new Gauge({
    name: 'skeleton_hunt_active',
    help: '1 while hunting',
    registers: [registry],
  }),
  sessionPints: new Gauge({
    name: 'skeleton_session_pints',
    help: 'Pints this session',
    registers: [registry],
  }),
  sessionHumans: new Gauge({
    name: 'skeleton_session_humans_bitten',
    help: 'Humans bitten this session',
    registers: [registry],
  }),
};

let server: ReturnType<typeof createServer> | null = null;

export function startMetricsServer(): void {
  server = createServer(async (req, res) => {
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': registry.contentType });
      res.end(await registry.metrics());
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  server.listen(METRICS_PORT, () => console.log(`[metrics] Listening on :${METRICS_PORT}`));
}

// Close the metrics listener so Node's event loop can drain on shutdown.
export function stopMetricsServer(): Promise<void> {
  return new Promise(resolve => {
    if (!server) return resolve();
    server.close(() => resolve());
    server = null;
  });
}
