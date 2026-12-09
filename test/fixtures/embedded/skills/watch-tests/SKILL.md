---
name: watch-tests
description: Re-run the test file after every edit while you work on it.
hooks:
  PostToolUse:
    - matcher: "Edit|Write"
      hooks:
        - type: command
          command: "./scripts/run-tests.sh"
---

After each edit, read the test output and fix the first failure.
