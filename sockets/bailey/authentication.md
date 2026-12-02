# Baileys authentication and credentials

Baileys supports QR authentication and an eight-digit phone-number pairing code. The pairing-code flow requires a phone number containing country code and digits only. The official guide says to check `sock.authState.creds.registered` before requesting another code.

`connection.update` carries QR information and connection state. Credential changes arrive through `creds.update` and must be persisted immediately. The built-in `useMultiFileAuthState` is suitable as a development guide but the official session-management documentation recommends a database-backed `AuthenticationState` for production.

EMMA rules:

- Store auth state under the private runtime directory, never SQLite diagnostics or the workspace.
- Protect files with restrictive permissions and never serve them to the browser.
- Never display QR strings or pairing codes in ordinary logs.
- Detect existing registered credentials and do not silently overwrite them.
- Pairing is an external account side effect and requires explicit operator policy.

Sources: <https://baileys.wiki/authentication/qr-code>, <https://baileys.wiki/authentication/pairing-code>, <https://baileys.wiki/authentication/session-management>.
