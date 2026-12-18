# Repository instructions

- Always make changes on `offline-main-sync`, then run `npx tsc --noEmit` and `npm run build` using npm, never bun.
- Never commit or track `.vt-local-db.json` or local database/temp files.
- Commit and push changes to `origin/offline-main-sync`, then merge or fast-forward into `main` and push `origin/main` so both branches stay identical. Return to `offline-main-sync` and report both commit hashes.
- `.github/workflows/sync-branches.yml` synchronizes pushes in either direction. Resolve conflicts manually; never force-push.
