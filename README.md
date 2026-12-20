# PixiJS 3D WebGPU Showcase

A stylized 3D interactive tech demo built with **PixiJS v8** and **`@pixi/3d`** targeting **WebGPU**, featuring painterly cel-shading, Ligne Claire contour post-processing, real-time global illumination probes, planar portal rendering, GPU-simulated particle fields, PBR rock/water shaders, and interactive HRTF spatial Web Audio with convolution stone reverb.

## Requirements

- **Node.js** `>= 22.12.0`
- A **WebGPU-enabled browser** (Chrome / Edge 113+ or equivalent with WebGPU enabled)

## Local Development & Build

```bash
npm install
npm run dev
```

Production build:

```bash
npm run typecheck
npm run build
npm run preview
```

## Controls

| Input | Action |
|---|---|
| `Click` + Mouse | Pointer-lock look (raw movement when supported; Sensitivity slider in top-right HUD) |
| `WASD` / Arrow keys | Move (`Shift` to sprint) |
| `Space` | Jump (or ascend in Fly mode) |
| `C` / `Ctrl` | Crouch in FPS mode (or descend in Fly mode alongside `Q`) |
| `Right-Click` / `Z` | Inspect zoom (with proportional mouse sensitivity scaling) |
| `Mouse Wheel` | Adjust Free-Fly speed (in Fly mode) |
| `Click` / `F` | Magic swipe |
| `E` | Interact (open chest / activate vault) |
| `V` | Toggle FPS / Free-Fly camera |
| `Alt+Enter` / `Fullscreen` | Enter Fullscreen + Chrome Keyboard Lock (captures `Ctrl+W` / `Ctrl+Shift+W`) |
| `P` | Play / Stop Firefly Trailer tour |
| `1` – `4` | Switch filter presets (Painted Sunlit, Ligne Claire, Ink Sketchbook, Anime Cinema) |
| `T` | Trigger ink/color wipe |
| `B` | Trigger ink burst (in free play) |
| `R` | Reset chest & vault state (in dungeon) |
| `M` | Toggle optional background music (Off by default) |
| `N` | Mute / unmute sound effects |
| `H` | Toggle HUD |
| `F9` | Toggle performance telemetry |

## Cloudflare Pages Deployment

- **Framework preset:** Vite (or None)
- **Build command:** `npm run build`
- **Build output directory:** `dist`
- **Environment variable:** `NODE_VERSION=22` (or newer)

## Third-Party Attributions

See [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for PBR texture, HDRI, audio, font, and library licenses.

## Sound edition

This edition combines recorded birds, moving water, wind and fire with layered
foley, acoustic instruments and two original stone reverb responses.
The meadow and dungeon scores share a 48-second
cycle in 12/8. Press M to hear the music, then cross the portal to hear the arrangement change.
All audio ships pre-rendered. Running or building the demo requires only Node and npm.

- Run `npm run check:audio` to verify every catalog path and audio checksum.
- Run `npm run build` to check the sources and the finished distribution.
- To render the audio again, install uv and FFmpeg with libvorbis, then run
  `uv run sound/render.py`. The first run downloads the source recordings listed in
  `sound/sources.json` and verifies their SHA-256 checksums. The cache stays outside
  the build. Review the OGGs and `sound/generated.json` together. Different encoders
  may produce different bytes. The three gull clips and two impulse responses are
  pinned separately in `sound/check.mjs`.

## License

- **Code** — [MIT](LICENSE) covers the original TypeScript, shaders, HTML, CSS,
  scripts (including the audio renderer) and documentation. Keep the copyright
  and permission notices when distributing copies or substantial portions.
- **Creative assets** — [CC BY 4.0](LICENSE-ASSETS.md) covers the original models,
  artwork, music and sound design. You can reuse them commercially with credit.
- **Other material** — [Third-party credits](THIRD_PARTY_LICENSES.md) identify
  CC0 and public-domain sources, the OFL font and separately licensed packages.

Example credit for unchanged assets

> Sunlit Ink assets © 2026 rkn. Licensed under CC BY 4.0.
> https://creativecommons.org/licenses/by/4.0/

Include a source link when available and indicate any changes you make.
Keep [NOTICES.txt](public/NOTICES.txt) with the hosted build. Run `npm run notices`
after updating dependencies or license files. The build verifies both copies.
