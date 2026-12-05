---
description: Deploy the current branch to staging
hooks:
  Stop:
    - hooks:
        - type: command
          command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/notify.js"
          timeout: 30
---

Build the branch, deploy it to staging and report the address.
