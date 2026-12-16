/**
 * Runs before `next dev`. A production build opened on this port earlier leaves
 * its service worker in the browser, and that worker keeps answering with the
 * old build's JS (new texts show as raw keys, e.g. "woCustomerChose"). The PWA
 * is off in dev, so nothing else removes it: public/sw.js (git-ignored, rebuilt
 * by every `next build`) becomes a worker that clears the caches and removes itself.
 */
import { writeFileSync } from "node:fs";

writeFileSync(
  new URL("../public/sw.js", import.meta.url),
  `// Dev only — written by scripts/dev-drop-sw.mjs; \`next build\` replaces it.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) await caches.delete(key);
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    await self.registration.unregister();
    for (const page of pages) page.navigate(page.url).catch(() => {});
  })());
});
`,
);
