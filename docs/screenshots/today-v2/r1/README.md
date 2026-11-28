# Today V2 R1 screenshot comparison

`before/` captures the reviewed build at `4355a0bff6861d79a2f18ebc01367f52b456273e`. `after/` captures the R1 implementation on the same disposable local demo database and game day.

Both sets use the same seeded Core mission, 12 due Forge cards, one due fixed Study Log review, focus total, Quest Board claim, and Vault roll. The screenshot runner adds and removes only the missing fixed-review/reward display fixtures, then restores the account's original theme preference. Each theme and viewport uses the same state. Images are full-page captures; the browser suite separately asserts that Start focus is inside the initial viewport at all three mobile heights and checks horizontal overflow.

Matched 1280×900 Cream screenshots also cover `populated-fixed-review`, `open-loop`, `rest-day`, `no-core`, `empty-queues`, `focus-running`, and `focus-paused` under `before/scenarios/` and `after/scenarios/`. The scenario runner changes only disposable local fixtures and restores them after capture. `before/` uses `--capture-only` because it runs against reviewed code that predates the R1 assertions; `after/` runs with assertions enabled.

Themes are Cream and Night. Viewports are 390×780, 390×844, 390×900, 768×900, and 1280×900. At each mobile viewport, the reviewed build places Start below the fold; the R1 build places it in view.

Run the captures on the disposable local demo app with `DATABASE_URL` set:

```sh
node scripts/today-v2-screenshots.mjs --base http://127.0.0.1:3000 --out docs/screenshots/today-v2/r1 --tag before
node scripts/today-v2-screenshots.mjs --base http://127.0.0.1:3000 --out docs/screenshots/today-v2/r1 --tag after
node scripts/today-v2-regression.mjs --base http://127.0.0.1:3000 --case state-matrix --capture-states before --capture-only
node scripts/today-v2-regression.mjs --base http://127.0.0.1:3000 --case state-matrix --capture-states after
```
