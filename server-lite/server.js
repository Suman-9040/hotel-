/**
 * server.js - local runner for the lightweight Hotel Management System.
 * Usage: node server.js  (or double-click start.cmd)
 */
const store = require('./store');
const { app, PORT } = require('./app');

(async () => {
  await store.load();
  app.listen(PORT, () => {
    console.log(`Hotel Management (lite) listening on http://localhost:${PORT}`);
    console.log(store.kvEnabled()
      ? 'Data store: Vercel KV (persistent)'
      : 'Data store: data.json (local file)');
  });
})();