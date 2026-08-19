# Deploy to Vercel

This project uses Vercel's **zero-config Express** deployment:

- `server.js` (root) — the Express app entrypoint, detected automatically by Vercel.
- `public/` — static frontend, served on the Vercel CDN.
- Data is stored in **Vercel KV** (Redis) so bookings/reviews persist.

> Important: Vercel serverless filesystems are read-only. Without KV, the app still
> runs (seeded data) but new writes are lost on every redeploy. Set up KV below to
> make data durable.

## Prerequisites

- A [Vercel](https://vercel.com) account
- Node.js 18+ and npm

## One-time setup

### 1. Install the Vercel CLI and log in

```bash
npm i -g vercel
vercel login
```

### 2. Link the project

```bash
cd <project root>
vercel link
```

### 3. Create a Vercel KV store

Easiest via the dashboard:

1. Open your project on https://vercel.com → **Storage** tab → **Create Database** → **Vercel KV (Redis)**.
2. Copy the two connection values it shows:
   - `KV_REST_API_URL`
   - `KV_REST_API_TOKEN`

Or from the CLI (also creates the env vars automatically):

```bash
vercel kv create
```

### 4. Add environment variables

```bash
vercel env add KV_REST_API_URL
vercel env add KV_REST_API_TOKEN
vercel env add JWT_SECRET      # any long random string, e.g. openssl rand -hex 32
```

Select **Production** (and Development/Preview if you want them).

### 5. Deploy

```bash
vercel --prod
```

Vercel outputs a public URL, e.g. `https://your-app.vercel.app`. The static site
and the `/api` endpoints share that origin, so everything works out of the box.

> Requires Vercel CLI >= 47.0.5. The Express app is deployed as a single Vercel
> Function with Fluid compute; `public/**` is served from the CDN.

## Login credentials after deploy

| Role     | Email             | Password      |
|----------|-------------------|---------------|
| Admin    | admin@hotel.com   | Admin@123     |
| Customer | john@example.com  | Customer@123  |

## Local development

```bash
npm install            # root package.json (@vercel/kv, express, ...)
npm run dev            # node server.js on http://localhost:5000
```

Locally, data is stored in `server-lite/data.json`; on Vercel it uses KV. Both
share the exact same code paths.

## Troubleshooting

- **Data resets after redeploy** — KV env vars are missing. Add `KV_REST_API_URL`
  and `KV_REST_API_TOKEN` (step 4) and redeploy.
- **404 on /api/...** — the Express app must be detected. Confirm the entrypoint is
  `server.js` (or `app.js`/`index.js`) at the project root and that it imports
  `express` and calls `app.listen`.
- **First deploy has no data** — the seed in `server-lite/data.json` is loaded
  automatically the first time the KV store is empty.