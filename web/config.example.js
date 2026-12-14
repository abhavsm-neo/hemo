// Copy to config.js and fill in. The publishable key is safe to ship; Row Level Security protects the data.
export const CONFIG = {
  supabaseUrl: "https://YOUR_PROJECT_REF.supabase.co",
  supabaseKey: "sb_publishable_YOUR_KEY",
  // Used when the dashboard is opened from somewhere other than the laptop itself (e.g. Vercel).
  defaultAgentUrl: "https://YOUR-LAPTOP.YOUR-TAILNET.ts.net",
  // Web Push public key (the private half lives in Supabase Vault).
  vapidPublicKey: "YOUR_VAPID_PUBLIC_KEY",
};
