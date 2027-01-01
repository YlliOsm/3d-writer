# plot3dwriter subpackage integration (lane F3 handoff)

The carried-over 3d-writer app lives in `web/src/plot3dwriter/` and is fully
self-contained (own components/core/lib/pages/workers, own styles, own store,
own standalone entry). Lane F3 did NOT touch any F1-owned shared file.

## Required shared-file diffs (for the orchestrator)

To mount the subpackage inside the TraceForge app shell, lane F1 can add the
following single-point wiring. Nothing else is required from shared files.

### `web/src/App.tsx` (or the F1 route table)

```tsx
// 1. import (shared route for the carried-over studio):
import Plot3DWriterApp from './plot3dwriter/App'

// 2. render it on its own route (e.g. path '/plotter-studio' or via the
//    ancestor's internal history routing — resolveRoute() treats any
//    non-'/font-lab' path as the workspace):
{plotStudioRouteActive ? <Plot3DWriterApp /> : <TraceForgePage />}
```

The subpackage App keeps the ancestor's `history.pushState` routing internally
(`workspace` / `font-lab`), so no extra shared router code is needed.

### `web/src/main.tsx`

No change required. For standalone serving (parallel CSS-free mount), rename or
re-export the entry:

```tsx
import './plot3dwriter/main'
```

## Subpackage contract

- `Plot3DWriterApp` (default export of `./App.tsx`) — full ancestor feature set.
- `lib/profileSync.ts` — machine-profile sync shim: POST/GET `api/v1/profiles`.
- No new npm dependencies; ancestor deps (`opentype.js`, `@fontsource/*`) only.
