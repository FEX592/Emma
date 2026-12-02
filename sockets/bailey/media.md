# Baileys media

Baileys supports media messages and media download/re-upload flows. Optional dependencies may be needed for thumbnails, link previews, video thumbnails, or audio processing. The official installation documentation recommends installing only needed optional dependencies.

EMMA media adapters must enforce size, MIME, duration, filename, temporary-file, and output limits. Media files are untrusted input. Keep temporary paths outside the ordinary workspace unless explicitly authorized, clean them after use, and never put auth material or provider keys in media-processing environments.

Sources: <https://baileys.wiki/installation>, <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
