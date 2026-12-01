import { copyFile, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
// Vite builds the independent web entry without changing desktop index.html.
const index = new URL("../dist-web/index.html", import.meta.url);
await rename(new URL("../dist-web/web.html", import.meta.url), index);
await copyFile(
  new URL("../web/_headers", import.meta.url),
  new URL("../dist-web/_headers", import.meta.url),
);
// The service worker's cache is named after this build, so a deploy replaces it.
const build = createHash("sha256")
  .update(await readFile(index))
  .digest("hex")
  .slice(0, 16);
const worker = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");
await writeFile(
  new URL("../dist-web/sw.js", import.meta.url),
  worker.replaceAll("__BUILD__", build),
);
