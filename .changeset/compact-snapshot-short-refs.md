---
"oh-my-webbridge": minor
---

# Compact dense snapshots and add `maxLines` and `maxChars` budgets

`snapshot` with `compact: true` now folds single-text leaf containers (`paragraph`, `listitem`, `blockquote`, `caption`, `code`, `definition`, `term`, `time`, and `status`) onto one line, uses short per-boot `@e` generation prefixes instead of full Snowflake strings, accepts `maxLines` (`1..4000`) and `maxChars` (`256..192000`) output limits, and reuses the already-fetched tab metadata in Chrome. ([#101](https://github.com/oh-my-webbridge/oh-my-webbridge/pull/101))
