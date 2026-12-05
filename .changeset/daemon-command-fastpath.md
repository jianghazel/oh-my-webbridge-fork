---
"oh-my-webbridge": patch
---

# Pool JSON reply buffers and replace session regex on `/command` hot path

The daemon now pools JSON response buffers with explicit `Content-Length` headers instead of chunked HTTP framing on every `/command` reply, avoids interface heap escapes when checking trailing JSON tokens, and validates session names with a zero-allocation ASCII/Unicode scan instead of a compiled regular expression. ([#104](https://github.com/oh-my-webbridge/oh-my-webbridge/pull/104))
