// The translations the server linked in the page's head (its `ELEMENT_MARKUP`,
// for a page rendered under a `$translate`), which the page's handlers
// translate with, as the server's render did.
import { isObject, type Translation } from "@jexs/core";

/** Where a page with a service worker keeps its translations, to open offline.
 *  Outside the worker's `jexs-` caches, which each new version of it clears. */
const CACHE = "jexs:translations";

/**
 * The translations linked in the page's head, or none when it links none. With
 * `offline` (the page has a service worker), they are kept in the browser's
 * cache: their URL names their contents, so a kept copy is always right and the
 * page translates offline.
 */
export function pageTranslation(offline: boolean): Promise<Translation> | undefined {
  const link = document.querySelector<HTMLLinkElement>("link[data-jexs-translate]");
  if (!link) return undefined;
  const language = link.dataset.jexsTranslate ?? "";
  return loadDictionary(link.href, offline).then(dictionary => {
    if (!isObject(dictionary)) throw new Error(`the page's translations (${link.href}) are not an object of texts`);
    return { language, dictionary };
  });
}

async function loadDictionary(url: string, offline: boolean): Promise<unknown> {
  const cache = offline && "caches" in window ? await caches.open(CACHE).catch(() => undefined) : undefined;
  const kept = await cache?.match(url);
  if (kept) return kept.json();
  const response = await fetch(url);
  if (!response.ok) throw new Error(`the page's translations (${url}) answered ${response.status}`);
  if (cache) {
    // The language's earlier versions go: only the one the page links is used.
    const language = languagePart(url);
    for (const old of await cache.keys()) if (languagePart(old.url) === language) await cache.delete(old);
    await cache.put(url, response.clone());
  }
  return response.json();
}

/** A translations URL without its contents' hash: `.../i18n/es-` for `.../i18n/es-<hash>.json`. */
function languagePart(url: string): string {
  return url.slice(0, url.lastIndexOf("-") + 1);
}
