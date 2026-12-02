# A0.1-R1 visual baseline provenance

## Conditional approval

The ten replacement PNGs in this directory are byte-for-byte copies of the reviewed PR captures from [approved evidence artifact 15467175629, CI run 46606823272](https://github.com/AliMoharramy/ascent-study/actions/runs/46606823272/artifacts/15467175629). The reviewer decision was VISUAL_BASELINES_APPROVED — CONDITIONAL. Approval covers these images and their reviewed capture configuration; it is not merge approval.

The reviewed capture compared PR HEAD 834b89498040c90fa202515c6c2e4db535922b2d with approved BASE 99ad72ed147d59cf1264988cdb47bec81b6a7cff. The approved canonical synthetic fixture is demo-seed-mulberry32-1405.

## Capture configuration

- Runner OS: Ubuntu 24.04.5 LTS.
- Browser: Chrome 131.0.6778.204.
- Node.js: 22.23.5.
- Database image: postgres:17-alpine.
- Fonts: Bebas Neue, Nunito, and Vazirmatn.
- Locale: en-US; timezone: Asia/Tehran.
- Viewport: 1280 × 900 at device scale factor 1.
- Fixed time: 2026-12-01T06:00:00.000Z.
- Routes: Today, Map, Arena, Review, and Settings.
- Themes: night and cream.
- Readiness: completed document, loaded fonts and visible images, and two stable screenshot samples.
- Comparison contract: pixelmatch threshold 0.12 and maximum changed-pixel ratio 0.005.

For the required baseline gate, login, fixture preparation, theme changes, and cleanup use the attested QA development app. Screenshot requests use the production-mode PR app on the same cloned disposable PR database. The browser guard permits that single explicit loopback capture origin without QA proof headers, and continues to block unconfigured origins and redirects. This aligns the mandatory baseline comparison with the reviewed production-mode captures while keeping the QA setup and cleanup identity checks active.

## Current parity evidence before replacement

At CI run 46708050966, PR HEAD 6bc2cc021472aaacdcc0e179e9bb8bbf9734fe44 used the same fixture identifier and capture settings. The standard runner's ten screenshots matched the approved candidate pixels at 0.000% changed pixels under the existing pixelmatch threshold. The paired captures also had 0.000% repeat drift under that comparison. The standard gate in that run still failed against the obsolete committed baselines; that failure occurred before this approved refresh.

The approved artifact records fixture dump SHA-256 31357c730bb89a5f1094c6223fb793a10cc3b02192321ce24078d62752895a06. The parity run records 92ddcfd4e0d9cd678f3585938a742f128bf6a5d6dcd617b41f6c08cce223b500 for its fixture dump. Both runs identify the approved canonical fixture as demo-seed-mulberry32-1405; the rendered screenshots match the approved candidates under the unchanged comparison contract. The digest is retained as per-run fixture artifact metadata.

## Approved PNG SHA-256 values

| File | SHA-256 |
|---|---|
| night-today.png | c5dc41b74a26b85eaef79a1307a9d844d7a48e98e84099bcb3704c04a6011b42 |
| cream-today.png | 4480af3e42f35d6f97deec17e6375c90d5631bd418714f9b26f6c4e447685ada |
| night-map.png | b4e8c4fd9675b145628a0235e7e7cb2a5b0f0c54f78ce4155abf895d64c07c8e |
| cream-map.png | 18af9a3f7078b73702f1653da4d5afdcb12d24cd94b26818e5830e9f0ab06850 |
| night-arena.png | 017435e52d9584a025f54d53194e9f187b5e41e1bf9716ae9ba4ab4bec0e264f |
| cream-arena.png | d313c3273f0ad0146893f7e2d4c55fbf282bc812c247cffd14fa70c1683198a9 |
| night-review.png | e2ddc5713d8dc5f8544728dd11fecfdd6aa3c2f7225f9f404cd5e379bfa881ec |
| cream-review.png | 71bede3360df795f47527c663bc6db20b885a1a1adba025cfe89924367148702 |
| night-settings.png | fdec40fd45b47eef510b1713e7ac880f5c2765ec6989a9eba7e17057299e0aa7 |
| cream-settings.png | 3b0dc6f4e84f18daa093df0dd2c51e34c560e77b7a3f8ac3e12b190e6e44aa58 |

Each file was checked against the candidate entry's SHA-256 in the approved artifact manifest before copying. No screenshot was regenerated, and no unrelated baseline was changed.