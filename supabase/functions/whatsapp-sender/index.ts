import { checkSession, resumeSession, RECOVERY_MINUTES, shouldResume, isSessionError, nextWindow, retryCount, needsReview } from "../_shared/whatsappSession.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendEvolutionText } from "../_shared/evolutionSend.ts";

// Evolution API: VPS própria. Quando a configuração antiga aponta para o
// gateway bridge 172.17.0.1, containers em outra rede podem não alcançá-lo.
// O host.docker.internal é fornecido pelo Compose e resolve para o gateway
// real do host sem alterar a chave ou a instância existente.
function normalizeEvolutionUrl(raw: string): string {
  const value = (raw || "").replace(/\/+$/, "");
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.hostname === "172.17.0.1" || url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      url.hostname = "host.docker.internal";
    }
    return url.toString().replace(/\/+$/, "");
  } catch {
    return value.replace(/^https?:\/\/(?:172\.17\.0\.1|127\.0\.0\.1|localhost)(?=[:/]|$)/, (m) =>
      m.startsWith("https") ? "https://host.docker.internal" : "http://host.docker.internal",
    );
  }
}

function envEvolutionUrl(): string {
  return normalizeEvolutionUrl(Deno.env.get("EVOLUTION_API_URL") || "");
}
function envEvolutionKey(): string {
  return Deno.env.get("EVOLUTION_API_KEY") || "";
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const MAX_RETRIES = 3;

function normalizeBRPhone(raw: string): string {
  const digits = (raw || "").replace(/\D/g, "");
  if (!digits) return digits;
  if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) return digits;
  if (digits.length === 10 || digits.length === 11) return "55" + digits;
  return digits;
}

class LookupUnavailable extends Error {}

async function resolveWhatsAppNumber(
  apiUrl: string,
  apiKey: string,
  instanceName: string,
  phone: string,
): Promise<{ destination: string; verified: boolean }> {
  const candidates = [phone];
  if (phone.startsWith("55") && phone.length === 13 && phone[4] === "9") {
    candidates.push(phone.slice(0, 4) + phone.slice(5));
  } else if (phone.startsWith("55") && phone.length === 12) {
    candidates.push(phone.slice(0, 4) + "9" + phone.slice(4));
  }

  const response = await fetch(apiUrl + "/chat/whatsappNumbers/" + encodeURIComponent(instanceName), {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: apiKey },
    body: JSON.stringify({ numbers: candidates }), redirect: "error", signal: AbortSignal.timeout(6500),
  });
  const body = await response.json().catch(() => null);

  if (!response.ok || !Array.isArray(body)) {
    if (isSessionError(JSON.stringify(body)) || [401, 403, 404, 429].includes(response.status) || response.status >= 500) {
      throw new LookupUnavailable();
    }
    throw new Error("Falha ao verificar destinatário WhatsApp (HTTP " + response.status + ")");
  }

  const match = body.find((item: any) => item?.exists === true);
  if (!match) throw new Error("Destinatário não confirmado no WhatsApp pela Evolution API");

  const resolved = String(match?.jid || match?.number || "")
    .replace(/@.*$/, "")
    .replace(/\D/g, "");
  if (!resolved) throw new Error("Evolution confirmou o WhatsApp, mas não retornou o número/JID do destinatário");

  return { destination: resolved, verified: true };
}

// --- Advanced message variation ---
const greetingPools = [["Olá", "Oi", "E aí", "Bom dia", "Boa tarde", "Prezado(a)"], ["Olá!", "Oi!", "Tudo bem?", "Bom dia!", "Boa tarde!"]];
const closingPools = [["", " 😊", " 🙏", " ✅", " 👍"], [" Obrigado!", " Agradecemos!", " Até logo!", " 🙂"]];
const fillers = [" Gostaríamos de informar que", " Informamos que", " Segue a informação:", "", " Para seu conhecimento,"];

