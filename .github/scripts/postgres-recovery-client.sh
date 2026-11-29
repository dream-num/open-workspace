#!/usr/bin/env bash
# The recovery CLI needs clients of the server's version. Run the job's existing Postgres clients, with
# the dump on the runner where the CLI created it. PostgreSQL reads authentication from its usual environment.
set -euo pipefail
service=$(cat "$(dirname "$0")/service")
client=${0##*/}
run=(docker exec -i -e PGHOST -e PGPORT -e PGDATABASE -e PGUSER -e PGPASSWORD -e PGSSLMODE "$service" "$client")
case "$client" in
  pg_dump)
    args=()
    file=-
    for arg do
      case "$arg" in
        --file=*) file=${arg#--file=} ;;
        *) args+=("$arg") ;;
      esac
    done
    if [[ "$file" == - ]]; then exec "${run[@]}" "${args[@]}"; fi
    exec "${run[@]}" "${args[@]}" > "$file"
    ;;
  pg_restore)
    archive=${!#}
    if [[ "$archive" == /* ]]; then exec "${run[@]}" "${@:1:$#-1}" < "$archive"; fi
    ;;
  psql) ;;
  *) exit 2 ;;
esac
exec "${run[@]}" "$@"
