#!/bin/sh
set -eu

# Render coturn configuration with restricted permissions so the shared secret
# is never world-readable or echoed to logs.
umask 077

if [ -z "${WORKSPACE_RTC_TURN_SECRET:-}" ]; then
  echo "WORKSPACE_RTC_TURN_SECRET must be set (at least 32 bytes)." >&2
  exit 1
fi

SECRET_LEN=$(printf '%s' "$WORKSPACE_RTC_TURN_SECRET" | wc -c | tr -d ' ')
if [ "$SECRET_LEN" -lt 32 ]; then
  echo "WORKSPACE_RTC_TURN_SECRET must be at least 32 bytes." >&2
  exit 1
fi

REALM="${WORKSPACE_TURN_REALM:-turn.workspace.local}"
MIN_PORT="${WORKSPACE_TURN_MIN_PORT:-49152}"
MAX_PORT="${WORKSPACE_TURN_MAX_PORT:-65535}"
CERT_FILE="${WORKSPACE_TURN_CERT:-/etc/coturn/certs/fullchain.pem}"
KEY_FILE="${WORKSPACE_TURN_KEY:-/etc/coturn/certs/privkey.pem}"
CONF="/tmp/turnserver.conf"

# Write rendered config without passing secrets through sed command-line args.
while IFS= read -r line; do
  case "$line" in
    *"__TURN_SECRET__"*)
      printf 'static-auth-secret=%s\n' "$WORKSPACE_RTC_TURN_SECRET"
      ;;
    *"__TURN_REALM__"*)
      printf 'realm=%s\n' "$REALM"
      ;;
    *"__TURN_MIN_PORT__"*)
      printf 'min-port=%s\n' "$MIN_PORT"
      ;;
    *"__TURN_MAX_PORT__"*)
      printf 'max-port=%s\n' "$MAX_PORT"
      ;;
    *)
      printf '%s\n' "$line"
      ;;
  esac
done < /etc/coturn/turnserver.conf.template > "$CONF"

if [ -n "${WORKSPACE_TURN_EXTERNAL_IP:-}" ]; then
  printf 'external-ip=%s\n' "$WORKSPACE_TURN_EXTERNAL_IP" >> "$CONF"
fi

if [ -n "${WORKSPACE_TURN_ALLOWED_PEER_IP:-}" ]; then
  OLD_IFS="$IFS"
  IFS=','
  for peer in $WORKSPACE_TURN_ALLOWED_PEER_IP; do
    peer_trimmed=$(printf '%s' "$peer" | tr -d ' ')
    if [ -n "$peer_trimmed" ]; then
      printf 'allowed-peer-ip=%s\n' "$peer_trimmed" >> "$CONF"
    fi
  done
  IFS="$OLD_IFS"
fi

if [ -r "$CERT_FILE" ] && [ -r "$KEY_FILE" ]; then
  printf 'cert=%s\n' "$CERT_FILE" >> "$CONF"
  printf 'pkey=%s\n' "$KEY_FILE" >> "$CONF"
else
  echo "TLS certificate not mounted at $CERT_FILE; starting TURN without TLS 443 listener." >&2
  printf 'no-tls\n' >> "$CONF"
  printf 'no-dtls\n' >> "$CONF"
fi

exec turnserver -c "$CONF" --log-file=stdout --simple-log
