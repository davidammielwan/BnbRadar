#!/bin/bash
# One-time setup: saves the bot token to Vercel, redeploys and registers the webhook.
# Run it yourself. The token is never written to a file in this project.
set -euo pipefail
cd "$(dirname "$0")"
URL=https://bnbradar-telegram.vercel.app
vercel() { npx --yes vercel@68.7.0 "$@"; }

read -rsp "Paste the bot token from BotFather (it stays hidden): " TOKEN; echo
BOT=$(curl -s "https://api.telegram.org/bot$TOKEN/getMe")
[[ $BOT == *'"ok":true'* ]] || { echo "Telegram rejected that token."; exit 1; }
SECRET=$(openssl rand -hex 32)

printf %s "$TOKEN"  | vercel env add TELEGRAM_BOT_TOKEN production --force
printf %s "$SECRET" | vercel env add TELEGRAM_WEBHOOK_SECRET production --force
vercel deploy --prod --yes >/dev/null

curl -s "https://api.telegram.org/bot$TOKEN/setWebhook" -d "url=$URL/api/telegram" -d "secret_token=$SECRET"; echo
echo "Done. Your bot username is: $(sed -E 's/.*"username":"([^"]+)".*/\1/' <<<"$BOT")"
