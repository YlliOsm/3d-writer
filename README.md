# 3DWriter Studio

A hardened offline-first alternative to `3dwriter.io` for turning a 3D printer into a pen plotter.

## Current offline product baseline

- Live plot preview with draggable text blocks
- Uploaded font support for `ttf`, `otf`, `woff`, and `woff2`
- Local system font import through the browser Local Font Access API when available
- Hatch fill, outline, and outline-plus-fill plotting modes
- Travel-order optimization handled in a Web Worker
- Versioned project document export/import with embedded custom fonts
- Autosave recovery with starter-project fallback instead of hard failure
- Validation and clamping for machine geometry, feed rates, and block geometry
- Strict macro safety mode with allowlisted pen macro commands on untrusted profiles
- Bundled machine profiles and material presets
- Calibration-sheet project generator
- Batch-fill generation using token replacement and vertical spacing controls
- Local diagnostics logging for runtime errors

## Prelaunch verification

```bash
npm run lint
npm run test
npm run build
npm run test:smoke
npm audit --omit=dev
```

This repository currently has a small production dependency surface:

- `react`
- `react-dom`
- `opentype.js`
- `@fontsource/*` packages for self-hosted fonts

Run the commands above in a Node 22 environment before you push to production.

## Run it

```bash
npm install
npm run dev
```

Build a production bundle with:

```bash
npm run build
```

Lint the project with:

```bash
npm run lint
```

Run the unit and integration suite with:

```bash
npm run test
```

Run the browser smoke flow with:

```bash
npm run test:smoke
```

## Deploy

### Recommended: Vercel

This repo now includes `vercel.json` with a SPA rewrite so `/font-lab` resolves correctly on refresh.

1. Import the repository into Vercel.
2. Keep the default Vite build settings.
3. Deploy.

### Optional: GitHub Pages

This repo now includes `public/404.html` as a redirect fallback and the app reads `import.meta.env.BASE_URL`, so project-site deploys are possible.

Build for a project page with:

```bash
VITE_BASE_PATH=/your-repo-name/ npm run build
```

Then publish the `dist/` directory with GitHub Pages. Vercel is still the simpler option because it handles SPA rewrites directly without a base-path build.

## Product direction

- Layout coordinates use a top-left visual workspace; G-code output can be converted to either a top-left or bottom-left machine origin.
- Imported regular fonts are plotted as outlines or hatch fills. Single-line fonts can still be uploaded if you want centerline-style lettering.
- The current repo is Product 1: the offline/local-first tool. The next commercial steps are a shared plotter core, a prosumer web app, and a separate OEM/B2B surface built on the same engine contracts.
