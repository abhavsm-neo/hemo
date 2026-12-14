// Sends a Web Push notification to every phone/browser the alert's owner subscribed.
// Called only by the alerts_push database trigger, authenticated with a shared secret from Vault.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

let cfg: { public: string; private: string; secret: string } | null = null;

async function config() {
  if (cfg) return cfg;
  const { data, error } = await sb.rpc("push_config");
  if (error || !data?.private) throw new Error("push config unavailable");
  cfg = data;
  webpush.setVapidDetails("https://YOUR-DASHBOARD.vercel.app", cfg!.public, cfg!.private);
  return cfg!;
}

const TAGS: Record<string, string> = {
  offline: "offline", cpu: "cpu", ram: "ram", battery: "battery", downloads: "downloads", plan: "plan", test: "test",
  summary: "summary", updates: "updates", battery_health: "battery_health",
};
const URLS: Record<string, string> = {
  plan: "/?tab=power", summary: "/?tab=insights", updates: "/?tab=power", battery_health: "/?tab=insights",
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  let c;
  try { c = await config(); } catch (e) { return new Response(String(e), { status: 500 }); }
  const given = req.headers.get("x-hemo-secret") ?? "";
  if (given.length !== c.secret.length || given !== c.secret) return new Response("forbidden", { status: 403 });

  const { alert_id } = await req.json().catch(() => ({}));
  if (!alert_id) return new Response("alert_id required", { status: 400 });

  const { data: alert, error } = await sb.from("alerts")
    .select("id, owner_id, kind, message, devices(name)").eq("id", alert_id).single();
  if (error || !alert) return new Response("alert not found", { status: 404 });

  const { data: subs } = await sb.from("push_subscriptions").select("*").eq("owner_id", alert.owner_id);
  const device = (alert as any).devices?.name ?? "Laptop";
  const urgent = ["offline", "plan", "battery"].includes(alert.kind);
  const isDisk = alert.kind.startsWith("disk");
  const payload = JSON.stringify({
    title: alert.kind === "summary" ? `${device} today` : device,
    body: alert.kind === "summary" ? alert.message.replace(/^Today: /, "") : alert.message,
    tag: TAGS[alert.kind] ?? (isDisk ? "disk" : alert.kind),
    kind: alert.kind,
    url: URLS[alert.kind] ?? (isDisk ? "/?tab=storage" : "/"),
    urgent,
  });

  let sent = 0, removed = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload,
        { TTL: urgent ? 3600 : 86400, urgency: urgent ? "high" : "normal" });
      sent++;
      await sb.from("push_subscriptions").update({ last_ok: new Date().toISOString(), fail_count: 0 }).eq("id", s.id);
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) {
        await sb.from("push_subscriptions").delete().eq("id", s.id);
        removed++;
      } else {
        await sb.from("push_subscriptions").update({ fail_count: (s.fail_count ?? 0) + 1 }).eq("id", s.id);
      }
    }
  }
  return Response.json({ sent, removed });
});
