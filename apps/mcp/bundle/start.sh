#!/bin/zsh
# Starts FisVideoCreator on stdio for Claude Desktop.
# No output on stdout before exec: stdout is the MCP channel.
export PATH="$HOME/.homebrew/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh" >/dev/null 2>&1
cd /Users/fiscet/Webapps/fisvideo-creator || exit 1
exec ./node_modules/.bin/tsx apps/mcp/src/server.ts
