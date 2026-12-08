// ─── BnbRadar Constants ─────────────────────────────────────

export const COLORS = {
  primary: '#FF385C',
  primaryDark: '#E31C5F',
  primaryLight: '#FF5A7D',
  cream: '#FFF8F0',
  creamDark: '#F7F1EB',
  white: '#FFFFFF',
  textPrimary: '#222222',
  textSecondary: '#717171',
  textMuted: '#B0B0B0',
  border: '#DDDDDD',
  borderLight: '#EBEBEB',
  success: '#008A05',
  successLight: '#E6F7E6',
  warning: '#E07912',
  warningLight: '#FFF3E0',
  error: '#C13515',
  errorLight: '#FDECEB',
};

export const AVAILABILITY_STATES = {
  UNAVAILABLE: 'unavailable',
  PARTIALLY_AVAILABLE: 'partially_available',
  FULLY_AVAILABLE: 'fully_available',
  NOT_BOOKABLE: 'not_bookable', // e.g. min stay restriction
  UNKNOWN: 'unknown',
};

export const AVAILABILITY_LABELS = {
  [AVAILABILITY_STATES.UNAVAILABLE]: 'Unavailable',
  [AVAILABILITY_STATES.PARTIALLY_AVAILABLE]: 'Partial',
  [AVAILABILITY_STATES.FULLY_AVAILABLE]: 'Available',
  [AVAILABILITY_STATES.NOT_BOOKABLE]: 'Not Bookable',
  [AVAILABILITY_STATES.UNKNOWN]: 'Unknown',
};

export const PRICE_BANDS = {
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
  UNKNOWN: 'Unknown',
};

export const RECOMMENDATION_ACTIONS = {
  BOOK_NOW: 'Book Now',
  WAIT: 'Wait',
  UNKNOWN: 'Not enough data',
};

export const CONFIDENCE_LEVELS = {
  HIGH: 'High',
  MEDIUM: 'Medium',
  LOW: 'Low',
};

// ─── Defaults ────────────────────────────────────────────────────

export const DEFAULT_CHECK_INTERVAL_MINUTES = 60;
export const MAX_SNAPSHOTS_PER_LISTING = 500;
export const MAX_RETRIES = 3;
export const RETRY_BACKOFF_MS = 5000; // base backoff, multiplied by attempt number

export const INTER_LISTING_DELAY_MS = 1500;
export const NOTIFICATION_CLEAR_MS = 30000;
export const FETCH_TIMEOUT_MS = 15000;
export const PRICE_EXTRACT_DELAY_MS = 3000;
export const SPA_NAV_DEBOUNCE_MS = 2000;
export const TOAST_DURATION_MS = 3000;
export const LOADING_OVERLAY_TIMEOUT_MS = 35000;
export const MAX_NOTIFICATION_COOLDOWN_MS = 60 * 60 * 1000;

// ─── Airbnb API Patterns ─────────────────────────────────────────

export const AIRBNB_LISTING_URL_PATTERN = /airbnb\.[a-z.]+\/rooms\/(\d+)/i;
export const AIRBNB_CALENDAR_API_BASE = 'https://www.airbnb.com/api/v3/PdpAvailabilityCalendar';
export const AIRBNB_API_KEY = 'd306zoyjsyarp7ifhu67rjxn52tv0t20'; // Public Airbnb web API key

// ─── Storage Keys ────────────────────────────────────────────────

export const STORAGE_KEYS = {
  TRACKED_LISTINGS: 'trackedListings',
  SNAPSHOTS_PREFIX: 'snapshots_',
  FOLDERS: 'folders',
  SETTINGS: 'settings',
};

// ─── Telegram ────────────────────────────────────────────────────
// Fill these in after deploying server/ (neither value is secret).
export const TELEGRAM_SERVER_URL = 'https://bnbradar-telegram.vercel.app';
export const TELEGRAM_BOT_USERNAME = 'YOUR_BOT_USERNAME';

// ─── Debug ───────────────────────────────────────────────────────
// Set to true only during local development. Never ship with DEBUG = true.
export const DEBUG = false;

