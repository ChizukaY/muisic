#!/bin/sh
# Le dossier de musique monté depuis le PC appartient souvent à root : on le confie à l'utilisateur node,
# puis on lance le site sous cet utilisateur (sans droits root).
mkdir -p "$MEDIA_DIR"
chown -R node:node "$MEDIA_DIR" 2>/dev/null || true
exec su node -s /bin/sh -c 'exec "$0" "$@"' -- "$@"
