#!/bin/zsh
# Avvia FisVideoCreator su stdio per Claude Desktop.
# Niente output su stdout prima di exec: stdout e' il canale MCP.
export PATH="$HOME/.homebrew/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh" >/dev/null 2>&1
cd /Users/fiscet/Webapps/fisvideo-creator || exit 1
exec ./node_modules/.bin/tsx apps/mcp/src/server.ts
