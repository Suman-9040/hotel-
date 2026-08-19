/**
 * server.js - entrypoint for local development AND Vercel (zero-config Express).
 *
 * Locally:    node server.js   ->  http://localhost:5000  (static from public/)
 * On Vercel:  Vercel detects this Express app, runs it as a single function and
 *             serves public/** on the CDN. `app.listen` is the documented pattern.
 */
require('express'); // ensures Vercel's Express framework detection

const store = require('./server-lite/store');
const { app, PORT } = require('./server-lite/app');

(async () => {
  await store.load();
  const port = Number(process.env.PORT) || PORT;
  app.listen(port, () => {
    console.log(`Hotel Management listening on http://localhost:${port}`);
    console.log(store.kvEnabled()
      ? 'Data store: Vercel KV (persistent)'
      : 'Data store: data.json (local file)');
  });
})();