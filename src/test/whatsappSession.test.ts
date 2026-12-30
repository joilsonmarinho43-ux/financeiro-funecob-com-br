import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { checkSession, resumeSession, shouldResume, isSessionError, needsReview, nextWindow, retryCount } from "../../supabase/functions/_shared/whatsappSession";

// O ambiente jsdom dos testes de UI não expõe AbortSignal.timeout do Deno.
beforeEach(() => {
  vi.stubGlobal("AbortSignal", { timeout: () => new AbortController().signal });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const base = "https://provider.invalid";
const saved = { status: "connected", recovery_attempts: 0, recovery_after: null };
const closed = { ok: true, state: "close", status: "disconnected" } as const;

describe("Sessão do WhatsApp", () => {
  it.each([400, 401, 403, 404, 500, 503])("mantém estado desconhecido em HTTP %i", async http => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: http })));
    const result = await checkSession(base, "fake", "Teste");
    expect(result).toEqual({ ok: false, http });
    expect(shouldResume(result, saved, 0)).toBe(false);
  });

  it("consulta o estado real depois de um QR transitório sem pedir logout", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ base64: "sintetico" }))
      .mockResolvedValueOnce(Response.json({ instance: { state: "connecting" } }))
      .mockResolvedValueOnce(Response.json({ instance: { state: "open" } }));
    vi.stubGlobal("fetch", fetch);
    const result = resumeSession(base, "fake", "Teste");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ ok: true, status: "connected" });
    expect(fetch.mock.calls.map(([url, opt]) => [url.split("/").at(-2), opt.method]))
      .toEqual([["connect", "GET"], ["connectionState", "GET"], ["connectionState", "GET"]]);
  });

  it("respeita desligamento deliberado, limite de tentativas e intervalo", () => {
    expect(shouldResume(closed, saved, 0)).toBe(true);
    expect(shouldResume(closed, { ...saved, status: "disconnected" }, 0)).toBe(false);
    expect(shouldResume(closed, { ...saved, recovery_attempts: 3 }, 0)).toBe(false);
    const pending = { ...saved, status: "disconnected", recovery_after: new Date(1000).toISOString() };
    expect(shouldResume(closed, pending, 900)).toBe(false);
    expect(shouldResume(closed, pending, 1001)).toBe(true);
  });

  it("não tenta recuperar um vínculo aberto ou em pareamento", () => {
    for (const status of ["connected", "pairing"] as const) {
      expect(shouldResume({ ...closed, status }, saved, 0)).toBe(false);
    }
  });
});

describe("Fila de WhatsApp", () => {
  it("distingue rejeição de sessão de falha de destinatário", () => {
    expect(isSessionError('{"message":"Connection Closed"}')).toBe(true);
    expect(isSessionError("destinatário não confirmado")).toBe(false);
    expect(retryCount("[retry:2] Aguardando WhatsApp")).toBe(2);
    expect(retryCount(null)).toBe(0);
  });
  it("preserva resultados ambíguos para conferência", () => {
    expect(needsReview("baixa-manual fallback: timeout")).toBe(true);
    expect(needsReview("API 200 sem confirmação")).toBe(true);
    expect(needsReview("baixa-manual fallback: Connection Closed")).toBe(false);
    expect(needsReview("Falha ao verificar destinatário WhatsApp (HTTP 400)")).toBe(false);
  });
  it("agenda pelo horário local do Pará, inclusive após 21h e com minutos", () => {
    const at = (value: string) => Date.parse("2026-12-30T" + value + ":00-03:00");
    expect(nextWindow(at("07:10"), "08:30", "18:00")).toBe(new Date(at("08:30")).toISOString());
    expect(nextWindow(at("08:30"), "08:30", "18:00")).toBeNull();
    expect(nextWindow(at("22:05"), "08:30", "18:00")).toBe("2026-12-31T11:30:00.000Z");
    expect(nextWindow(at("22:05"), "21:30", "02:00")).toBeNull();
    expect(nextWindow(at("01:05"), "21:30", "02:00")).toBeNull();
  });
});
