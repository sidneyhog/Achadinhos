#!/usr/bin/env bash
# Backup do Achadinhos: banco (pg_dump) e sessões de WhatsApp (volume zapodata).
# Serve para a instalação com Docker Compose e para a stack do Portainer.
#
# Rodar à mão:      sudo bash instalador/backup.sh
# Rodar todo dia:   veja "Backup automático" no INSTALACAO.md (cron às 3h).
#
# Variáveis (todas opcionais):
#   DESTINO         pasta dos backups na VPS (padrão /var/backups/achadinhos)
#   DIAS            quantos dias de backup ficam na VPS (padrão 7)
#   RCLONE_DESTINO  destino do rclone fora da VPS, por exemplo "drive:achadinhos-backup".
#                   Sem ele, o backup fica só na VPS, e some junto com ela.
#   DIAS_FORA       quantos dias ficam no destino de fora (padrão 30)
#   PG_CONTAINER    id ou nome do container do Postgres, se a busca automática não achar
#   ZAPO_VOLUME     nome do volume das sessões de WhatsApp, se a busca automática não achar
set -euo pipefail

DESTINO="${DESTINO:-/var/backups/achadinhos}"
DIAS="${DIAS:-7}"
DIAS_FORA="${DIAS_FORA:-30}"
RCLONE_DESTINO="${RCLONE_DESTINO:-}"
QUANDO="$(date +%F-%H%M)"

falha() { echo "[backup] $*" >&2; exit 1; }
[[ "${DIAS}" =~ ^[0-9]+$ && "${DIAS_FORA}" =~ ^[0-9]+$ ]] || falha "DIAS e DIAS_FORA precisam ser números"
command -v docker >/dev/null || falha "docker não encontrado"

# Postgres do Achadinhos: o container em que o usuário e o banco "achadinhos" existem.
# Na mesma VPS há outros Postgres (Chatwoot, n8n), então cada candidato é testado antes.
acha_postgres() {
  if [[ -n "${PG_CONTAINER:-}" ]]; then echo "${PG_CONTAINER}"; return; fi
  local id
  for id in $(docker ps -q -f name=achadinhos-db) $(docker ps -q -f label=com.docker.compose.service=postgres) $(docker ps -q -f ancestor=postgres:16-alpine); do
    if docker exec "${id}" psql -U achadinhos -d achadinhos -tAc "SELECT 1" >/dev/null 2>&1; then echo "${id}"; return; fi
  done
}

# Volume das sessões: "achadinhos_achadinhos_zapo" no Portainer, "<pasta>_zapodata" no Compose.
acha_volume_zapo() {
  if [[ -n "${ZAPO_VOLUME:-}" ]]; then echo "${ZAPO_VOLUME}"; return; fi
  local achados
  achados="$(docker volume ls -q | grep -E '(_zapodata|achadinhos_zapo)$' || true)"
  if [[ "$(printf '%s\n' "${achados}" | grep -c .)" -gt 1 ]]; then
    falha "Achei mais de um volume de sessões (${achados//$'\n'/, }). Rode de novo com ZAPO_VOLUME=<nome>."
  fi
  echo "${achados}"
}

PG="$(acha_postgres)"
[[ -n "${PG}" ]] || falha "Não achei o Postgres do Achadinhos. Rode de novo com PG_CONTAINER=<id ou nome>."
ZAPO="$(acha_volume_zapo)"

mkdir -p "${DESTINO}"
chmod 700 "${DESTINO}"

BANCO="${DESTINO}/achadinhos-banco-${QUANDO}.sql.gz"
trap 'rm -f "${DESTINO}"/achadinhos-*.tmp' EXIT
docker exec "${PG}" pg_dump -U achadinhos achadinhos | gzip > "${BANCO}.tmp"
# Um dump cortado no meio não termina com esta linha e não vira backup.
gzip -dc "${BANCO}.tmp" | tail -n 5 | grep -q "PostgreSQL database dump complete" || falha "O pg_dump não terminou; nada foi salvo"
mv "${BANCO}.tmp" "${BANCO}"
echo "[backup] banco: ${BANCO} ($(du -h "${BANCO}" | cut -f1))"

if [[ -n "${ZAPO}" ]]; then
  SESSOES="${DESTINO}/achadinhos-sessoes-${QUANDO}.tar.gz"
  # Volume montado só para leitura num container descartável: o worker continua rodando.
  docker run --rm -v "${ZAPO}:/origem:ro" alpine:3 tar czf - -C /origem . > "${SESSOES}.tmp"
  mv "${SESSOES}.tmp" "${SESSOES}"
  echo "[backup] sessões de WhatsApp: ${SESSOES} ($(du -h "${SESSOES}" | cut -f1))"
else
  echo "[backup] aviso: não achei o volume das sessões de WhatsApp; só o banco foi salvo" >&2
fi

chmod 600 "${DESTINO}"/achadinhos-*
find "${DESTINO}" -maxdepth 1 -name 'achadinhos-*' -type f -mtime +"${DIAS}" -delete

if [[ -n "${RCLONE_DESTINO}" ]]; then
  command -v rclone >/dev/null || falha "RCLONE_DESTINO definido, mas o rclone não está instalado"
  rclone copy "${DESTINO}" "${RCLONE_DESTINO}" --include 'achadinhos-*' --max-age 2d
  rclone delete "${RCLONE_DESTINO}" --include 'achadinhos-*' --min-age "${DIAS_FORA}d"
  echo "[backup] cópia enviada para ${RCLONE_DESTINO}"
else
  echo "[backup] aviso: RCLONE_DESTINO vazio; o backup ficou só nesta VPS" >&2
fi
