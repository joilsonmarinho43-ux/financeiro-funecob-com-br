#!/usr/bin/env bash
# =====================================================================
# FUNecob — HEALTHCHECK REAL
# Valida o estado real dos containers e, separadamente, a publicação HTTPS.
# Não confunde ausência de curl/wget dentro de uma imagem com serviço caído.
# =====================================================================
set -uo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
set +e
require_env

FAILED=0
check() {
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    printf "${C_GREEN}[OK]${C_RESET}    %s\n" "$name"
  else
    printf "${C_RED}[ERRO]${C_RESET}  %s\n" "$name"
    FAILED=$((FAILED+1))
  fi
}

KONG="http://127.0.0.1:${KONG_HTTP_PORT:-54321}"
if [ -n "${KONG_BIND_IP:-}" ] && [ "${KONG_BIND_IP}" != "127.0.0.1" ]; then
  KONG="http://${KONG_BIND_IP}:${KONG_HTTP_PORT:-54321}"
fi
WEB="http://${WEB_BIND_IP:-127.0.0.1}:${WEB_HTTP_PORT:-54320}"
EV_HOST_URL="${EVOLUTION_API_URL//host.docker.internal/127.0.0.1}"

container_healthy() {
  local c="$1" h
  h="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$c" 2>/dev/null)"
  [ "$h" = "healthy" ]
}
container_running() {
  local c="$1"
  [ "$(docker inspect -f '{{.State.Status}}' "$c" 2>/dev/null)" = "running" ]
}

echo
echo "=============== FUNecob — status dos serviços ==============="
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }
is_2xx() { case "$1" in 2*) return 0;; *) return 1;; esac; }

check "PostgreSQL" dc exec -T funecob-db pg_isready -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}"
check "Supabase Auth" container_healthy funecob-auth
check "Supabase REST" container_running funecob-rest
check "Realtime" container_healthy funecob-realtime
check "Storage" container_healthy funecob-storage
# A imagem do edge-runtime não possui curl/wget/bash: validamos o processo em
# execução + a rota real publicada pelo Kong (resposta != 000/404 = worker vivo).
check "Edge Functions (container)" container_running funecob-edge-functions
CODE_FN="$(http_code -H "apikey: ${ANON_KEY}" "${KONG}/functions/v1/client-portal")"
check "Edge Functions (resposta)" test "$CODE_FN" = "400"
check "Cron (agendador)" container_running funecob-cron
check "Kong (API GW)" curl -fsS --max-time 10 "${KONG}/auth/v1/health"
check "FUNecob Web" container_healthy funecob-web
check "Frontend (host)" curl -fsS -o /dev/null --max-time 10 "${WEB}/healthz"

echo "-------------- PostgreSQL: infraestrutura interna -------------"
pg_has() {
  test "$(dc exec -T funecob-db psql -tAqc "$1" -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}" 2>/dev/null | tr -d '[:space:]')" = "t"
}
for s in auth storage _realtime extensions public; do
  check "schema ${s}" pg_has "SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='${s}')"
done
for f in "auth.uid()" "auth.role()" "auth.jwt()" "auth.email()"; do
  check "função ${f}" pg_has "SELECT to_regprocedure('${f}') IS NOT NULL"
done
for r in anon authenticated service_role authenticator supabase_auth_admin supabase_storage_admin; do
  check "role ${r}" pg_has "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='${r}')"
done
check "Migrations aplicadas" pg_has "SELECT count(*) > 0 FROM public.schema_migrations"

echo "-------------- Kong: autenticação por apikey (real) ----------"
CODE_VALID="$(http_code -H "apikey: ${ANON_KEY}" "${KONG}/rest/v1/")"
CODE_NONE="$(http_code "${KONG}/rest/v1/")"
CODE_BAD="$(http_code -H "apikey: chave-invalida-funecob" "${KONG}/rest/v1/")"
check "REST aceita ANON_KEY válida (2xx)" is_2xx "$CODE_VALID"
check "REST rejeita sem apikey (401)" test "$CODE_NONE" = "401"
check "REST rejeita apikey inválida (401)" test "$CODE_BAD" = "401"
CODE_SR="$(http_code -H "apikey: ${SERVICE_ROLE_KEY}" "${KONG}/rest/v1/")"
check "SERVICE_ROLE_KEY registrada no Kong" test "$CODE_SR" != "401"
check "Nenhum placeholder \$SUPABASE_* carregado no Kong" sh -c "! docker exec funecob-kong grep -q 'SUPABASE_ANON_KEY\|SUPABASE_SERVICE_KEY' /home/kong/kong.generated.yml"
check "YAML do Kong íntegro (aspas preservadas)" sh -c "docker exec funecob-kong grep -q 'origins: \[\"\*\"\]' /home/kong/kong.generated.yml"

