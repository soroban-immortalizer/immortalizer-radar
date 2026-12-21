import { createApp } from './app.js';
import { RadarEngine } from './radar.js';
import { loadState, saveState } from './store.js';

const PORT = Number(process.env.PORT || 4002);

const state = loadState();
const radar = new RadarEngine(state);
const app = createApp(state, radar);

const server = app.listen(PORT, () => {
  console.log(`[Soroban Immortalizer Radar] Listening on http://localhost:${PORT}`);
  radar.start();
});

function shutdown(signal: string): void {
  console.log(`[Soroban Immortalizer Radar] Received ${signal}, shutting down...`);
  radar.stop();
  radar.closeAllClients();
  saveState(state);
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
