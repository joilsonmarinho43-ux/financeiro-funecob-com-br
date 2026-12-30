import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import Clients from "@/pages/Clients";
import Settings from "@/pages/Settings";
import { invoiceChanges, nextBillingDraft } from "@/lib/clientEdit";
import * as photos from "@/lib/messageImage";
import { readMessagePhoto, uploadMessagePhoto, verifyOrganization } from "@/lib/messageImage";

const { from, rpc, toast, bucket, org, photo } = vi.hoisted(() => ({
  from: vi.fn(), rpc: vi.fn(), toast: vi.fn(),
  bucket: { upload: vi.fn(), download: vi.fn(), getPublicUrl: vi.fn(), list: vi.fn() },
  org: { id: "company", updated_at: "2026-01-01", name: "Empresa", niche: "funeraria", logo_url: "logo.png",
    message_image_url: null, message_image_enabled: false },
  photo: "https://example.invalid/storage/v1/object/public/logos/company/message-a.jpg",
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from, rpc, storage: { from: () => bucket } } }));
vi.mock("@/hooks/useOrganization", () => ({ useOrganization: () => ({ organizationId: org.id, organization: { ...org } }) }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "person" } }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/components/AppLayout", () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/lib/auditLog", () => ({ auditLog: vi.fn() }));

const initial = { id: "one", name: "Exemplo", status: "ativo", organization_id: "company", created_at: "2025-01-01",
  updated_at: "2026-01-01", phone: "+55 (11) 90000-0000", address: "Rua A", collector_id: null };
