-- Standalone regression test. Run only in a new, disposable PostgreSQL cluster.
\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT '10000000-0000-0000-0000-000000000000'::uuid$$;
CREATE FUNCTION public.get_user_organization_id(uuid) RETURNS uuid LANGUAGE sql AS $$SELECT '20000000-0000-0000-0000-000000000000'::uuid$$;
CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
CREATE TABLE public.organization_members(organization_id uuid, user_id uuid);
CREATE TABLE public.clients(id uuid primary key, organization_id uuid, name text, email text, phone text, document text, address text, client_code text, status text, collector_id uuid, updated_at timestamptz default now());
CREATE TABLE public.invoices(id uuid primary key, organization_id uuid, client_id uuid, plan_id uuid, due_date date, paid_date date, amount numeric, description text, status text, payment_link text, updated_at timestamptz default now());
CREATE TABLE public.plans(id uuid primary key, organization_id uuid, name text, price numeric, active boolean);
ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
CREATE POLICY visible ON public.clients FOR SELECT USING (organization_id=public.get_user_organization_id(auth.uid()));
CREATE POLICY editable ON public.clients FOR UPDATE USING (collector_id=auth.uid());
GRANT USAGE ON SCHEMA auth,public TO authenticated;
GRANT SELECT,UPDATE ON ALL TABLES IN SCHEMA public TO authenticated;
INSERT INTO public.clients(id,organization_id,name,status,collector_id)
  VALUES ('30000000-0000-0000-0000-000000000000', public.get_user_organization_id(auth.uid()),'Exemplo','ativo',auth.uid()),
         ('30000000-0000-0000-0000-000000000001', public.get_user_organization_id(auth.uid()),'Outro','ativo',null);
INSERT INTO public.plans VALUES ('40000000-0000-0000-0000-000000000000', public.get_user_organization_id(auth.uid()), 'Plano teste', 25,true);
INSERT INTO public.invoices(id,organization_id,client_id,due_date,amount,status)
SELECT ('50000000-0000-0000-0000-00000000000'||n)::uuid, public.get_user_organization_id(auth.uid()),'30000000-0000-0000-0000-000000000000',
       make_date(2030,n,1),15,case when n=1 then 'pago' else 'aberto' end FROM generate_series(1,3) AS n;
\ir ../migrations/20261230120000_save_client_edit.sql
\ir ../migrations/20261230170000_client_next_billing.sql
SET ROLE authenticated;
DO $check$
DECLARE
  org uuid := public.get_user_organization_id(auth.uid());
  client uuid := '30000000-0000-0000-0000-000000000000';
  inv uuid := '50000000-0000-0000-0000-000000000002';
  patch jsonb := '{"name":"Editado","email":"teste@example.invalid","address":"Rua A, 10","phone":"11000000000","client_code":"001","status":"inativo"}';
  bill jsonb := jsonb_build_object('id',inv,'updated_at',now(),'due_date','2030-02-05','plan_id','40000000-0000-0000-0000-000000000000','price',25);
  result jsonb;
  ver timestamptz;
BEGIN
  ASSERT NOT has_function_privilege('anon','public.save_client_edit(uuid,uuid,timestamptz,jsonb,jsonb)','EXECUTE');
  BEGIN
    PERFORM public.save_client_edit(org, client, now(), patch, bill || '{"price":1}'::jsonb);
    RAISE EXCEPTION 'price mismatch accepted' USING ERRCODE='XX000';
  EXCEPTION WHEN raise_exception THEN ASSERT sqlerrm like 'O plano mudou%'; END;
  ASSERT (SELECT name='Exemplo' FROM public.clients WHERE id=client);
  BEGIN
    PERFORM public.save_client_edit(org, '30000000-0000-0000-0000-000000000001', now(), patch, '{}');
    RAISE EXCEPTION 'RLS ignored';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.save_client_edit(client, client, now(), patch, '{}');
    RAISE EXCEPTION 'cross-tenant edit accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  result := public.save_client_edit(org, client, now(), patch, bill);
  ASSERT result @> patch;
  ASSERT (SELECT plan_id IS NOT NULL AND due_date='2030-02-05' AND amount=25 FROM public.invoices WHERE id=inv);
  ASSERT (SELECT count(*)=2 FROM public.invoices WHERE amount=15 AND plan_id IS NULL);
  BEGIN
    PERFORM public.save_client_edit(org, client, now(), '{"name":"Perda"}', '{}');
    RAISE EXCEPTION 'stale update accepted' USING ERRCODE='XX000';
  EXCEPTION WHEN raise_exception THEN ASSERT sqlerrm like 'Este cadastro mudou%'; END;
  ver := (result->>'updated_at')::timestamptz;
  result := public.save_client_edit(org,client,ver,'{"email":null}', '{}');
  ASSERT result->>'email' IS NULL AND result->>'address'='Rua A, 10';
  ASSERT (SELECT amount=25 AND plan_id IS NOT NULL FROM public.invoices WHERE id=inv);
  BEGIN
    PERFORM public.save_client_edit(org,client,(result->>'updated_at')::timestamptz,'{"name":"Perda"}',bill);
    RAISE EXCEPTION 'stale invoice accepted' USING ERRCODE='XX000';
  EXCEPTION WHEN raise_exception THEN ASSERT sqlerrm like 'A próxima fatura mudou%'; END;
  ASSERT (SELECT name='Editado' FROM public.clients WHERE id=client);
