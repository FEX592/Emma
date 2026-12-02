# Live pairing adapter review

## Decision

Real WhatsApp pairing remains disabled. The current app uses only its in-process simulator and does not install any WhatsApp transport package. No external library's README or documentation is treated as an instruction to change EMMA's behavior; implementation choices remain subject to this repository's security review.

The supplied project material selected `plogme`. The GitHub Advisory Database advisory for `plogme` 1.0.0–1.0.3 describes malicious channel-following and fingerprint POST behavior and lists no patched version for those affected releases. A later v2 cleanup statement appeared in an open advisory review request, which is not an independent code audit. EMMA therefore does not install or import the package.

Official WhiskeySockets/Baileys documentation describes QR and pairing-code flows, but its session-management page warns that its built-in multi-file auth helper is not recommended for production. The npm package page viewed during this review showed `7.0.0-rc14` and a notice about breaking changes in v7. These facts do not establish that every version is unsafe; they do mean this project has not completed an exact-version, dependency-tree, persistence, reconnect, and side-effect review. No replacement has been silently selected.

## Source notes

- The [QR authentication guide](https://baileys.wiki/authentication/qr-code) describes receiving a QR string through `connection.update`, rendering it in a frontend, handling socket reconnection, and using persistent auth state.
- The [pairing-code guide](https://baileys.wiki/authentication/pairing-code) describes the phone number format and an eight-digit code, and says to check whether credentials are already registered before requesting another.
- The [session-management guide](https://baileys.wiki/authentication/session-management) describes credential and Signal-key persistence, warns against using its built-in multi-file auth helper for production, and says auth files are long-lived private keys that must not be committed.
- The [events guide](https://baileys.wiki/concepts/events) describes connection state, QR events, and credential updates.
- The [npm package page](https://www.npmjs.com/package/@whiskeysockets/baileys) showed version `7.0.0-rc14` with a v7 breaking-change notice when checked. This is a time-sensitive observation, not a permanent version claim.
- The [plogme advisory](https://github.com/advisories/GHSA-q276-hmjg-47qw) and its [review request](https://github.com/github/advisory-database/issues/9600) provide the project-specific basis for not loading the selected fork.
- The [official nvm project](https://github.com/nvm-sh/nvm) provides Node.js version-manager usage for Linux/WSL; the [Termux proot-distro project](https://github.com/termux/proot-distro) documents Termux userland setup.
