# GitHub Pages

- Public website: https://sariender.github.io/seps-vaud-dashboard-site/. The original project repository stays private.
- The website is live. GitHub Actions fetches weather, model temperatures and water-point status at minutes 7 and 37 of each hour (UTC), on pushes to `main`, or through **Actions → Dashboard → Run workflow**.
- Two attempts per hour reduce gaps when GitHub delays or misses one run. Scheduling remains best-effort; source timestamps and the 61-minute-20-second expiry remain unchanged.
- Build current data with `python scripts/build_pages.py --output _site`. Only the reviewed website assets and API snapshots are published; data updates create no commits.
- The browser reads published data each minute. The clock updates every second; categories rotate every 15 seconds and support manual selection.
- Model requests retry transient errors up to three times in the build. If published data is missing or expired, the open browser can fetch the original MeteoSwiss, Open-Meteo and Lausanne sources directly, caching each successful result for an hour. Weather uses the [bundled WBGT model](#browser-wbgt-bundle). Water retains the same potable/open filters and illustrated-map calibration. Failed backups retain original timestamps and expiry rules.
- The previous frozen capture remains in `data/dashboard-frozen.json`. To preview it deliberately: `python scripts/build_pages.py --frozen data/dashboard-frozen.json --output _site`.
- `python scripts/prepare_pages_repository.py --output <empty-directory>` prepares the public source without private Git history, archive, research files or local caches.
- Work in the original project, prepare the public copy, review its changes and push as `sariender`.
- GitHub can delay/drop scheduled jobs or disable public-repository schedules after 60 days without repository activity. Check **Actions → Dashboard** when data expires. [Schedule rules](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).

## Browser WBGT bundle

The [dashboard adapter](../../scripts/wbgt-browser.js) uses the v1 kernel from [`lwbgt` on npm](https://www.npmjs.com/package/lwbgt). The browser initializes WebAssembly on the first calculation without fetching additional files. Pages serves the checked-in bundle directly.

After changing the adapter or package, run these commands from the repository root with Node.js 22 or newer and the Python requirements installed:

```sh
npm ci
npm run build:wbgt
node --test tests/test_wbgt_kernel.cjs
```

Commit both generated files, [`web/wbgt-kernel.js`](../../web/wbgt-kernel.js) and [`web/assets/lwbgt-license.txt`](../../web/assets/lwbgt-license.txt). The test compares the bundle with the pinned Python model.

This product includes software produced by UChicago Argonne, LLC under Contract No. DE-AC02-06CH11357 with the Department of Energy.
