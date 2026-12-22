---
name: slice-ship
description: Implement, verify, and commit a scoped change in outreach-assistant.
---

# Ship a slice

1. Restate the plan in 3–5 bullets.
2. Implement the smallest diff that satisfies the slice.
3. Run `pnpm typecheck && pnpm test && pnpm build`. Resolve failures before marking the slice complete.
4. Update `docs/EDGE_CASES.md` when edge-case coverage changes and `docs/DECISIONS.md` when the slice changes an architectural decision.
5. Stage only the slice files, inspect the staged diff, and make one atomic Conventional Commit. Ask before pushing.
