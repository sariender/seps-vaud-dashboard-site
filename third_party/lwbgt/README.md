This directory vendors the unchanged C kernel and ABI wrapper from `lwbgt` 1.2.1,
the same package version used by the Python dashboard.

- Source: https://pypi.org/project/lwbgt/1.2.1/
- Archive: https://files.pythonhosted.org/packages/4b/73/47612cf38132e553acfe55dc19a9654d63f8dab30743b44abad843e8a7e2/lwbgt-1.2.1.tar.gz
- Archive SHA-256: `56993b1216eed96465bad2515120ca7ef9f098dffb1e7ff0a7301765d0fe74a4`
- `src/wbgt.c`: `ac47851e935c0ff1c241368c694400e561f54ecc12ee9140731163a45b806aec`
- `src/lwbgt_ffi.c`: `d6b97aea84c206c37ddfe609d49eda10af6d0352e9dd8cedd74d6c22f0ae3139`
- `include/lwbgt.h`: `0f79e8f806d5ec0b27a8e6d51d9cafb8d50c34a38433432a5b1d7636a6a86c44`

`dashboard-wrapper.c` and `browser-adapter.js` are dashboard additions by
sariender. The C entry point accepts the public `lwbgt_input_v1` fields in their
declared order. It calls the same batch API as the Python package, including the
psychrometric calculation. Invalid/nonconvergent results return NaN.

The browser adapter applies the settings in `server.calculate_wbgt`: UTC end of
the observation interval, 10-minute averaging, Pully 46.512283°N 6.667517°E,
10 m wind, `urban=1`, and `vertical_temperature_difference_c=1`. It returns the
unrounded WBGT in °C and never substitutes an approximate calculation.

Rebuild with official Emscripten **4.0.20**, SDK revision
`c387d7a7e9537d0041d2c3ae71b7538cc978104e`. The SDK archive is
https://github.com/emscripten-core/emsdk/archive/refs/tags/4.0.20.tar.gz
(SHA-256 `2a8a70eb1c0a47883272a001feb4c7209db6e9bcc36774dd9770050e7ac64fa0`).
Install and activate it in `.cache` or another local build directory; then run:

```sh
python scripts/build_wbgt_browser.py --emcc /path/to/emsdk/upstream/emscripten/emcc
node --test tests/test_wbgt_kernel.cjs
```

The build verifies the upstream C hashes and compiler version, disables fast
math, floating-point contraction and strict aliasing, and embeds WebAssembly
inside `web/wbgt-kernel.js`. Runtime initialization uses no external network
requests. `WBGTKernel()` is the low-level module factory;
`WBGTBrowser.calculate(observation)` is the dashboard's asynchronous API.

Redistribution includes `LICENSE` (Apache-2.0), `NOTICE`, the full Argonne WBGT
terms, Emscripten's runtime licence, and the bundled musl/compiler-rt terms.
`web/assets/lwbgt-license.txt` contains
these notices with the generated browser distribution. This product includes
software produced by UChicago Argonne, LLC under Contract No.
DE-AC02-06CH11357 with the Department of Energy.
