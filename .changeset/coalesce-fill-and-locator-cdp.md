---
"oh-my-webbridge": patch
---

# Coalesce selector resolution and target measurement in `onNode`, `point`, and `fill`

CSS, text, and XPath selectors now resolve directly to a remote `objectId` without bouncing through `DOM.describeNode` and `DOM.resolveNode`, pointer actions reuse that `objectId` for `DOM.getContentQuads`, and `fill` reports its own target rectangle inside the focus call instead of running two extra pre/post `onNode` measurements. ([#103](https://github.com/oh-my-webbridge/oh-my-webbridge/pull/103))
