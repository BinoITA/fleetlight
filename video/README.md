# The Fleetlight video

The one-minute presentation video in the main README is made from the code in this folder. It's a set of React components rendered to MP4 with [Remotion](https://www.remotion.dev). It was written with Claude Code.

The last scene shows the source of the second scene, `src/scenes/Overview.tsx`, next to that scene replaying. The highlighted line is the `TIMELINE` entry that is driving the camera and the caption at that moment.

## Render it

You need Node 22 or later. This is a standalone npm project, outside the pnpm workspace.

```bash
cd video
npm install
npm run render          # writes out/fleetlight.mp4 (1920x1080, 30 fps, 60 s, silent)
```

Other commands:

```bash
npm start               # Remotion Studio: preview and scrub the video in a browser
npm run still -- out/frame.png --frame=160   # one frame as a PNG
npm test                # the camera and code-scene helpers
npm run typecheck
```

The first render downloads a headless Chrome into `node_modules`. Fonts (Inter and JetBrains Mono) come from Google Fonts at render time.

## How it's organised

- `src/Fleetlight.tsx`: the nine scenes in order, with their lengths in frames.
- `src/scenes/`: one component per scene.
- `src/components/`:
  - `Screen` (a screenshot in a browser window with a moving camera);
  - `Caption` and `Callout`;
  - `CodeCard` and `Terminal`.
- `src/lib/camera.ts`: keyframes to camera position, eased, with tests.
- `src/lib/code.ts`: finds the `TIMELINE` entries in the source and colours code, with tests.
- `scripts/sync-assets.mjs`: copies `../docs/screenshots/*.png` into `public/screens/`, so the video always uses the README's screenshots.
- `scripts/snapshot-source.mjs`: writes the text of `Overview.tsx` into `src/generated/`, so the code on screen is the code that ran.

Both scripts run automatically before `start`, `still` and `render`. Their output, `out/` and `node_modules/` are not committed.

## Licence

The video's code is MIT, like the rest of the repository. Remotion has its own licence: free for individuals and small companies, with a company licence for larger ones. See [remotion.dev/license](https://www.remotion.dev/license).
