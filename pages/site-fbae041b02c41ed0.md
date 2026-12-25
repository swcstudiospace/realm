<!-- openwiki:v1 {"module":"site","sourcesHash":"c65246e4ed4c2b6798700ae2c8feca450016d23031581715386a897d17c81226","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["site/content/.vitepress/config.mjs","site/content/.vitepress/theme/index.mjs","site/content/.vitepress/theme/motion.mjs"]} -->
# site

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module configures the VitePress site under `site/content/` and adds its browser-side scroll and reveal behaviour.

## Interface

- `site/content/.vitepress/config.mjs` default-exports the result of `defineConfig({...})` from `vitepress`. It has no named exports. Its internal helpers `listMarkdown`, `pageTitle`, `frontmatterTitle`, `pageLink`, `toItem`, and `buildSidebar` are evaluated while the config loads to compute `themeConfig.sidebar`.
- `site/content/.vitepress/theme/index.mjs` default-exports a theme object extending the imported default theme, with a `setup()` method. Inside `setup()`, when `inBrowser` is true, it registers an `onContentUpdated` callback that invokes `startMotion`.
- `site/content/.vitepress/theme/motion.mjs` exports `startMotion()`. The only caller in the provided files is the callback in `site/content/.vitepress/theme/index.mjs`.

## Contracts

- `listMarkdown` in `site/content/.vitepress/config.mjs` returns `[]` when the content directory does not exist. Otherwise it recursively lists entries, normalises separators to `/`, keeps only `.md` files outside `.vitepress/`, and sorts them.
- `pageTitle` resolves a label in order: a non-empty `title:` value in frontmatter, with matching surrounding quotes stripped; else the first `# ` heading outside frontmatter and fenced code blocks (toggling on ` ``` ` or `~~~` lines); else the filename stem. `frontmatterTitle` returns `null` for a missing or empty title.
- `pageLink` strips `.md`, maps `index` to `/`, maps `*/index` to the directory path with trailing slash, and prefixes other paths with `/`.
- `buildSidebar` emits a `Project` group at `/` from `OVERVIEW_PAGES` filtered to existing pages, in the listed order, and one group per `GROUPS` prefix (`docs/`, `planning/`, `agents/`, `github/`). Groups with no matching pages are omitted. `LABEL_OVERRIDES` applies only to the exact key `overview.md`. Pages outside these sets do not appear in the sidebar.
- The config sets `base` to `/realm/`, `cleanUrls: true`, `ignoreDeadLinks: false`, `appearance: false`, and `lastUpdated: false`. No `try`/`catch` surrounds the synchronous `readFileSync` calls in `pageTitle`, so an unreadable listed file terminates config evaluation.
- `startMotion` in `site/content/.vitepress/theme/motion.mjs` returns without effect when `window`, `document`, or `document.body` is absent, when `matchMedia` is not a function, or when `(prefers-reduced-motion: reduce)` matches.
- `markReveals` disconnects any existing `IntersectionObserver` before querying `.VPFeatures .item, .vp-doc h2, .vp-doc h3`, adds `reveal` to each, and observes only elements lacking `is-visible`. If `IntersectionObserver` is not a function, elements receive `is-visible` immediately. Observed entries receive `is-visible` and are unobserved when intersecting at threshold `0.15`.
- `ensureProgressBar` reuses `progressBar` while it `isConnected`; otherwise it creates a `div.scroll-progress` with `aria-hidden="true"` and appends it to `document.body`. `updateScroll` clamps the scroll ratio to `0`–`1`, uses `0` when there is no scrollable range, writes `--scroll-progress` on the document element, and toggles `is-scrolled` when `scrollY > 8`. Scroll and resize handling is registered once via the `scrollListening` flag and coalesced via `frameQueued`, falling back to a direct call when `requestAnimationFrame` is unavailable.

## Connections

- `site/content/.vitepress/config.mjs` depends on `node:fs`, `node:path`, `node:url`, and `defineConfig` from `vitepress`. It derives its content directory as the parent of `.vitepress/` and the repository root three levels above it, placing `outDir` at `dist/site` and `cacheDir` at `node_modules/.vite-site` under that root. It reads Markdown files from the content directory at load time.
- `site/content/.vitepress/theme/index.mjs` depends on `vitepress/theme-without-fonts`, `inBrowser` and `onContentUpdated` from `vitepress`, `./custom.css`, and `./motion.mjs`.
- `site/content/.vitepress/theme/motion.mjs` depends only on browser globals accessed through `globalThis`: `window`, `document`, `IntersectionObserver`, `requestAnimationFrame`, and `matchMedia`. Its behaviour is driven by DOM structure and classes produced by the VitePress theme markup.

## Review notes

- Check changes to `OVERVIEW_PAGES`, `GROUPS`, and `LABEL_OVERRIDES` in `site/content/.vitepress/config.mjs` against actual filenames: matching is by exact relative path or prefix, and unlisted root pages silently drop out of the sidebar.
- Check frontmatter and heading parsing changes against pages with quoted titles, empty titles, headings inside code fences, and `index.md` files, since `pageTitle` and `pageLink` encode those cases.
- Check any rename of `reveal`, `is-visible`, `scroll-progress`, `is-scrolled`, or `--scroll-progress` in `site/content/.vitepress/theme/motion.mjs` against `./custom.css`, whose contents were not provided here.
- Check changes to the early returns in `startMotion` and to the `scrollListening`, `frameQueued`, observer, and `progressBar` guards, since repeated invocation after client-side navigation relies on them.

<!-- openwiki:generated -->

## Files

- `site/content/.vitepress/config.mjs`
- `site/content/.vitepress/theme/index.mjs`
- `site/content/.vitepress/theme/motion.mjs`
