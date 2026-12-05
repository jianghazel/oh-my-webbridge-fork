---
"oh-my-webbridge": patch
---

# Retry transient covered clicks and support `wait` `ms` and `timeoutMs`

Retries `elementFromPoint` within a bounded 300 ms window when an inline SPA reflow or transition briefly covers a click or hover target in Chrome and Firefox, caps `wait` steps to `args.timeoutMs` within the outer request deadline so slow waits report `wait_timeout` instead of `outcome_unknown`, and adds fixed-delay `wait` support via `args.ms`.
