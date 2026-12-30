export type SessionStatus = "connected" | "pairing" | "disconnected";
export type SessionCheck =
  | { ok: true; state: string; status: SessionStatus }
  | { ok: false; http?: number };

export function readState(payload: any): string {
  const value = payload?.instance?.state ?? payload?.state;
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isOpen(state: string): boolean {
  return state === "open" || state === "connected";
}

// Uma falha ao consultar a API não confirma a perda do vínculo.
export async function checkSession(base: string, key: string, name: string): Promise<SessionCheck> {
  try {
    const res = await fetch(`${base}/instance/connectionState/${encodeURIComponent(name)}`, {
      method: "GET", redirect: "error", headers: { apikey: key }, signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, http: res.status };
    }
    const state = readState(await res.json());
    if (isOpen(state)) return { ok: true, state, status: "connected" };
    if (["connecting", "qrcode", "pairing"].includes(state)) {
      return { ok: true, state, status: "pairing" };
    }
    if (["close", "closed", "disconnected"].includes(state)) {
      return { ok: true, state, status: "disconnected" };
    }
    return { ok: false, http: res.status };
  } catch {
    return { ok: false };
  }
}


// Só tente reabrir sessões previamente ativas. Não leia nem armazene o QR
// da tentativa automática. A primeira resposta pode preceder a abertura.
export async function resumeSession(base: string, key: string, name: string): Promise<SessionCheck> {
  try {
    const response = await fetch(`${base}/instance/connect/${encodeURIComponent(name)}`, {
      method: "GET", redirect: "error", headers: { apikey: key }, signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) return { ok: false, http: response.status };
    for (let i = 0; i < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 2200));
      const observed = await checkSession(base, key, name);
      if (!observed.ok || observed.status === "connected" || i === 1) return observed;
    }
  } catch {
    // Sem resposta, preserve o último estado salvo.
  }
  return { ok: false };
}

export const RECOVERY_MINUTES = [2, 5, 15];
export function shouldResume(current: SessionCheck, instance: {
  status: string; recovery_attempts: number; recovery_after: string | null;
}, now: number): boolean {
  return current.ok && current.status === "disconnected" &&
    (instance.status === "connected" || Boolean(instance.recovery_after)) &&
    instance.recovery_attempts < RECOVERY_MINUTES.length &&
    (!instance.recovery_after || Date.parse(instance.recovery_after) <= now);
}

export function isSessionError(body: string): boolean {
  return /connection clos(?:ed|e)\b|not connected|connection lost|socket closed|no connection|not connection|session closed/i.test(body);
}

export function nextWindow(now: number, start: string, end: string): string | null {
  const minute = (time: string) => {
    const [h, m] = time.split(":").map(Number);
    return h * 60 + m;
  };
  const first = minute(start), last = minute(end);
  const local = new Date(now - 3 * 3600000);
  const current = local.getUTCHours() * 60 + local.getUTCMinutes();
  const inside = first < last ? current >= first && current < last : current >= first || current < last;
  if (inside) return null;
  local.setUTCHours(0, first + (current >= first ? 1440 : 0), 0, 0);
  return new Date(local.getTime() + 3 * 3600000).toISOString();
}

export function retryCount(error: string | null): number {
  return Number(error?.match(/\[retry:(\d+)\]/)?.[1] || "0");
}

/** Respostas anteriores sem confirmação de aceite exigem conferência.
 * Uma recusa explícita de sessão fechada no fallback não iniciou o envio. */
export function needsReview(message: string | null): boolean {
  if (!message) return false;
  if (/sem confirma|timed?\s*out|timeout|network error|fetch failed|sem identificador/i.test(message)) return true;
  return /baixa-manual fallback/i.test(message) && !isSessionError(message);
}
