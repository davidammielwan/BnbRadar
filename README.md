# BnbRadar

> A Chrome extension that watches Airbnb listings for availability and price changes — and emails you the moment something shifts.

---

## Why I Built This

I kept losing out on Airbnb listings. By the time I checked back, the dates I wanted were gone or the price had jumped. Airbnb has no native alert system, and nothing on the Chrome Web Store filled the gap. So I built one.

---

## Features

- **Availability tracking** — monitors your exact check-in/check-out dates and alerts you when a listing opens up or becomes unavailable
- **Price drop alerts** — notifies you when the nightly rate drops past a configurable threshold (default: 5%)
- **Email notifications** — sends formatted HTML emails via the Gmail API with a direct Book Now link
- **Telegram alerts** (optional, new and not yet tested live) — sent through a small Vercel server in `server/`
- **Browser notifications** — optional Chrome desktop notifications alongside email alerts
- **Price history** — per-listing sparkline chart of nightly rate over time
- **Folder organisation** — group listings into labelled folders (e.g. "Tokyo Trip", "Bali Shortlist")
- **Bulk management** — select multiple listings to move to a folder or delete in one action
- **Quiet hours** — suppress notifications during a configurable time window
- **Multi-region support** — works across `.com`, `.co.uk`, `.ca`, `.com.au`, `.com.sg`, `.co.kr`, `.co.in`

---

## Tech Stack

| Layer | Details |
|---|---|
| **Manifest** | Chrome MV3 |
| **Background** | Service worker with `chrome.alarms` for scheduled polling |
| **Content script** | Injected into Airbnb listing pages; extracts real-time DOM pricing and syncs metadata |
| **Storage** | `chrome.storage.local` — listing data stays on-device |
| **Auth** | `chrome.identity` OAuth 2.0 (Chrome Extension client type) |
| **Email** | Gmail API (`gmail.send` scope) — RFC 2822 base64url-encoded HTML emails |
| **Pricing data** | Airbnb's calendar and pricing GraphQL APIs (persisted queries) |
| **Currency** | [Open Exchange Rates (er-api.com)](https://open.er-api.com) for multi-currency display |
| **UI** | Vanilla JS + CSS in a Chrome side panel (`sidePanel` API) |

---

## How It Works

1. Open any Airbnb listing with your dates set in the URL
2. Click the **Track This Listing** button injected into the page (or open the side panel)
3. BnbRadar polls the listing on a configurable interval (default: every 60 minutes)
4. When availability or price changes, you get an email and/or browser notification
5. The side panel shows all tracked listings, their current status, and price history

---

## Installation

> **Available on the Chrome Web Store** — [install here](#) *(link coming soon)*

### Load unpacked (for development)

1. Clone this repo
2. Go to `chrome://extensions`
3. Enable **Developer mode**
4. Click **Load unpacked** and select the project folder

---

## Project Structure

```
├── background/
│   └── service-worker.js     # Polling, alarm scheduling, notification logic
├── content/
│   └── content-script.js     # Injected into Airbnb pages; scrapes price + metadata
├── popup/
│   ├── popup.html            # Side panel UI
│   ├── popup.js              # Dashboard, detail view, settings
│   └── popup.css             # Styles
├── shared/
│   ├── constants.js          # API keys, storage keys, enums
│   ├── storage.js            # chrome.storage abstraction layer
│   ├── gmail.js              # Gmail API auth + HTML email templates
│   ├── pricing.js            # Price parsing and comparison logic
│   └── currency.js           # Exchange rate fetching and formatting
├── server/                   # Vercel functions for Telegram alerts
├── icons/
└── manifest.json
```

---

## Privacy

- All listing data is stored locally in `chrome.storage.local`
- Data goes to Airbnb's APIs, the Gmail API (to send you emails from your own account) and an exchange rate service
- If you turn on Telegram alerts, listing details in each alert pass through the BnbRadar server (`server/`), which stores your Telegram chat ID
- Email is sent from your own Gmail account — BnbRadar never sees or stores your email credentials

[Privacy Policy](https://davidammielwan.github.io/BnbRadar/privacy.html)

---

## Limitations

- Airbnb's API responses may change without notice — scraping logic may require updates
- Price displayed is the nightly base rate; taxes and fees are not included
- The extension must be active in Chrome for background polling to run

---

## License

MIT
