# Today V2 R2 screenshots

`after/` contains full-page captures from the contextual-intelligence build on the disposable local demo account. It covers Cream and Night themes at 390×780, 390×844, 390×900, 768×900, and 1280×900. The runner checks horizontal overflow at every viewport and verifies that the Start action remains within the initial mobile viewport.

`contextual/` captures the persisted completion receipt for a video session, including its recorded kind and duration, at 1280×900 and 390×844. The browser regression also exercises all six focus kinds, ordinary discard, 25-minute auto-completion, discard at the completed-block boundary, stale completion suppression, and fullscreen transfer to Today.

Run from the repository root with the local demo app and `DATABASE_URL` set:

```sh
node scripts/today-v2-screenshots.mjs --base http://127.0.0.1:3000 --out docs/screenshots/today-v2/r2 --tag after
node scripts/today-v2-regression.mjs --base http://127.0.0.1:3000 --case all
node scripts/today-v2-regression.mjs --base http://127.0.0.1:3000 --case contextual --capture-contextual
```
