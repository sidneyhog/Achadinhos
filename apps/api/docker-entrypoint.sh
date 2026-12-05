#!/bin/sh
# O stack do Portainer inicia com "npx tsx arquivo.ts", e o npx não repassa o SIGTERM do Docker:
# o worker era morto à força a cada update, sem fechar o WhatsApp nem gravar a sessão.
# Aqui o mesmo comando vira "node --import tsx arquivo.ts", que recebe o sinal e desliga direito.
if [ "$1" = "npx" ] && [ "$2" = "tsx" ]; then
  shift 2
  exec node --import tsx "$@"
fi
exec "$@"
