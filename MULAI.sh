#!/usr/bin/env bash
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Node.js belum terpasang. Pasang dari https://nodejs.org (LTS)."; exit 1; }
node scripts/check-node.js || exit 1
[ -d node_modules ] || { echo "Memasang komponen (pertama kali)..."; npm install --omit=dev || exit 1; }
node scripts/setup.js
PORT=$(grep -E '^PORT=' .env | cut -d= -f2 | tr -d ' ')
node scripts/open-browser.js "http://localhost:${PORT:-3000}" &
echo "FISHYYY berjalan. Tekan Ctrl+C untuk berhenti."
node --disable-warning=ExperimentalWarning server.js