function normalizeLinks(msg: string): string {
  let out = msg;
  out = out.replace(/\b(?:https?:\/\/)?financeiro[-.]funecob[-.]com[-.]br(\/[^\s]*)?/gi, (_m, path) => `https://financeiro.funecob.com.br${path || ""}`);
  out = out.replace(/(^|[\s(])funecob\.com\.br(\/[^\s]*)?/gi, (_m, pre, path) => `${pre}https://funecob.com.br${path || ""}`);
  return out;
}

function looksLikePaymentConfirmation(msg: string): boolean {
  const lower = (msg || "").toLowerCase();
  return lower.includes("pagamento confirmado") || lower.includes("pagamento foi identificado") || lower.includes("pagamento com sucesso") || lower.includes("mensalidade foi baixada") || lower.includes("recebemos seu pagamento");
}

function removePaymentConfirmationLinks(msg: string): string {
  return (msg || "").replace(/https?:\/\/\S+/gi, "").replace(/\b(?:financeiro[-.]funecob[-.]com[-.]br|funecob\.com\.br)\S*/gi, "").split("\n").filter((line) => {
    const cleaned = line.replace(/[\s:*_🔗👉➡️.-]/g, "").toLowerCase();
    if (!cleaned) return true;
    return !["acesse seu portal", "seu portal", "portaldocliente", "portal"].includes(cleaned);
  }).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function varyMessage(msg: string, level: string): string {
  msg = looksLikePaymentConfirmation(msg) ? removePaymentConfirmationLinks(msg) : normalizeLinks(msg);
  if (level === "low") return msg;
  const pool = greetingPools[Math.floor(Math.random() * greetingPools.length)];
  const greeting = pool[Math.floor(Math.random() * pool.length)];
  const closingPool = closingPools[Math.floor(Math.random() * closingPools.length)];
  const closing = closingPool[Math.floor(Math.random() * closingPool.length)];
  let varied = msg;
  if (/^(Olá|Oi|Bom dia|Boa tarde|Prezado|E aí|Tudo bem)/i.test(msg)) varied = msg.replace(/^(Olá!?|Oi!?|Bom dia!?|Boa tarde!?|Prezado\(a\)|E aí!?|Tudo bem\??)/i, greeting);
  if (level === "medium" && Math.random() > 0.5) varied = varied.replace(/\n\n/g, "\n");
  if (level === "high") {
    const filler = fillers[Math.floor(Math.random() * fillers.length)];
    if (filler && !varied.includes(filler.trim())) {
      const lines = varied.split("\n");
      if (lines.length > 1) { lines.splice(1, 0, filler.trim()); varied = lines.join("\n"); }
    }
    if (!/[😊🙏✅👍]$/.test(varied)) varied += closing;
  }
  return varied;
}

function getRandomDelay(min: number, max: number): number { return (Math.floor(Math.random() * (max - min + 1)) + min) * 1000; }

// O cron roda mesmo sem fila. Não reconectar instâncias desligadas pelo usuário.
async function refreshSession(db: any, inst: any, url: string, key: string) {
  if (!url || !key || !inst.name) return false;
  let observed = await checkSession(url, key, inst.name);
  if (!observed.ok) return false;
  if (inst.status === "connected" && observed.status === "connected" && !inst.recovery_after) return true;
  const now = Date.now();
  if (inst.recovery_after && Date.parse(inst.recovery_after) > now && observed.status !== "connected") return false;

  const table = () => db.from("whatsapp_instances");
  const slot = (query: any) => query.eq("id", inst.id).eq("organization_id", inst.organization_id);
  let attempts = inst.recovery_attempts || 0;
  let updatedAt = inst.updated_at;
  if (shouldResume(observed, inst, now)) {
    // Reservar a tentativa antes da chamada, inclusive se o worker expirar.
    const { data: lease, error } = await slot(table().update({
      recovery_attempts: attempts + 1,
      recovery_after: new Date(now + RECOVERY_MINUTES[attempts] * 60000).toISOString(),
      status: "disconnected", updated_at: new Date(now).toISOString(),
    })).eq("updated_at", updatedAt).eq("status", inst.status).select("updated_at").maybeSingle();
    if (error || !lease) return false;
    attempts++;
    updatedAt = lease.updated_at;
    observed = await resumeSession(url, key, inst.name);
    if (!observed.ok) return false;
  }
  if (observed.status === "connected") {
    let others = table().select("id").eq("organization_id", inst.organization_id)
      .eq("status", "connected").neq("id", inst.id);
    others = inst.collector_id ? others.eq("collector_id", inst.collector_id) : others.is("collector_id", null);
    const { data, error } = await others.limit(1);
    if (error || data?.length) return false;
  }
  const open = observed.status === "connected";
  const waiting = !open && attempts < RECOVERY_MINUTES.length;
  const { data, error } = await slot(table().update({
    status: observed.status,
    recovery_after: waiting ? new Date(Date.now() + RECOVERY_MINUTES[Math.max(0, attempts - 1)] * 60000).toISOString() : null,
    recovery_attempts: open ? 0 : attempts,
    updated_at: new Date().toISOString(),
  })).eq("updated_at", updatedAt).select("id").maybeSingle();
  if (error || !data) return false;
  if (attempts) console.log("[whatsapp-sender] recovery", { open, attempts });
  return open;
}

const reviewMessage = "Envio sem confirmação. Confira a conversa antes de reenviar.";
const defaults = { send_window_start: "08:00", send_window_end: "18:00", max_per_minute: 3,
  max_per_hour: 60, max_per_day: 500, min_delay: 30, max_delay: 60,
  randomness_level: "medium", auto_pause_enabled: true, shuffle_order: true };

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceKey || req.headers.get("authorization") !== `Bearer ${serviceKey}`) return json({ error: "Forbidden" }, 403);
  try {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey);
    const sessionsOnly = new URL(req.url).searchParams.get("sessions_only") === "1";
    const start = Date.now();
    const now = new Date(start).toISOString();
    const cutoff = new Date(start - 5 * 60000).toISOString();
    const queue = () => db.from("whatsapp_queue");
    // Uma reserva antes do POST pode ser repetida. Após iniciar o POST, o
    // resultado pode ser desconhecido, então somente a conferência é segura.
    const stale = (q: any) => q.eq("status", "sending").lt("claimed_at", cutoff)
      .is("sent_at", null).is("provider_message_id", null);
    const [released, held, settings, instances] = await Promise.all([
      sessionsOnly ? { error: null } : stale(queue().update({ status: "retry", claimed_at: null })).is("dispatch_started_at", null),
      sessionsOnly ? { error: null } : stale(queue().update({ status: "failed", failed_at: now, error_message: reviewMessage })).not("dispatch_started_at", "is", null),
      db.from("global_settings").select("key,value").in("key", ["api_host", "global_api_key"]),
      db.from("whatsapp_instances").select("*").or("status.eq.connected,recovery_after.not.is.null")
        .not("organization_id", "is", null).order("updated_at", { ascending: false }),
    ]);
    if ([released, held, settings, instances].some(r => r.error)) throw new Error("readiness");
    const gs = Object.fromEntries((settings.data || []).map(s => [s.key, s.value]));
    const available = new Map<string, any>();
    let unavailable = 0;
    const all = instances.data || [];
    for (let i = 0; i < all.length && Date.now() - start < 14000; i += 4) {
      await Promise.all(all.slice(i, i + 4).map(async inst => {
        const url = normalizeEvolutionUrl(inst.api_url || gs.api_host || envEvolutionUrl());
        const key = inst.api_key || gs.global_api_key || envEvolutionKey();
        if (await refreshSession(db, inst, url, key)) {
          // A fila de cobranças da empresa nunca usa um número de cobrador.
          if (!inst.collector_id) available.set(inst.organization_id, { inst, url, key });
        } else unavailable++;
      }));
    }
    if (sessionsOnly) return json({ success: true, sessions_only: true, ready: available.size, unavailable });
    let sent = 0, failed = 0, paused = 0, pending = 0;
    for (const [orgId, { inst, url, key }] of available) {
      if (Date.now() - start >= 20000) break;
      const due = () => queue().select("*").eq("organization_id", orgId).in("status", ["queued", "retry"])
        .is("provider_message_id", null).is("sent_at", null).is("dispatch_started_at", null)
        .or(`scheduled_for.is.null,scheduled_for.lte.${now}`);
      const { data: items, error: queueError } = await due().order("created_at").limit(20);
      if (queueError) throw queueError;
      if (!items?.length) continue;
      pending += items.length;
      const { data: custom, error: configError } = await db.from("whatsapp_send_config")
        .select("*").eq("organization_id", orgId).maybeSingle();
      if (configError) throw configError;
      const config = { ...defaults, ...custom };
      const windowStart = nextWindow(Date.now(), config.send_window_start || "08:00", config.send_window_end || "18:00");
      if (windowStart) {
        const { error } = await queue().update({ scheduled_for: windowStart })
          .in("id", items.map(i => i.id)).in("status", ["queued", "retry"])
          .or(`scheduled_for.is.null,scheduled_for.lte.${now}`);
        if (error) throw error;
        paused += items.length;
        continue;
      }
      if (config.auto_pause_enabled) {
        const counts = await Promise.all([60000, 3600000, 86400000].map(ms => queue()
          .select("id", { count: "exact", head: true }).eq("organization_id", orgId)
          .eq("status", "sent").gte("sent_at", new Date(Date.now() - ms).toISOString())));
        if (counts.some(r => r.error || r.count === null)) throw new Error("limits");
        const caps = [config.max_per_minute, config.max_per_hour, config.max_per_day];
        if (counts.some((r, i) => (r.count ?? 0) >= caps[i])) { paused++; continue; }
      }
      // O intervalo de envio é persistido, sem sleep dentro do worker de 60 s.
      let delay = getRandomDelay(config.min_delay ?? 30, config.max_delay ?? 60);
      if (config.randomness_level === "high" && Math.random() < 0.125) delay += getRandomDelay(60, 180);
      const leaseUntil = new Date(Date.now() + Math.max(45000, delay)).toISOString();
      const { data: slot, error: slotError } = await db.from("whatsapp_instances")
        .update({ send_after: leaseUntil }).eq("id", inst.id).eq("organization_id", orgId)
        .eq("status", "connected").or(`send_after.is.null,send_after.lte.${now}`).select("id").maybeSingle();
      if (slotError) throw slotError;
      if (!slot) { paused++; continue; }
      const item = items[config.shuffle_order ? Math.floor(Math.random() * items.length) : 0];
      const tries = retryCount(item.error_message);
      const claimedAt = new Date().toISOString();
      const { data: claim, error: claimError } = await queue().update({ status: "sending", claimed_at: claimedAt })
        .eq("id", item.id).eq("organization_id", orgId).eq("status", item.status)
        .is("sent_at", null).is("provider_message_id", null).is("dispatch_started_at", null)
        .or(`scheduled_for.is.null,scheduled_for.lte.${now}`).select("id").maybeSingle();
      if (claimError) throw claimError;
      if (!claim) continue;
      const owned = (q: any) => q.eq("id", item.id).eq("status", "sending").eq("claimed_at", claimedAt)
        .is("sent_at", null).is("provider_message_id", null);
      async function finalize(fields: Record<string, unknown>) {
        const { data, error } = await owned(queue().update(fields)).select("id").maybeSingle();
        if (error || !data) throw new Error("queue write");
      }
      if (tries >= MAX_RETRIES || needsReview(item.error_message)) {
        await finalize({ status: "failed", failed_at: now, error_message: tries >= MAX_RETRIES ? "Limite de tentativas atingido" : reviewMessage });
        failed++;
        continue;
      }
      let destination: string;
      try {
        destination = (await resolveWhatsAppNumber(url, key, inst.name, normalizeBRPhone(item.phone))).destination;
      } catch (error) {
        const state = await checkSession(url, key, inst.name);
        const offline = error instanceof LookupUnavailable || !state.ok || state.status !== "connected";
        const count = offline ? tries : tries + 1;
        const exhausted = count >= MAX_RETRIES;
        const reason = offline ? "Aguardando WhatsApp. Envio não iniciado." :
          error instanceof Error && /^Falha ao verificar destinatário WhatsApp \(HTTP \d+\)$/.test(error.message)
            ? error.message : "Não foi possível confirmar o destinatário.";
        await finalize({
          status: exhausted ? "failed" : "retry", claimed_at: null,
          failed_at: exhausted ? now : null,
          scheduled_for: new Date(Date.now() + (offline ? 120000 : 30000 * 2 ** tries)).toISOString(),
          error_message: `[retry:${count}] ${reason}`,
        });
        if (exhausted) failed++; else paused++;
        continue;
      }
      if (Date.now() - start >= 29000) {
        await finalize({ status: "retry", claimed_at: null });
        break;
      }
      const message = varyMessage(item.message, config.randomness_level || "medium");
      const { data: reserved, error: reserveError } = await owned(queue().update({
        dispatch_started_at: new Date().toISOString(),
      })).is("dispatch_started_at", null).select("id").maybeSingle();
      if (reserveError) throw reserveError;
      if (!reserved) continue;
      const result = await sendEvolutionText(url + "/message/sendText/" + encodeURIComponent(inst.name),
        key, destination, message, { supabase: db, organizationId: orgId }).catch(() => null);
      if (!result?.ok || !result.messageId) {
        await finalize({ status: "failed", failed_at: new Date().toISOString(), error_message: reviewMessage,
          provider_message_id: result?.messageId || null });
        failed++;
        continue;
      }
      const sentAt = new Date().toISOString();
      await finalize({
        status: "sent", sent_at: sentAt, provider_message_id: result.messageId,
        delivery_status: "sent", error_message: null, failed_at: null,
      });
      sent++;
      // O histórico auxiliar nunca devolve à fila uma entrega já aceita.
      const { error: historyError } = await db.from("whatsapp_messages").insert({
        organization_id: orgId, phone: destination, message, direction: "outgoing", status: "sent",
        instance_id: inst.id, provider_message_id: result.messageId, sent_at: sentAt,
      });
      if (historyError) console.error("[whatsapp-sender] history insert failed");
    }
    return json({ success: true, sent, failed, paused, pending, unavailable, ready: available.size });
  } catch {
    console.error("[whatsapp-sender] worker failed");
    return json({ error: "Falha ao processar a fila" }, 500);
  }
});
