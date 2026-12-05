---
"oh-my-webbridge": patch
---

# Filter hidden CSS and ARIA prompt-injection traps in `read_page`

<!-- security -->

`read_page` now walks rendered DOM and open Shadow DOM subtrees in Chrome and Firefox while excluding `aria-hidden="true"`, `hidden`, `inert`, zero-opacity, zero-font-size, CSS-clipped (`clip-path: inset(...)` and `clip: rect(0,0,0,0)`), 1px overflow-clipped, and off-screen negative-coordinate elements without forcing layout geometry reads on static unclipped blocks. ([#100](https://github.com/oh-my-webbridge/oh-my-webbridge/pull/100))
