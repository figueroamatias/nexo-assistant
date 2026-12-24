#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/memoria/tareas" "$ROOT/memoria/bitacora" "$ROOT/memoria/archivo"
for file in ESTADO.md CONTEXTO.md ROADMAP.md DECISIONES.md; do
  test -f "$ROOT/memoria/$file" || : > "$ROOT/memoria/$file"
done
echo "Claude harness listo. Memoria compartida: $ROOT/memoria"
