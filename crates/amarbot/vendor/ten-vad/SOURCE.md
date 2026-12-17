# TEN VAD web build

Prebuilt WebAssembly voice activity detector from
[TEN-framework/ten-vad](https://github.com/TEN-framework/ten-vad), `lib/Web`,
pinned to commit `877d9cfaf6ce8b98dd0ec21f43a67d9b88d1f558` (2025-12-02).
The files are unmodified.

| File | SHA-256 |
| --- | --- |
| `ten_vad.wasm` | `1ec0b9640683987e15a4e54e4ce5642b2447c6e5d82b1be889b5099c75434fc3` |
| `ten_vad.js` | `6ad8404430c1fb33b5910032b971e1a4f1d4ca3c9bf76fe456f0b5dcd9e97c7e` |

`LICENSE` is Apache 2.0 with additional conditions from Agora that restrict
deployments competing with Agora's offerings or enabling third parties to
build applications. Amarbot uses it for personal development; review the
license before distributing Amarbot more widely. `NOTICES` lists the
BSD-licensed code it includes.

The `ten_vad.d.ts` shipped upstream declares a `TenVAD` class and helpers the
JavaScript does not export; Amarbot only uses the default `createVADModule`
export and the `_ten_vad_*`, `_malloc`, `_free`, and `HEAP*` members.
