-- A draft is not an invoice. Only the normal, separate issue action can bill it.
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS next_plan_id uuid,
  ADD COLUMN IF NOT EXISTS next_due_date date;

-- Even a direct API write must not associate a client with another tenant's plan.
CREATE UNIQUE INDEX IF NOT EXISTS plans_org_id_pair ON public.plans (organization_id, id);
DO $ddl$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='public.clients'::regclass AND conname='clients_next_plan_fkey') THEN
    ALTER TABLE public.clients ADD CONSTRAINT clients_next_plan_fkey
      FOREIGN KEY (organization_id, next_plan_id) REFERENCES public.plans (organization_id, id)
      ON DELETE SET NULL (next_plan_id);
  END IF;
END;
$ddl$;

-- Clear a draft only after an invoice with the chosen details was actually issued.
-- The trigger neither creates invoices nor updates paid or outstanding amounts.
CREATE OR REPLACE FUNCTION public.consume_client_billing_draft()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  UPDATE public.clients SET next_due_date=NULL, next_plan_id=NULL, updated_at=clock_timestamp()
    WHERE id=NEW.client_id AND organization_id=NEW.organization_id
      AND (next_due_date IS NOT NULL OR next_plan_id IS NOT NULL)
      AND (next_due_date IS NULL OR next_due_date=NEW.due_date)
      AND (next_plan_id IS NULL OR next_plan_id=NEW.plan_id);
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.consume_client_billing_draft() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS consume_client_billing_draft ON public.invoices;
CREATE TRIGGER consume_client_billing_draft AFTER INSERT ON public.invoices FOR EACH ROW
  WHEN (NEW.status='aberto' AND NEW.paid_date IS NULL)
  EXECUTE FUNCTION public.consume_client_billing_draft();

