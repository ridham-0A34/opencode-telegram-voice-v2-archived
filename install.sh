#!/usr/bin/env bash
# Install OpenCode Telegram Voice into the standard Termux/OpenCode layout.
# Existing files are backed up with a timestamp suffix before being replaced.
set -euo pipefail

HOME_DIR="${HOME:-/data/data/com.termux/files/home}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAMP="$(date +%s)"

BIN_DIR="$HOME_DIR/.local/bin"
KAGGLE_DIR="$HOME_DIR/.local/share/opencode-kaggle-voice"
SKILLS_DIR="$HOME_DIR/.config/opencode/skills"
CONFIG_DIR="$HOME_DIR/.config/opencode"
CONFIG_FILE="$CONFIG_DIR/telegram-bot.json"

mkdir -p "$BIN_DIR" "$KAGGLE_DIR" "$SKILLS_DIR/telegram-voice/scripts" "$SKILLS_DIR/kaggle-voice" "$CONFIG_DIR"

install_file() {
  local src="$1" dst="$2" mode="${3:-}"
  if [ -e "$dst" ] && ! cmp -s "$src" "$dst"; then
    cp -p "$dst" "$dst.bak.$STAMP"
    echo "backup: $dst.bak.$STAMP"
  fi
  cp "$src" "$dst"
  [ -n "$mode" ] && chmod "$mode" "$dst"
  echo "installed: $dst"
}

install_file "$REPO_DIR/bin/opencode-telegram-bot.mjs" "$BIN_DIR/opencode-telegram-bot.mjs" 700
install_file "$REPO_DIR/bin/opencode-telegram"        "$BIN_DIR/opencode-telegram" 700
install_file "$REPO_DIR/bin/kaggle-voice.mjs"         "$BIN_DIR/kaggle-voice.mjs" 700
install_file "$REPO_DIR/bin/kaggle-voice"             "$BIN_DIR/kaggle-voice" 700
install_file "$REPO_DIR/kaggle/kernel_service.py"     "$KAGGLE_DIR/kernel_service.py" 600
install_file "$REPO_DIR/skills/telegram-voice/SKILL.md" "$SKILLS_DIR/telegram-voice/SKILL.md" 600
install_file "$REPO_DIR/skills/telegram-voice/scripts/lamejs.js" "$SKILLS_DIR/telegram-voice/scripts/lamejs.js" 600
install_file "$REPO_DIR/skills/kaggle-voice/SKILL.md" "$SKILLS_DIR/kaggle-voice/SKILL.md" 600

if [ ! -f "$CONFIG_FILE" ]; then
  cp "$REPO_DIR/telegram-bot.example.json" "$CONFIG_FILE"
  chmod 600 "$CONFIG_FILE"
  echo "created: $CONFIG_FILE (edit token and allowedChats)"
else
  echo "kept existing config: $CONFIG_FILE"
fi

echo
echo "Done. Next steps:"
echo "  1. Edit $CONFIG_FILE (Telegram bot token, allowedChats)."
echo "  2. Ensure ~/.kaggle/access_token exists (mode 600) for keyless voice."
echo "  3. Start the bot: opencode-telegram start"
