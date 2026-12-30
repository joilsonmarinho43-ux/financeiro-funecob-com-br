import { checkSession, isOpen, readState } from "../_shared/whatsappSession.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { requireOrgAuth } from "../_shared/requireOrgAuth.ts";

// --- Evolution API: fallback por variáveis de ambiente (VPS própria) ---
// Precedência: whatsapp_instances > global_settings > ENV.
function envEvolutionUrl(): string {
  return (Deno.env.get("EVOLUTION_API_URL") || "").replace(/\/+$/, "");
}
function envEvolutionKey(): string {
  return Deno.env.get("EVOLUTION_API_KEY") || "";
}


const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

/** Resolve the real API base URL: prefer the raw IP/port stored in global_settings
 *  over any HTTPS domain that may cause TLS handshake issues with self-signed certs. */
function resolveApiUrl(instanceUrl: string | null, globalHost: string | null): string {
  const url = (instanceUrl || globalHost || "").replace(/\/$/, "");
  return url;
}

const PIX_WEBHOOK_EVENTS = ["MESSAGES_UPSERT", "MESSAGES_UPDATE"];

function webhookPayloads(targetUrl: string) {
  const flat = {
    url: targetUrl,
    enabled: true,
    webhookByEvents: false,
    webhookBase64: true,
    events: PIX_WEBHOOK_EVENTS,
  };
  return [
    {
      webhook: {
        enabled: true,
        url: targetUrl,
        byEvents: false,
        base64: true,
        events: PIX_WEBHOOK_EVENTS,
      },
    },
    flat,
    { webhook: flat },
  ];
}

function normalizeEventName(event: string) {
  return String(event || "").toLowerCase().replace(/_/g, ".");
}

function asArray<T = any>(value: T | T[] | null | undefined): T[] {
  if (Array.isArray(value)) return value;
  return value == null ? [] : [value];
}

function extractQrCode(payload: any): string | null {
  const candidates = [
    payload?.base64,
    payload?.qrcode?.base64,
    payload?.qrcode?.code,
    payload?.qrcode?.qrCode,
    payload?.qrcode,
    payload?.code,
    payload?.qrCode,
    // NOTA: pairingCode NÃO entra aqui — é um código de 8 dígitos, não um QR.
    payload?.data?.base64,
    payload?.data?.qrcode?.base64,
    payload?.data?.qrcode?.code,
    payload?.data?.qrcode,
    payload?.data?.code,
    payload?.data?.qrCode,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

function responseShape(payload: any) {
  if (!payload || typeof payload !== "object") return { type: typeof payload };
  const shape: Record<string, any> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === "string") shape[key] = value.length > 80 ? `string(${value.length})` : "string";
    else if (Array.isArray(value)) shape[key] = `array(${value.length})`;
    else if (value && typeof value === "object") shape[key] = Object.keys(value as Record<string, unknown>);
    else shape[key] = typeof value;
  }
  return shape;
}

function extractMessages(payload: any): any[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload.flatMap(extractMessages);
  if (payload.key || payload.messageType || payload.message) return [payload];
  const candidates = [
    payload.messages,
    payload.data?.messages,
    payload.data,
    payload.rows,
    payload.result,
    payload.response,
  ];
  for (const c of candidates) {
    if (Array.isArray(c)) return c;
  }
  return [];
}

function messageLooksLikeReceipt(msg: any): boolean {
  const m = msg?.message || msg;
  const caption =
    m?.imageMessage?.caption ||
    m?.documentMessage?.caption ||
    m?.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    msg?.caption ||
    "";
  const text = m?.conversation || m?.extendedTextMessage?.text || msg?.text || "";
  const mime = m?.documentMessage?.mimetype || msg?.mimetype || "";
  const fileName = m?.documentMessage?.fileName || msg?.fileName || "";
  const hasImage = !!m?.imageMessage || msg?.messageType === "imageMessage";
  const hasPdf = mime === "application/pdf" || String(fileName).toLowerCase().endsWith(".pdf");
  const t = `${caption} ${text}`.toLowerCase();
  return hasImage || hasPdf || /pix|comprovante|transfer[eê]ncia|pagamento|recibo|r\$\s*\d/i.test(t);
}

