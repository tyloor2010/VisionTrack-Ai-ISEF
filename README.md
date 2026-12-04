# VisionTrack AI

AI-assisted missing-person search and rescue coordination platform — second generation (v2), built for ISEF 2026.

**Live app**: https://visiontrackai.site

## What it does

VisionTrack AI helps coordinate the search for missing persons: a report comes in, AI-assisted camera search scans a live satellite map of Cairo, drones extend the search from above, and a command center keeps every lead, alert and unit in sync — with human review at every step and privacy controls built in.

## Hardware

- **Vision Box** — a wall-mounted smart vision unit (ESP32-CAM) that watches a street corner around the clock.
- **VTX-1** — a team-built micro drone prototype that carries a miniaturised Vision Box for aerial search.
- **Nano Tracker** — a coin-sized GPS + Bluetooth tag design concept that stays with the person.

## Development

The Replit app uses Bun, Express, Vite, and the built-in PostgreSQL database.

```sh
bun install
bun run db:setup
bun run dev
```

Open the Replit web preview on port `5000`. The same Express server serves the `/api/*` routes and the built React app.

### Demo access

- Admin: `admin@visiontrackai.site` / `Admin@123`
- Guardian: `guardian@visiontrackai.site` / `User@123`
- Operator: `operator@visiontrackai.site` / `Operator@123`

Demo accounts are for fictional records only. Admin and operator demo access is restricted to seeded/demo cases and detections.
To give a trusted person a private staff account, have them register normally and run `bun run user:promote -- <registered-email> <admin|operator>` from the Replit shell. Never promote a public demo account.

### Hardware

Set `HARDWARE_API_KEY` in Replit Secrets and use the same private value on authorized VisionBox devices. Both hardware endpoints require the `x-api-key` header:

- `POST /api/hardware/heartbeat`
- `POST /api/hardware/detections`

The dashboard polls for detections every four seconds. See `replit.md` for request examples and environment details.
