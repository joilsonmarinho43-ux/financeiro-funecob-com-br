import type { Tables } from "@/integrations/supabase/types";

type Client = Tables<"clients">;
type Draft = Record<"name" | "email" | "phone" | "document" | "address" | "client_code" | "status", string>;
type Invoice = Pick<Tables<"invoices">, "id" | "updated_at" | "due_date" | "plan_id">;
type NextBilling = Pick<Client, "next_due_date" | "next_plan_id">;
type ActivePlan = Pick<Tables<"plans">, "id" | "name" | "price">;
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
  invoice: Invoice | null | undefined, date: string | undefined, plan: string | undefined,
  plans: Pick<Tables<"plans">, "id" | "price">[], client?: NextBilling,
): Patch {
  // undefined means the request has not succeeded. Only an explicit null means no bill.
  if (invoice === undefined) {
    if (date !== undefined || plan !== undefined) throw new Error("Confira a consulta da próxima fatura.");
    return {};
  }
  if (invoice === null) {
    const oldPlan = client?.next_plan_id ?? null;
    const oldDate = client?.next_due_date ?? null;
    const planId = plan === undefined ? oldPlan : plan || null;
    const dueDate = date === undefined ? oldDate : date || null;
    if (planId === oldPlan && dueDate === oldDate) return {};
    const draft: Patch = { target: "client", plan_id: planId, due_date: dueDate };
    if (planId && planId !== oldPlan) {
      const selected = plans.find(p => p.id === planId);
      if (!selected) throw new Error("Confira o plano selecionado.");
      draft.price = Number(selected.price);
    }
    return draft;
  }
  if (date === "") throw new Error("Informe o vencimento da fatura em aberto.");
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

// Do not silently use an old price if a saved plan is no longer available.
export function nextBillingDraft(client: NextBilling, plans: ActivePlan[]) {
  if (!client.next_due_date && !client.next_plan_id) return null;
  const plan = plans.find(p => p.id === client.next_plan_id);
  if (client.next_plan_id && !plan) throw new Error("Plano indisponível. Confira o plano do cliente antes de gerar a fatura.");
  return {
    plan_id: plan?.id ?? null,
    amount: plan ? Number(plan.price) : null,
    description: plan ? plan.name + " - Mensalidade" : "Mensalidade",
    due_date: client.next_due_date || null,
  };
}

export function confirmedClient(row: unknown, original: Client, changes: Patch, bill: Patch = {}) {
  const client = row as Client | null;
  if (!client || client.id !== original.id || client.organization_id !== original.organization_id ||
      (bill.target === "client" && (client.next_due_date !== bill.due_date || client.next_plan_id !== bill.plan_id)) ||
      !client.updated_at || !Object.entries(changes).every(([key, value]) => client[key as keyof Client] === value)) {
    throw new Error("O sistema não confirmou a gravação. Confira o cadastro antes de tentar novamente.");
  }
  return client;
}