-- The form edits one client and, optionally, the first unpaid invoice.
-- Keep both changes in one transaction and enforce the caller's normal RLS.
CREATE OR REPLACE FUNCTION public.save_client_edit(
  p_org uuid, p_client uuid, p_version timestamptz, p_patch jsonb, p_invoice jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  c public.clients%ROWTYPE;
  i public.invoices%ROWTYPE;
  plan public.plans%ROWTYPE;
  new_date date;
  new_plan uuid;
  new_amount numeric;
  new_description text;
BEGIN
  IF auth.uid() IS NULL OR p_org IS NULL OR p_org IS DISTINCT FROM public.get_user_organization_id(auth.uid()) THEN
    RAISE EXCEPTION 'A empresa mudou. Reabra o cadastro.' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_patch) IS DISTINCT FROM 'object' OR jsonb_typeof(p_invoice) IS DISTINCT FROM 'object'
    OR (p_patch - ARRAY['name','email','phone','document','address','client_code','status','collector_id']) <> '{}'
    OR (p_invoice - ARRAY['target','id','updated_at','due_date','plan_id','price']) <> '{}' THEN
    RAISE EXCEPTION 'Dados de edição inválidos.';
  END IF;

  SELECT * INTO c FROM public.clients
    WHERE id=p_client AND organization_id=p_org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cliente não encontrado ou sem permissão para editar.' USING ERRCODE = '42501';
  END IF;
  IF p_version IS NULL OR c.updated_at IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'Este cadastro mudou. Reabra o cliente antes de salvar.';
  END IF;

  IF p_patch ? 'collector_id' AND (public.has_role(auth.uid(), 'admin') IS NOT TRUE OR
    (p_patch->>'collector_id' IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.organization_members WHERE organization_id=p_org AND user_id=(p_patch->>'collector_id')::uuid
    ))) THEN
    RAISE EXCEPTION 'Sem permissão para alterar o cobrador.' USING ERRCODE = '42501';
  END IF;
  IF p_invoice->>'target' = 'client' THEN
    IF p_invoice ?| ARRAY['id','updated_at'] OR NOT (p_invoice ?& ARRAY['plan_id','due_date']) THEN
      RAISE EXCEPTION 'Confira o plano e o vencimento do cadastro.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.invoices WHERE client_id=p_client AND organization_id=p_org
        AND status='aberto' AND paid_date IS NULL) THEN
      RAISE EXCEPTION 'Uma fatura foi aberta enquanto você editava. Reabra o cliente para conferir.';
    END IF;
    new_plan := (p_invoice->>'plan_id')::uuid;
    new_date := (p_invoice->>'due_date')::date;
    IF new_plan IS NOT NULL AND new_plan IS DISTINCT FROM c.next_plan_id THEN
      SELECT * INTO plan FROM public.plans WHERE id=new_plan AND organization_id=p_org AND active;
      IF NOT FOUND OR plan.price IS DISTINCT FROM (p_invoice->>'price')::numeric THEN
        RAISE EXCEPTION 'O plano mudou. Confira o plano e o valor novamente.';
      END IF;
    END IF;
    p_patch := p_patch || jsonb_build_object('next_plan_id',new_plan,'next_due_date',new_date);
    p_invoice := '{}'::jsonb;
  ELSIF p_invoice ? 'target' THEN
    RAISE EXCEPTION 'Destino da edição inválido.';
  END IF;
  IF p_patch <> '{}' THEN
    c := jsonb_populate_record(c, p_patch);
    IF (p_patch ? 'name' AND coalesce(length(trim(c.name)),0) NOT BETWEEN 2 AND 120)
      OR (p_patch ? 'status' AND coalesce(c.status,'') NOT IN ('ativo','inativo')) THEN
      RAISE EXCEPTION 'Confira o nome e a situação do cliente.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.clients x WHERE x.organization_id=p_org AND x.id<>p_client
      AND ((p_patch ? 'phone' AND x.phone=c.phone) OR (p_patch ? 'document' AND x.document=c.document)
        OR (p_patch ? 'client_code' AND x.client_code=c.client_code))) THEN
      RAISE EXCEPTION 'Telefone, CPF/CNPJ ou código já usado por outro cliente da empresa.';
    END IF;
    UPDATE public.clients SET name=c.name, email=c.email, phone=c.phone, document=c.document,
      address=c.address, client_code=c.client_code, status=c.status, collector_id=c.collector_id,
      next_plan_id=c.next_plan_id, next_due_date=c.next_due_date, updated_at=clock_timestamp()
      WHERE id=p_client AND organization_id=p_org AND updated_at=p_version RETURNING * INTO c;
    IF NOT FOUND OR NOT (to_jsonb(c) @> p_patch) THEN
      RAISE EXCEPTION 'O banco não confirmou as alterações do cadastro.';
    END IF;
  END IF;

  IF p_invoice <> '{}' THEN
    SELECT * INTO i FROM public.invoices WHERE organization_id=p_org AND client_id=p_client
      AND status='aberto' AND paid_date IS NULL ORDER BY due_date, id LIMIT 1 FOR UPDATE;
    IF NOT FOUND OR i.id IS DISTINCT FROM (p_invoice->>'id')::uuid
      OR i.updated_at IS DISTINCT FROM (p_invoice->>'updated_at')::timestamptz THEN
      RAISE EXCEPTION 'A próxima fatura mudou. Reabra o cadastro para conferir.';
    END IF;
    new_date := coalesce((p_invoice->>'due_date')::date, i.due_date);
    new_plan := i.plan_id;
    new_amount := i.amount;
    new_description := i.description;
    IF new_date <> i.due_date AND EXISTS (
      SELECT 1 FROM public.invoices x WHERE x.organization_id=p_org AND x.client_id=p_client
        AND x.id<>i.id AND x.status='aberto' AND x.due_date=new_date
    ) THEN
      RAISE EXCEPTION 'Já existe uma fatura aberta nesse vencimento.';
    END IF;
    IF p_invoice ? 'plan_id' THEN
      new_plan := (p_invoice->>'plan_id')::uuid;
      IF new_plan IS NOT NULL AND new_plan IS DISTINCT FROM i.plan_id THEN
        SELECT * INTO plan FROM public.plans WHERE id=new_plan AND organization_id=p_org AND active;
        IF NOT FOUND OR plan.price IS DISTINCT FROM (p_invoice->>'price')::numeric THEN
          RAISE EXCEPTION 'O plano mudou. Confira o plano e o valor novamente.';
        END IF;
        new_amount := plan.price;
        new_description := plan.name || ' - Mensalidade';
      END IF;
    END IF;
    IF nullif(i.payment_link,'') IS NOT NULL AND (i.amount<>new_amount OR i.due_date<>new_date) THEN
      RAISE EXCEPTION 'A fatura já tem link de pagamento. Confira o link na tela de faturas antes de alterar o valor ou o vencimento.';
    END IF;
    UPDATE public.invoices SET plan_id=new_plan, due_date=new_date, amount=new_amount,
      description=new_description, updated_at=clock_timestamp()
      WHERE id=i.id AND organization_id=p_org AND client_id=p_client AND status='aberto' AND paid_date IS NULL
      RETURNING * INTO i;
    IF NOT FOUND OR i.plan_id IS DISTINCT FROM new_plan OR i.due_date IS DISTINCT FROM new_date
      OR i.amount IS DISTINCT FROM new_amount THEN
      RAISE EXCEPTION 'O banco não confirmou a edição da fatura. Nenhuma alteração foi salva.';
    END IF;
  END IF;
  RETURN to_jsonb(c);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.save_client_edit(uuid,uuid,timestamptz,jsonb,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_client_edit(uuid,uuid,timestamptz,jsonb,jsonb) TO authenticated;
NOTIFY pgrst, 'reload schema';