const invoice = { id: "bill", amount: 18, updated_at: "2026-01-01", due_date: "2030-02-01", plan_id: "plan", status: "aberto" };
const bytes = new Uint8Array([255,216,255,0]).buffer;
const update = vi.fn();
const eq = vi.fn();
let client = { ...initial };
let openInvoice: typeof invoice | null = invoice;
const savedPlan = { id: "silver", name: "Prata", price: 38 };
function wrapper(children: React.ReactNode) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={cache}>
    <MemoryRouter initialEntries={[{ pathname: "/clientes", state: { editClientId: initial.id } }]}>{children}</MemoryRouter>
  </QueryClientProvider>;
}
beforeEach(() => {
  vi.clearAllMocks();
  openInvoice = invoice;
  client = { ...initial };
  bucket.getPublicUrl.mockImplementation((path: string) => ({ data: { publicUrl: "https://example.invalid/storage/v1/object/public/logos/" + path } }));
  bucket.download.mockResolvedValue({ data: { size: 4, arrayBuffer: async () => bytes } });
  bucket.upload.mockResolvedValue({ error: null });
  bucket.list.mockResolvedValue({ data: [{ name: "logo-b.png" }, { name: "message-a.jpg" }] });
  from.mockImplementation((table: string) => {
    let patch: object = {};
    const q = {
      select: () => q, order: () => q, limit: () => q, is: () => q,
      eq: (...args: unknown[]) => { eq(...args); return q; },
      update: (value: object) => { update(value); patch = value; return q; },
      maybeSingle: async () => ({ data: table === "invoices" ? openInvoice : table === "organizations" ? { ...org, ...patch } : null }),
      then: (done: (v: unknown) => void) => done({ data: table === "clients" ? [client] : table === "plans" ? [savedPlan] : [] }),
    };
    return q;
  });
  rpc.mockImplementation(async (name, args) => {
    if (name === "has_role") return { data: false };
    const bill = args.p_invoice;
    client = { ...client, ...args.p_patch, ...(bill.target === "client" ?
      { next_due_date: bill.due_date, next_plan_id: bill.plan_id } : {}) };
    return { data: client };
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("customer editor", () => {
  it("opens the requested record, saves only the edit and refreshes the list", async () => {
    render(wrapper(<Clients />));
    const input = await screen.findByDisplayValue(initial.name);
    await screen.findByDisplayValue(invoice.due_date);
    expect(eq).toHaveBeenCalledWith("status", "aberto");
    fireEvent.change(input, { target: { value: "Exemplo novo" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("save_client_edit", {
      p_org: org.id, p_client: initial.id, p_version: initial.updated_at, p_patch: { name: "Exemplo novo" }, p_invoice: {},
    }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getAllByText("Exemplo novo").length).toBeGreaterThan(0);
    expect(client.phone).toBe(initial.phone);
  });
  it("only unlinks the plan when Sem plano is explicitly chosen", async () => {
    render(wrapper(<Clients />));
    await screen.findByDisplayValue(invoice.due_date);
    const select = screen.getByLabelText("Plano");
    expect(select).toHaveValue(invoice.plan_id);
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("save_client_edit", expect.objectContaining({
      p_patch: {}, p_invoice: { id: invoice.id, updated_at: invoice.updated_at, plan_id: null },
    })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("edits and reopens plan and date without a bill, with no charge or message", async () => {
    openInvoice = null;
    const view = render(wrapper(<Clients />));
    await screen.findByText(/Sem fatura em aberto/);
    const plan = screen.getByLabelText("Plano");
    const date = screen.getByLabelText("Próximo Vencimento");
    expect(plan).toBeEnabled();
    expect(date).toBeEnabled();
    fireEvent.change(plan, { target: { value: "silver" } });
    fireEvent.change(date, { target: { value: "2030-05-10" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rpc).toHaveBeenCalledWith("save_client_edit", expect.objectContaining({
      p_patch: {}, p_invoice: { target: "client", plan_id: "silver", due_date: "2030-05-10", price: 38 },
    }));
    expect(update).not.toHaveBeenCalled();
    view.unmount();
    render(wrapper(<Clients />));
    await screen.findByText(/Sem fatura em aberto/);
    expect(screen.getByLabelText("Plano")).toHaveValue("silver");
    expect(screen.getByLabelText("Próximo Vencimento")).toHaveValue("2030-05-10");
  });
  it("allows editing a single field and clearing a saved draft without changing another field", () => {
    const client = { next_plan_id: "silver", next_due_date: "2030-02-25" };
    expect(invoiceChanges(null, "2030-03-10", undefined, [], client)).toEqual({
      target: "client", plan_id: "silver", due_date: "2030-03-10",
    });
    expect(invoiceChanges(null, undefined, "", [], client)).toMatchObject({ plan_id: null, due_date: client.next_due_date });
    expect(invoiceChanges(null, "", undefined, [], client)).toMatchObject({ plan_id: "silver", due_date: null });
    expect(invoiceChanges(null, undefined, undefined, [], client)).toEqual({});
    expect(() => invoiceChanges(undefined, "2030-02-11", undefined, [])).toThrow();
    expect(() => nextBillingDraft(client, [])).toThrow();
    expect(nextBillingDraft(client, [savedPlan])).toMatchObject({
      amount: 38, plan_id: "silver", due_date: "2030-02-25",
    });
  });
  it("keeps the draft open when no row was updated", async () => {
    rpc.mockImplementation(async name => ({ data: name === "has_role" ? false : null }));
    render(wrapper(<Clients />));
    const input = await screen.findByDisplayValue(initial.name);
    fireEvent.change(input, { target: { value: "Nome pendente" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "destructive" })));
    expect(screen.getByDisplayValue("Nome pendente")).toBeVisible();
  });
  it("never clears an unedited plan or invents an invoice", () => {
    expect(invoiceChanges(null, undefined, undefined, [])).toEqual({});
    expect(() => invoiceChanges(invoice, "", undefined, [])).toThrow("Informe o vencimento");
    expect(invoiceChanges(invoice, undefined, undefined, [])).toEqual({});
    expect(invoiceChanges(invoice, "2030-03-01", undefined, [])).toEqual({ id: "bill", updated_at: invoice.updated_at, due_date: "2030-03-01" });
    expect(invoiceChanges(invoice, undefined, "", [])).toMatchObject({ plan_id: null });
    expect(invoiceChanges(invoice, undefined, "new", [{ id: "new", price: 20 }])).toMatchObject({ plan_id: "new", price: 20 });
  });
});

describe("WhatsApp photo", () => {
  it.each(["Salvar imagem do WhatsApp", "Salvar Configurações"])("saves only the recovered photo via %s", async button => {
    render(wrapper(<Settings />));
    fireEvent.click(screen.getByText("Recuperar última foto"));
    expect(await screen.findByAltText("Foto do WhatsApp")).toHaveAttribute("src", photo);
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(button));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ message_image_url: photo, message_image_enabled: true }));
    expect(bucket.download).toHaveBeenCalledWith("company/message-a.jpg");
    expect(eq).toHaveBeenCalledWith("id", org.id);
    await waitFor(() => expect(screen.queryByText(/Alteração pendente/)).toBeNull());
    expect(screen.getByAltText("Logo")).toHaveAttribute("src", org.logo_url);
  });
  it("keeps a newly selected photo across a refresh and saves the verified URL", async () => {
    class TestURL extends URL {
      static createObjectURL = vi.fn(() => "blob:local");
      static revokeObjectURL = vi.fn();
    }
    vi.stubGlobal("URL", TestURL);
    const file = new File([bytes], "photo.jpg", { type: "image/jpeg" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => bytes });
    vi.spyOn(photos, "prepareMessagePhoto").mockResolvedValue(file);
    const { rerender } = render(wrapper(<Settings />));
    const input = screen.getByLabelText("Foto para mensagens");
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByAltText("Foto do WhatsApp")).toHaveAttribute("src", "blob:local");
    rerender(wrapper(<Settings />));
    expect(screen.getByAltText("Foto do WhatsApp")).toHaveAttribute("src", "blob:local");
    fireEvent.click(screen.getByText("Salvar Configurações"));
    await waitFor(() => expect(update).toHaveBeenCalledWith({
      message_image_enabled: true, message_image_url: expect.stringContaining("/company/message-"),
    }));
    expect(bucket.upload).toHaveBeenCalledTimes(1);
    expect(bucket.download).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText(/Alteração pendente/)).toBeNull());
    expect(screen.getByAltText("Logo")).toHaveAttribute("src", org.logo_url);
  });
  it("checks uploaded bytes and rejects corrupt files and mixed tenants", async () => {
    const file = { size: 4, type: "image/jpeg", arrayBuffer: async () => bytes } as File;
    const store = bucket as unknown as Parameters<typeof readMessagePhoto>[0];
    expect(await uploadMessagePhoto(store, org.id, file)).toContain("/company/message-");
    expect(bucket.upload).toHaveBeenCalledWith(expect.stringMatching(/^company\/message-.*\.jpg$/), bytes, { upsert: false, contentType: "image/jpeg" });
    await expect(readMessagePhoto(store, org.id, "../other/message-a.jpg")).rejects.toThrow();
    await expect(readMessagePhoto(store, org.id, "message-a.jpg", new ArrayBuffer(4))).rejects.toThrow();
    expect(() => verifyOrganization(null, org.id, {})).toThrow();
    expect(() => verifyOrganization(org as never, org.id, { message_image_url: photo })).toThrow();
  });
});
