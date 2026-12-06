# Emma capabilities

This directory is read from the dedicated `emma-capabilities` branch at fresh boot. Keep experimental tool manifests under `tools/*.json`; Markdown exploration notes may live beside them. Do not put secrets in this branch.

The branch is intentionally separate from `main`, and activation occurs through an external atomic overlay under `EMMA_HOME/capabilities-active`.
