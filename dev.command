#!/bin/zsh
set -eu
cd "${0:A:h}"
node_bin="${NVM_DIR:-$HOME/.nvm}/versions/node/v$(cat .nvmrc)/bin"
if [[ -x "$node_bin/node" ]]; then
  export PATH="$node_bin:$PATH"
fi
if [[ ! -x node_modules/.bin/electron-vite ]]; then
  npm ci
fi
exec npm run dev
