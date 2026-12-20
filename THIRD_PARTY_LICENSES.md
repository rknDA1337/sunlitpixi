# Third-Party Licenses & Attributions

Sunlit Ink's original code and shaders use the MIT license in `LICENSE`.
See `LICENSE-ASSETS.md` for the CC BY 4.0 grant covering original creative work.
The following sources keep their own terms.

## PBR textures and HDR environments

The following CC0 sources were processed into texture pairs and environment maps
under `src/assets/pbr/` and `src/world/meadow/stream/assets/`. The project places
no additional conditions on these conversions.

### Poly Haven ([CC0 License](https://polyhaven.com/license))

- **HDRIs:**
  - [Belfast Sunset](https://polyhaven.com/a/belfast_sunset) (2K HDR, processed into `slice_env_{a,b,c}.hdr`) — photography by Dimitrios Savva, processing by Greg Zaal
  - `kloofendal_43d_clear_puresky` (2K HDR, processed into `slice_env_summer_{a,b,c}.hdr`) — Greg Zaal
- **Textures:**
  - `bark_willow_02` → `bark_a.webp`, `bark_b.webp`
  - `stony_dirt_path` → `dirt_a.webp`, `dirt_b.webp`
  - `forrest_ground_01` (Rob Tuytel) → `soil_a.webp`, `soil_b.webp`
  - `ganges_river_pebbles` → `riverbed_a.webp`, `riverbed_b.webp`
  - `mossy_rock` → `bank_a.webp`, `bank_b.webp`
  - `rough_wood` → `arch_wood_a.webp`, `arch_wood_b.webp`
  - `clay_floor_001` → `arch_clay_a.webp`, `arch_clay_b.webp`
  - `hessian_380` → `arch_cloth_a.webp`, `arch_cloth_b.webp`

### AmbientCG ([CC0 License](https://docs.ambientcg.com/license/))

- **Textures:**
  - `Rock001` → `flag_a.webp`, `flag_b.webp`
  - `Rock043L` → `stone_a.webp`, `stone_b.webp`
  - `Rock046L` → `granite_a.webp`, `granite_b.webp`

## Bundled Font (SIL Open Font License 1.1)

- **Shantell Sans** (`src/director/titleCard/fonts/ShantellSans-B-800.woff2`) — a static, subsetted WOFF2 version of the Shantell Sans Project Authors' font. Distributed under the SIL Open Font License 1.1. The full license is in `src/director/titleCard/fonts/OFL.txt`.

## Spatial audio and music

- avphillips released [Gull 1](https://commons.wikimedia.org/wiki/File:Gull_1.ogg)
  and [Gull 2](https://commons.wikimedia.org/wiki/File:Gull_2.ogg) into the public domain
  via PDSounds. The three meadow gull cues are filtered excerpts from Gull 1
  (6.50–7.35 and 7.92–9.05 seconds) and Gull 2 (4.70–5.45 seconds).
- The two CC0 stereo impulse responses in `public/audio/ir` were modelled for this
  project using image-source reflections, diffusion and frequency-dependent damping.
- The field recordings come from [Blanket](https://github.com/rafaelmardojai/blanket/blob/89a0c289efc2fb3a6c0f302166011fb90798211e/SOUNDS_LICENSING.md).
  [Birds](https://freesound.org/people/kvgarlic/sounds/156826/) by kvgarlic,
  [wind](https://freesound.org/people/felix.blume/sounds/217506/) by Félix Blume
  (both edited by Porrumentzio) and [stream](https://freesound.org/people/gluckose/sounds/333987/)
  by gluckose are CC0. [Fireplace](https://soundbible.com/1543-Fireplace.html)
  by ezwa is public domain. The demo uses edited, filtered layers and excerpts.
- Kenney Vleugels' [Impact Sounds](https://github.com/lavenderdotpet/CC0-Public-Domain-Sounds/blob/f2b6264f9ab89fabc266914c3654685d68c5a39b/kenney_impactsounds/License.txt)
  and [RPG Audio](https://github.com/lavenderdotpet/CC0-Public-Domain-Sounds/blob/f2b6264f9ab89fabc266914c3654685d68c5a39b/kenney_rpgaudio/License.txt)
  supply the CC0 footfalls, cloth, wood and metal sounds.
- The original scores and musical effects use [VS Chamber Orchestra Community Edition](https://github.com/sgossner/VSCO-2-CE/blob/440300901dfe9275fd84e0b7763af1f8443ae62e/LICENSE)
  (CC0), recorded by Sam Gossner and Simon Dalzell, edited by Elan Hickler.
- [Source audio and hashes](sound/sources.json) · [Arrangement and sound design](sound/render.py)

## Runtime dependencies

PixiJS, @pixi/3d and meshoptimizer use MIT. Other packages include earcut (ISC)
and tiny-lru (BSD-3-Clause). See `public/NOTICES.txt` for all production
dependency notices and the complete font license. The build includes that file
as `NOTICES.txt` alongside the demo.
