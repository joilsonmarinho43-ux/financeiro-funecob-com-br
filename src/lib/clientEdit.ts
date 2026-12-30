import type { Tables } from "@/integrations/supabase/types";

type Client = Tables<"clients">;
type Draft = Record<"name" | "email" | "phone" | "document" | "address" | "client_code" | "status", string>;
type Invoice = Pick<Tables<"invoices">, "id" | "updated_at" | "due_date" | "plan_id">;
type Patch = Record<string, string | number | null>;

// Opening the form must not rewrite legacy formatting or clear unrelated fields.
export function clientChanges(original: Client, draft: Draft, collectorId?: string): Patch {
  const changes: Patch = {};
  for (const key of ["name", "email", "phone", "document", "address", "client_code", "status"] as const) {
    if (draft[key] === (original[key] ?? "")) continue;
    const value = key === "phone" || key === "document"
      ? draft[key].replace(/\D/g, "") : draft[key].trim();
    if ((value || null) !== original[key]) changes[key] = value || null;
  }
  if (collectorId !== undefined && (collectorId || null) !== original.collector_id) {
    changes.collector_id = collectorId || null;
  }
  return changes;
}

export function invoiceChanges(
  invoice: Invoice | null | undefined, date: string, plan: string | undefined,
  plans: Pick<Tables<"plans">, "id" | "price">[],
): Patch {
  if (!invoice) {
    if (date || plan !== undefined) throw new Error("Reabra o cliente para conferir a fatura.");
    return {};
  }
  const changes: Patch = {};
  if (date && date !== invoice.due_date) changes.due_date = date;
  if (plan !== undefined && (plan || null) !== invoice.plan_id) {
    changes.plan_id = plan || null;
    if (plan) {
      const selected = plans.find((p) => p.id === plan);
      if (!selected) throw new Error("Confira o plano selecionado.");
      changes.price = Number(selected.price);
    }
  }
  return Object.keys(changes).length ? { ...changes, id: invoice.id, updated_at: invoice.updated_at } : {};
}

export function confirmedClient(row: unknown, original: Client, changes: Patch) {
  const client = row as Client | null;
  if (!client || client.id !== original.id || client.organization_id !== original.organization_id ||
      !client.updated_at || !Object.entries(changes).every(([key, value]) => client[key as keyof Client] === value)) {
    throw new Error("O sistema não confirmou a gravação. Confira o cadastro antes de tentar novamente.");
  }
  return client;
}
