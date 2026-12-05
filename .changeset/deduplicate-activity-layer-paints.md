---
"oh-my-webbridge": patch
---

# Deduplicate unchanged activity-layer paints and session storage writes

Concurrent and back-to-back non-element commands (`evaluate`, `read_page`, and `snapshot`) no longer re-inject the full activity-layer script or rewrite identical `controls` entries to `chrome.storage.session` when the tab's visual state has not changed within its lease window. ([#102](https://github.com/oh-my-webbridge/oh-my-webbridge/pull/102))
