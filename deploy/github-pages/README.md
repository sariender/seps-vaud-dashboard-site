# GitHub Pages

- Public website: https://sariender.github.io/seps-vaud-dashboard-site/. The original project repository stays private.
- The website is live. GitHub Actions fetches weather, model temperatures and water-point status at minutes 23 and 53 of each hour (UTC), on pushes to `main`, or through **Actions → Dashboard → Run workflow**.
- Two attempts per hour reduce gaps when GitHub delays or misses one run. Scheduling remains best-effort; source timestamps and the 61-minute-20-second expiry remain unchanged.
- Build current data with `python scripts/build_pages.py --output _site`. Only the reviewed website assets and API snapshots are published; data updates create no commits.
- The browser reads published data each minute. The clock updates every second; categories rotate every 15 seconds and support manual selection.
- Model requests retry transient errors up to three times in the build. If published model data is missing or expired, the browser can fetch the identical ICON CH1 request directly, caching it for an hour. This backup does not change the weather/WBGT or water sources.
- The previous frozen capture remains in `data/dashboard-frozen.json`. To preview it deliberately: `python scripts/build_pages.py --frozen data/dashboard-frozen.json --output _site`.
- `python scripts/prepare_pages_repository.py --output <empty-directory>` prepares the public source without private Git history, archive, research files or local caches.
- Work in the original project, prepare the public copy, review its changes and push as `sariender`.
- GitHub can delay/drop scheduled jobs or disable public-repository schedules after 60 days without repository activity. Check **Actions → Dashboard** when data expires. [Schedule rules](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).