async function fetchRecentMessages(apiCall: (url: string, options: RequestInit) => Promise<Response>, baseUrl: string, apiKey: string, instanceName: string, hours: number) {
  const since = Date.now() - Math.max(1, hours) * 60 * 60 * 1000;
  const attempts = [
    { path: `/chat/findMessages/${encodeURIComponent(instanceName)}`, body: { where: { messageTimestamp: { gte: Math.floor(since / 1000) } }, limit: 100 } },
    { path: `/chat/findMessages/${encodeURIComponent(instanceName)}`, body: { limit: 100 } },
    { path: `/chat/findChats/${encodeURIComponent(instanceName)}`, body: { limit: 100 } },
  ];
  const details: any[] = [];
  for (const a of attempts) {
    try {
      const res = await apiCall(`${baseUrl}${a.path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: apiKey },
        body: JSON.stringify(a.body),
      });
      const text = await res.text();
      details.push({ path: a.path, status: res.status, ok: res.ok });
      if (!res.ok) continue;
      const json = text ? JSON.parse(text) : null;
      const messages = extractMessages(json).filter((m: any) => {
        const ts = Number(m?.messageTimestamp || m?.timestamp || m?.createdAt || 0);
        const ms = ts > 0 && ts < 10_000_000_000 ? ts * 1000 : ts;
        return !ms || ms >= since;
      });
      if (messages.length > 0) return { messages, details };
    } catch (e) {
      details.push({ path: a.path, ok: false, error: "Falha ao consultar a Evolution" });
    }
  }
  return { messages: [], details };
}

async function ensurePixWebhook(
  apiUrl: string,
  apiKey: string,
  instanceName: string,
  targetUrl: string,
  apiCall: (url: string, options: RequestInit) => Promise<Response>,
) {
  const base = apiUrl.replace(/\/$/, "");
  const attempts: any[] = [];
  for (const payload of webhookPayloads(targetUrl)) {
    const resp = await apiCall(`${base}/webhook/set/${encodeURIComponent(instanceName)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: apiKey },
      body: JSON.stringify(payload),
    });
    await resp.body?.cancel().catch(() => {});
    attempts.push({ ok: resp.ok, status: resp.status, shape: ("webhook" in payload) ? "nested" : "flat" });
    if (resp.ok) return { ok: true, attempts };
  }
  return { ok: false, attempts };
}