echo "-------------- Kong: rotas publicadas ------------------------"
CODE_AUTH="$(http_code "${KONG}/auth/v1/health")"
CODE_REST="$(http_code -H "apikey: ${ANON_KEY}" "${KONG}/rest/v1/")"
CODE_GQL="$(http_code -X POST -H "apikey: ${ANON_KEY}" -H 'Content-Type: application/json' -d '{"query":"{__typename}"}' "${KONG}/graphql/v1")"
CODE_STG="$(http_code -H "apikey: ${ANON_KEY}" "${KONG}/storage/v1/bucket")"
CODE_FNR="$(http_code -H "apikey: ${ANON_KEY}" "${KONG}/functions/v1/client-portal")"
CODE_RT="$(http_code --http1.1 -H "apikey: ${ANON_KEY}" -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" "${KONG}/realtime/v1/websocket?apikey=${ANON_KEY}&vsn=1.0.0")"
check "/auth/v1/health" is_2xx "$CODE_AUTH"
check "/rest/v1/ (apikey)" is_2xx "$CODE_REST"
check "/graphql/v1 (resposta 2xx)" is_2xx "$CODE_GQL"
check "/storage/v1/ (roteada)" test "$CODE_STG" != "404"
check "/functions/v1/ (roteada)" test "$CODE_FNR" != "404"
check "/realtime/v1/ (WebSocket 101)" test "$CODE_RT" = "101"

echo "---------------- infraestrutura reutilizada ------------------"
# As instâncias podem usar uma Evolution interna diferente do fallback do .env.
# Teste pelo mesmo DNS da rede Docker. Não passe credenciais para hosts do banco.
ev_routes="$(dc exec -T funecob-db psql -tAq -v ON_ERROR_STOP=1 \
  -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}" \
  -c "select distinct rtrim(api_url, '/') from public.whatsapp_instances
      where (status = 'connected' or recovery_after is not null) and api_url is not null
      and api_url ~ '^http://[A-Za-z0-9_-]*evolution[A-Za-z0-9_-]*:[0-9]{2,5}/?$'" 2>/dev/null)"
check "Consulta de rotas do WhatsApp" test "$?" -eq 0
if [ -n "$ev_routes" ]; then
  while IFS= read -r route; do
    if [[ "$route" =~ ^http://[a-zA-Z0-9_-]*evolution[a-zA-Z0-9_-]*:[0-9]{2,5}$ ]]; then
      check "Evolution API da instância na rede do FuneCob" dc exec -T funecob-cron curl -fsS -o /dev/null --max-time 8 "${route}/"
    else
      check "Endereço interno da Evolution" false
    fi
  done <<< "$ev_routes"
else
  check "Evolution API (padrão)" curl -fsS -o /dev/null --max-time 8 -H "apikey: ${EVOLUTION_API_KEY}" "${EV_HOST_URL%/}/"
  check "Evolution a partir do container" dc exec -T funecob-cron curl -fsS -o /dev/null --max-time 8 -H "apikey: ${EVOLUTION_API_KEY}" "${EVOLUTION_API_URL%/}/"
fi

echo "------------------- isolamento de rede ----------------------"
for c in funecob-db funecob-auth funecob-rest funecob-realtime funecob-storage funecob-edge-functions funecob-kong funecob-web funecob-cron; do
  nets="$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$c" 2>/dev/null)"
  if [ -z "$nets" ]; then
    printf "${C_YEL}[--]${C_RESET}    %s não está em execução\n" "$c"
    continue
  fi
  extra="$(echo "$nets" | tr ' ' '\n' | grep -v '^funecob_network$' | grep -v '^$' | tr '\n' ' ')"
  if [ -z "$extra" ]; then
    printf "${C_GREEN}[OK]${C_RESET}    %s — somente funecob_network\n" "$c"
  else
    printf "${C_RED}[ERRO]${C_RESET}  %s conectado a rede(s) de terceiros: %s\n" "$c" "$extra"
    FAILED=$((FAILED+1))
  fi
done

echo "----------------------- DNS e HTTPS -------------------------"
check "DNS ${APP_DOMAIN}" getent hosts "${APP_DOMAIN}"
check "DNS ${API_DOMAIN}" getent hosts "${API_DOMAIN}"
if [ "${USE_OWN_PROXY:-false}" = "true" ]; then
  check "Caddy FUNecob" dc exec -T funecob-caddy caddy version
fi
check "HTTPS (${APP_DOMAIN})" curl -fsS -o /dev/null --max-time 15 "https://${APP_DOMAIN}/healthz"
check "HTTPS (${API_DOMAIN})" curl -fsS -o /dev/null --max-time 15 "https://${API_DOMAIN}/auth/v1/health"

echo "-------------------------------------------------------------"
if [ "$FAILED" -eq 0 ]; then
  printf "${C_GREEN}OK — todos os serviços do FUNecob estão saudáveis.${C_RESET}\n\n"
  exit 0
fi
printf "${C_RED}ERRO — %s verificação(ões) falharam.${C_RESET}\n" "$FAILED"
cat <<'EOF'
Causas mais comuns:
  * Serviço unhealthy ......... veja docker compose -p funecob ps e logs do serviço.
  * HTTPS API 502 ............. proxy externo em Docker deve alcançar o gateway do host,
                                não 127.0.0.1 dentro do container.
  * Evolution inacessível ..... dentro do Docker use host.docker.internal:8080.
EOF
exit 1
