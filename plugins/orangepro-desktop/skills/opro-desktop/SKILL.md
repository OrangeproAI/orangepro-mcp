---
name: opro-desktop
description: Find test gaps and inspect local evidence for an explicitly selected merged checkout using OrangePro.
---

1. Confirm the user-selected merged checkout and its absolute path. If unclear, ask. Do not switch branches, pull, or assume the plugin installation directory is the repository.
2. Call `orangepro_start` with that path as `workspace`, `no_ai: true`, and `generate_coverage: false`. Explain that this writes local analysis artifacts. Pass the same explicit `workspace` to each follow-up tool that accepts it.
3. Call `orangepro_find_test_gaps`. Show one ranked gap with its source location, reason, and current evidence status. A ranked gap is not a proven defect. A linked or executed test is not necessarily effective protection.
4. Do not run repository code, install dependencies, or modify source or tests as part of this scan. For a proof, get the user's go-ahead, use a trusted fixture with the required runtime and dependencies, and report the exact outcome. If proof cannot run, say why. Never report a blocked, incomplete, or unexecuted check as proven.
5. Do not enable AI-backed generation by default. Explain what would be sent to the configured provider and proceed only if the user requests that mode.