function sessionResponse(data: Record<string, unknown>, code = 200) {
  return new Response(JSON.stringify(data), {
    status: code, headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function uncertainSession(http?: number) {
  const reason = http === 401 || http === 403 ? "A Evolution recusou a autenticação."
    : http === 404 ? "A instância ou o endereço da Evolution não foi encontrado."
    : "Não foi possível confirmar a conexão com a Evolution.";
  return sessionResponse({
    success: false, status: "unknown", provider_status: http,
    error: reason + " O último estado salvo foi mantido. Confira a configuração e consulte Status novamente.",
  }, 502);
}

async function requestQrCode(
  apiCall: (url: string, options: RequestInit) => Promise<Response>,
  baseUrl: string,
  apiKey: string,
  instanceName: string,
) {
  const url = `${baseUrl}/instance/connect/${encodeURIComponent(instanceName)}`;

  const qrResp = await apiCall(url, {
    method: "GET", headers: { apikey: apiKey }, signal: AbortSignal.timeout(10000),
  });
  const text = await qrResp.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  const qrCode = qrResp.ok ? extractQrCode(data) : null;

  console.log("[whatsapp-manager] QR", { status: qrResp.status, available: !!qrCode });

  return {
    ok: qrResp.ok,
    status: qrResp.status,
    data,
    qrCode,
  };
}


async function createEvolutionInstance(
  apiCall: (url: string, options: RequestInit) => Promise<Response>,
  baseUrl: string,
  apiKey: string,
  instanceName: string,
  webhookUrl: string,
) {
  const resp = await apiCall(`${baseUrl}/instance/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: apiKey },
    body: JSON.stringify({
      instanceName,
      qrcode: true,
      integration: "WHATSAPP-BAILEYS",
      webhook: webhookUrl,
      webhookByEvents: false,
      webhookBase64: true,
      webhookEvents: PIX_WEBHOOK_EVENTS,
    }),
  });
  const text = await resp.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { ok: resp.ok, status: resp.status, data, qrCode: extractQrCode(data), body: text.slice(0, 300) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, serviceRoleKey);

    // Authenticate user
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: authErr } = await userClient.auth.getUser();
    if (authErr || !user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json();
    const { action, instance_id, instance_name, organization_id } = body;

    let authorizedOrg = organization_id;
    if (instance_id) {
      const { data: target, error: targetError } = await supabase
        .from("whatsapp_instances").select("organization_id")
        .eq("id", instance_id).maybeSingle();
      if (targetError || !target?.organization_id) {
        return new Response(JSON.stringify({ error: "Instance not found" }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (organization_id && organization_id !== target.organization_id) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      authorizedOrg = target.organization_id;
    }
    if (!authorizedOrg) {
      return new Response(JSON.stringify({ error: "organization_id required" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const orgAuth = await requireOrgAuth(req, authorizedOrg, corsHeaders);
    if (!orgAuth.ok) return orgAuth.response;

    if (!action) {
      return new Response(JSON.stringify({ error: "action is required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get global API settings
    const { data: globalSettings } = await supabase
      .from("global_settings")
      .select("key, value")
      .in("key", ["api_host", "global_api_key"]);

    const gs: Record<string, string> = {};
    (globalSettings || []).forEach((s: any) => { gs[s.key] = s.value; });

    const apiHost = gs.api_host || envEvolutionUrl();
    const globalApiKey = gs.global_api_key || envEvolutionKey();
    const webhookSecret = Deno.env.get("EVOLUTION_WEBHOOK_SECRET");
    if (!webhookSecret) {
      return new Response(JSON.stringify({ error: "Webhook secret not configured" }), {
        status: 503,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const pixWebhookUrl = `${supabaseUrl}/functions/v1/whatsapp-webhook?secret=${encodeURIComponent(webhookSecret)}`;

    if (action === "create_instance" && (!apiHost || !globalApiKey)) {
      return new Response(JSON.stringify({ 
        error: "API de WhatsApp não configurada. Vá em Configurações Globais e preencha o API Host e a Global API Key." 
      }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const baseUrl = apiHost.replace(/\/$/, "");

    async function apiCall(url: string, options: RequestInit): Promise<Response> {
      return fetch(url, { ...options, redirect: "error", signal: options.signal || AbortSignal.timeout(10000) });
    }

    // ─── CREATE INSTANCE ───
    if (action === "create_instance") {
      if (!instance_name || !organization_id) {
        return new Response(JSON.stringify({ error: "instance_name and organization_id required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Evolution identifica a sessão pelo nome no servidor, não pela organização.
      // Reutilizar o mesmo nome faria duas empresas controlarem a mesma sessão.
      const { data: conflictingInstance } = await supabase
        .from("whatsapp_instances")
        .select("id, organization_id")
        .ilike("name", instance_name)
        .neq("organization_id", organization_id)
        .limit(1)
        .maybeSingle();
      if (conflictingInstance) {
        return new Response(JSON.stringify({
          error: "Este nome de instância já está em uso. Escolha um nome exclusivo para esta empresa.",
        }), {
          status: 409,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const created = await createEvolutionInstance(apiCall, baseUrl, globalApiKey, instance_name, pixWebhookUrl);

      if (!created.ok) {
        console.error("API create error");
        if (!created.body.includes("already") && !created.body.includes("exists")) {
          return new Response(JSON.stringify({ error: `Erro ao criar instância: ${created.status}` }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }

      // Save instance in DB
      const { data: dbInstance, error: dbErr } = await supabase
        .from("whatsapp_instances")
        .insert({
          organization_id,
          name: instance_name,
          api_url: baseUrl,
          api_key: globalApiKey,
          status: "pairing",
        })
        .select()
        .single();

      if (dbErr) {
        return new Response(JSON.stringify({ error: dbErr.message }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      try {
        const wh = await ensurePixWebhook(baseUrl, globalApiKey, instance_name, pixWebhookUrl, apiCall);
        if (!wh.ok) {
          await supabase.from("system_logs").insert({
            action: "whatsapp_pix_webhook_config_failed",
            organization_id,
            details: { instance_name, attempts: wh.attempts },
          });
        }
      } catch (e) {
        console.error("PIX webhook setup failed");
        await supabase.from("system_logs").insert({
          action: "whatsapp_pix_webhook_config_error",
          organization_id,
          details: { instance_name, error: "Falha ao consultar a Evolution" },
        });
      }

      // Get QR code
      let qrCode = created.qrCode;
      if (!qrCode) {
        try {
          const qr = await requestQrCode(apiCall, baseUrl, globalApiKey, instance_name);
          qrCode = qr.qrCode;
        } catch (e) {
          console.error("QR fetch error");
        }
      }

      return new Response(JSON.stringify({
        success: true,
        instance_id: dbInstance.id,
        instance_name,
        qr_code: qrCode,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }


    // Mesmo para clientes antigos, recuperar uma sessão nunca significa excluir o vínculo.
    const recover = action === "reset_session" || action === "restart_connection";
    if (action === "get_qr" || action === "check_status" || recover) {
      if (!instance_id) {
        return new Response(JSON.stringify({ error: "instance_id required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: inst } = await supabase
        .from("whatsapp_instances")
        .select("*")
        .eq("id", instance_id)
        .single();

      if (!inst) {
        return new Response(JSON.stringify({ error: "Instance not found" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const instApiUrl = resolveApiUrl(inst.api_url, apiHost);
      const instApiKey = inst.api_key || globalApiKey;

      const check = () => checkSession(instApiUrl, instApiKey, inst.name);
      const initial = await check();
      if (initial.ok === false) return uncertainSession(initial.http);
      let state = initial.state;
      let mappedStatus = initial.status;

      if (action !== "check_status" && initial.status !== "connected") {
        const name = encodeURIComponent(inst.name);
        // No contrato da Evolution 2.4.0, uma sessão fechada usa /connect.
        // Reiniciar só é permitido em um pedido explícito e com estado conhecido.
        if (recover && initial.status === "pairing") {
          const restart = await apiCall(`${instApiUrl}/instance/restart/${name}`, {
            method: "POST", headers: { apikey: instApiKey }, signal: AbortSignal.timeout(10000),
          }).catch(() => null);
          if (!restart) return uncertainSession();
          await restart.body?.cancel().catch(() => {});
          if (!restart.ok) return uncertainSession(restart.status);
        } else {
          const qr = await requestQrCode(apiCall, instApiUrl, instApiKey, inst.name).catch(() => null);
          if (!qr) return uncertainSession();
          if (!qr.ok || qr.data?.error) return uncertainSession(qr.status);
          if (isOpen(readState(qr.data))) {
            state = "open";
            mappedStatus = "connected";
          } else if (qr.qrCode && !recover) {
            // A Evolution pode devolver QR durante a retomada do vínculo salvo.
            await new Promise(resolve => setTimeout(resolve, 2500));
            const observed = await check();
            if (!observed.ok) return uncertainSession(observed.http);
            if (observed.status === "connected") {
              state = observed.state;
              mappedStatus = "connected";
            } else {
              const { error } = await supabase.from("whatsapp_instances")
                .update({ status: "pairing", recovery_after: null, recovery_attempts: 0 }).eq("id", instance_id).eq("updated_at", inst.updated_at);
              if (error) return sessionResponse({ error: "Falha ao registrar o pareamento." }, 503);
              return sessionResponse({
                success: true, qr_code: qr.qrCode, instance_name: inst.name,
                status: "pairing", pairing_code: qr.data?.pairingCode || null,
              });
            }
          }
        }

        // Uma sessão pode se recuperar entre a primeira consulta e a resposta sem QR.
        if (mappedStatus !== "connected") {
          for (let attempt = 0; attempt < (recover ? 4 : 1); attempt++) {
            if (recover) await new Promise((resolve) => setTimeout(resolve, 1200));
            const observed = await check();
            if (observed.ok === false) return uncertainSession(observed.http);
            if (observed.status === "connected") {
              state = observed.state;
              mappedStatus = "connected";
              break;
            }
          }
          if (mappedStatus !== "connected") {
            return sessionResponse({
              success: false, status: "pending",
              error: "Conexão ainda não confirmada. Consulte Status em instantes. O FuneCob não solicitou o encerramento da sessão.",
            }, 503);
          }
        }
      }

      // Keep only one authoritative connection for the same routing slot.
      // Main instances compete only with other main instances; collector
      // instances compete only with the same collector, preserving multi-instance routing.
      if (mappedStatus === "connected") {
        let staleQuery = supabase
          .from("whatsapp_instances")
          .update({ status: "disconnected", recovery_after: null, recovery_attempts: 0 })
          .eq("organization_id", inst.organization_id)
          .eq("status", "connected")
          .neq("id", instance_id);
        staleQuery = inst.collector_id
          ? staleQuery.eq("collector_id", inst.collector_id)
          : staleQuery.is("collector_id", null);
        await staleQuery;
      }

      const pendingRecovery = mappedStatus !== "connected" && (inst.status === "connected" || inst.recovery_after);
      const { data: saved, error: saveError } = await supabase
        .from("whatsapp_instances")
        .update({
          status: mappedStatus, updated_at: new Date().toISOString(),
          recovery_after: pendingRecovery ? inst.recovery_after || new Date().toISOString() : null,
          recovery_attempts: pendingRecovery ? inst.recovery_attempts || 0 : 0,
        })
        .eq("id", instance_id).eq("organization_id", authorizedOrg).eq("updated_at", inst.updated_at).select("id");
      if (!saveError && !saved?.length) return sessionResponse({ error: "O estado mudou. Consulte Status novamente." }, 409);
      if (saveError) return sessionResponse({ error: "Não foi possível salvar o estado da conexão." }, 503);
      if (recover && initial.status !== "connected") {
        await supabase.from("system_logs").insert({
          action: "whatsapp_connection_restarted", organization_id: inst.organization_id,
          details: { instance_name: inst.name, final_state: state },
        });
      }

      // Connected instances must always point to the PIX OCR webhook. This
      // self-heals older instances that were created before the webhook fix.
      if (action === "check_status" && mappedStatus === "connected") {
        try {
          const wh = await ensurePixWebhook(instApiUrl, instApiKey, inst.name, pixWebhookUrl, apiCall);
          if (!wh.ok) {
            await supabase.from("system_logs").insert({
              action: "whatsapp_pix_webhook_config_failed",
              organization_id: inst.organization_id,
              details: { instance_name: inst.name, attempts: wh.attempts },
            });
          }
        } catch (e) {
          console.error("PIX webhook self-heal failed");
          await supabase.from("system_logs").insert({
            action: "whatsapp_pix_webhook_config_error",
            organization_id: inst.organization_id,
            details: { instance_name: inst.name, error: "Falha ao consultar a Evolution" },
          });
        }
      }

      return new Response(JSON.stringify({
        success: true, status: mappedStatus, raw_state: state, instance_name: inst.name,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ─── DELIVERY DIAGNOSTIC ───
    if (action === "diagnose_delivery") {
      if (!instance_id) {
        return new Response(JSON.stringify({ error: "instance_id required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: inst } = await supabase
        .from("whatsapp_instances")
        .select("*")
        .eq("id", instance_id)
        .single();

      if (!inst) {
        return new Response(JSON.stringify({ error: "Instance not found" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const instApiUrl = resolveApiUrl(inst.api_url, apiHost);
      const instApiKey = inst.api_key || globalApiKey;
      const checks: Record<string, unknown> = {};

      for (const check of [
        { name: "connection", method: "GET", path: `/instance/connectionState/${encodeURIComponent(inst.name)}` },
        { name: "instance", method: "GET", path: `/instance/fetchInstances?instanceName=${encodeURIComponent(inst.name)}` },
        { name: "recent_messages", method: "POST", path: `/chat/findMessages/${encodeURIComponent(inst.name)}`, body: { limit: 20 } },
      ]) {
        try {
          const response = await apiCall(`${instApiUrl}${check.path}`, {
            method: check.method,
            headers: { "Content-Type": "application/json", apikey: instApiKey },
            body: check.body ? JSON.stringify(check.body) : undefined,
          });
          const text = await response.text();
          let payload: any = null;
          try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }

          if (check.name === "recent_messages") {
            const messages = extractMessages(payload).slice(0, 20).map((message: any) => ({
              id: message?.key?.id || message?.messageId || message?.id || null,
              from_me: message?.key?.fromMe ?? null,
              status: message?.status || message?.messageStatus || message?.deliveryStatus || null,
              timestamp: message?.messageTimestamp || message?.timestamp || message?.createdAt || null,
            }));
            checks[check.name] = { ok: response.ok, status: response.status, messages };
          } else {
            checks[check.name] = { ok: response.ok, status: response.status, payload };
          }
        } catch (error) {
          checks[check.name] = { ok: false, error: "Falha ao consultar a Evolution" };
        }
      }

      return new Response(JSON.stringify({ success: true, instance_name: inst.name, checks }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ─── RECOVER MISSED PIX RECEIPTS ───
    if (action === "recover_pix_receipts") {
      const hours = Number(body.hours || 24);
      const targetInstances = instance_id
        ? (await supabase.from("whatsapp_instances").select("*").eq("id", instance_id)).data || []
        : (await supabase.from("whatsapp_instances").select("*").eq("organization_id", organization_id)).data || [];

      const results: any[] = [];
      for (const inst of targetInstances || []) {
        const instApiUrl = resolveApiUrl(inst.api_url, apiHost);
        const instApiKey = inst.api_key || globalApiKey;
        const wh = await ensurePixWebhook(instApiUrl, instApiKey, inst.name, pixWebhookUrl, apiCall);
        const { messages, details } = await fetchRecentMessages(apiCall, instApiUrl.replace(/\/$/, ""), instApiKey, inst.name, hours);
        let forwarded = 0;
        let skippedExisting = 0;
        let candidates = 0;
        for (const msg of messages) {
          if (!messageLooksLikeReceipt(msg)) continue;
          candidates++;
          const key = msg.key || msg.message?.key || {};
          const id = key.id || msg.messageId || msg.id || null;
          if (id) {
            const { data: existing } = await supabase
              .from("auto_settlement_events")
              .select("id, status")
              .eq("organization_id", inst.organization_id)
              .eq("whatsapp_message_id", id)
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();
            if (existing?.id && !body.force_reprocess) { skippedExisting++; continue; }
          }

          const payload = { event: "messages.upsert", instance: inst.name, data: msg, force_reprocess: !!body.force_reprocess };
          const res = await fetch(`${supabaseUrl}/functions/v1/whatsapp-webhook`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceRoleKey}` },
            body: JSON.stringify(payload),
          });
          forwarded += res.ok ? 1 : 0;
        }
        await supabase.from("system_logs").insert({
          action: "whatsapp_pix_receipt_recovery",
          organization_id: inst.organization_id,
          details: { instance_name: inst.name, hours, webhook: wh, fetched: messages.length, candidates, forwarded, skippedExisting, fetch_attempts: details },
        });
        results.push({ instance: inst.name, webhook_ok: wh.ok, fetched: messages.length, candidates, forwarded, skippedExisting, fetch_attempts: details });
      }

      return new Response(JSON.stringify({ success: true, hours, results }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ─── DISCONNECT ───
    if (action === "disconnect") {
      if (!instance_id) {
        return new Response(JSON.stringify({ error: "instance_id required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: inst } = await supabase
        .from("whatsapp_instances")
        .select("*")
        .eq("id", instance_id)
        .single();

      if (!inst) {
        return new Response(JSON.stringify({ error: "Instance not found" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const instApiUrl = resolveApiUrl(inst.api_url, apiHost);
      const instApiKey = inst.api_key || globalApiKey;

      const logout = await apiCall(`${instApiUrl}/instance/logout/${encodeURIComponent(inst.name)}`, {
        method: "DELETE", headers: { apikey: instApiKey },
      }).catch(() => null);
      await logout?.body?.cancel().catch(() => {});
      if (!logout?.ok) return uncertainSession(logout?.status);
      const { error } = await supabase.from("whatsapp_instances").update({
        status: "disconnected", recovery_after: null, recovery_attempts: 0, updated_at: new Date().toISOString(),
      }).eq("id", instance_id).eq("organization_id", authorizedOrg);
      if (error) return sessionResponse({ error: "Não foi possível atualizar o estado salvo." }, 503);

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: "Invalid action" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("WhatsApp manager error");
    return new Response(JSON.stringify({
      error: "Não foi possível concluir a operação de WhatsApp.",
    }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
