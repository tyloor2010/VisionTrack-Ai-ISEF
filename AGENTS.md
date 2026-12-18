## Architecture rules
- Maps use Leaflet with Esri World Imagery satellite tiles (+ World_Transportation overlay), loaded via dynamic import inside useEffect in `src/components/vt/SearchMap.tsx`. Why: the map uses real Cairo imagery and avoids loading Leaflet until the browser needs it.
- Camera locations and last-seen points are real Cairo coordinates in `src/data/mock.ts` (`pos` / `lastSeenPos`); map radii are in km.
- The server is one Express process in `server/index.ts`; it serves JSON APIs and the Vite React app from the same port. The frontend is a client-rendered TanStack Router application.
- Live accounts, cases, hardware nodes, and detections are stored in Replit PostgreSQL. The local Zustand store continues to power clearly marked simulations and dashboard exploration, not authentication or database permissions.
- Authenticated API routes enforce `admin`, `operator`, and `guardian` roles on the server. Never rely on client-side role checks for data access.

- Analytics evaluation uses seeded Alert.truth only in clearly labeled demo quality reports; human-review feedback, evaluation settings and mock schedules live in the shared store. Why: evaluation must not be presented as validated identity accuracy or silently alter operational rules.
- The public drone showcase preserves the uploaded prototype photo and separates it from explicitly labeled aerial footage and patrol simulations. Why: presentation must not imply verified live hardware telemetry.
- Administration screens still contain demo-only sandbox controls. They do not grant or change the server's authenticated account roles.
- Every shared event also appends to the unbounded administration checksum journal; its checksum is explicitly non-cryptographic, and administration reset preserves the journal. Why: demo audit exploration needs continuity without claiming tamper-proof legal evidence.
- Retention is preview-only and consent withdrawal clears only linked sandbox records, never unrelated operational cases. Why: demonstration privacy tools must not silently delete other pages' data.

## Branch synchronization
- Always make changes on `offline-main-sync`, then run `npx tsc --noEmit` and `npm run build` using npm, never bun.
- Never commit or track `.vt-local-db.json` or local database/temp files.
- Commit and push changes to `origin/offline-main-sync`, then merge or fast-forward into `main` and push `origin/main` so both branches stay identical. Return to `offline-main-sync` and report both commit hashes.
- `.github/workflows/sync-branches.yml` synchronizes pushes in either direction. Resolve conflicts manually; never force-push.