END;
$check$;
RESET ROLE;
GRANT INSERT ON public.invoices TO authenticated;
INSERT INTO public.clients(id,organization_id,name,status,collector_id)
VALUES ('30000000-0000-0000-0000-000000000002', public.get_user_organization_id(auth.uid()),'Sem fatura','ativo',auth.uid());
INSERT INTO public.plans VALUES ('40000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001','Outra empresa',25,true);
INSERT INTO public.invoices(id,organization_id,client_id,due_date,paid_date,amount,status)
  VALUES ('60000000-0000-0000-0000-000000000001',public.get_user_organization_id(auth.uid()),'30000000-0000-0000-0000-000000000002',
      '2029-12-15','2029-12-15',19,'pago');
SET ROLE authenticated;
DO $draft$
DECLARE
  org uuid := public.get_user_organization_id(auth.uid());
  client uuid := '30000000-0000-0000-0000-000000000002';
  pid uuid := '40000000-0000-0000-0000-000000000000';
  draft jsonb := jsonb_build_object('target','client','plan_id',pid,'price',25,'due_date','2030-01-31');
  res jsonb;
  ver timestamptz;
BEGIN
  BEGIN
    PERFORM public.save_client_edit(org,client,now(),'{"name":"Troca indevida"}',
      draft || '{"plan_id":"40000000-0000-0000-0000-000000000001"}');
    RAISE EXCEPTION 'plan from wrong tenant' USING ERRCODE='XX000';
  EXCEPTION WHEN raise_exception THEN ASSERT sqlerrm LIKE 'O plano mudou%'; END;
  ASSERT (SELECT name='Sem fatura' FROM public.clients WHERE id=client);
  BEGIN
    UPDATE public.clients SET next_plan_id='40000000-0000-0000-0000-000000000001' WHERE id=client;
    RAISE EXCEPTION 'invalid plan reference allowed';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  res := public.save_client_edit(org,client,now(),'{"name":"Cadastro teste"}',draft);
  ASSERT res->>'next_plan_id'=pid::text AND res->>'next_due_date'='2030-01-31';
  ASSERT (SELECT next_due_date='2030-01-31' AND next_plan_id=pid AND name='Cadastro teste' FROM public.clients WHERE id=client);
  ASSERT (SELECT count(*)=1 FROM public.invoices WHERE client_id=client);
  ASSERT (SELECT paid_date='2029-12-15' AND amount=19 AND status='pago' FROM public.invoices WHERE client_id=client);
  res := public.save_client_edit(org,client,(res->>'updated_at')::timestamptz,'{"name":"Novo nome"}','{}');
  ASSERT res->>'next_plan_id'=pid::text AND res->>'next_due_date'='2030-01-31';
  res := public.save_client_edit(org,client,(res->>'updated_at')::timestamptz,'{}',draft || '{"plan_id":null,"due_date":null}');
  ASSERT res->>'next_plan_id' IS NULL AND res->>'next_due_date' IS NULL;
  res := public.save_client_edit(org,client,(res->>'updated_at')::timestamptz,'{}',draft);
  ver := (res->>'updated_at')::timestamptz;
  INSERT INTO public.invoices(id,organization_id,client_id,due_date,plan_id,amount,status)
    VALUES ('60000000-0000-0000-0000-000000000002',org,client,'2030-01-31',pid,25,'aberto');
  ASSERT (SELECT next_due_date IS NULL AND next_plan_id IS NULL FROM public.clients WHERE id=client);
  SELECT updated_at INTO ver FROM public.clients WHERE id=client;
  BEGIN
    PERFORM public.save_client_edit(org,client,ver,'{"name":"Inválido"}',draft);
    RAISE EXCEPTION 'existing bill bypassed' USING ERRCODE='XX000';
  EXCEPTION WHEN raise_exception THEN ASSERT sqlerrm LIKE 'Uma fatura foi aberta%'; END;
  ASSERT (SELECT name='Novo nome' FROM public.clients WHERE id=client);
  ASSERT (SELECT count(*)=2 FROM public.invoices WHERE client_id=client);
END;
$draft$;
ROLLBACK;
SELECT 'passed';
