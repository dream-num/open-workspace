#!/bin/sh
set -euf

# Render coturn configuration with restricted permissions so the shared secret
# is never world-readable or echoed to logs.
umask 077

NL='
'
CR=$(printf '\r')

reject_control_chars() {
  name="$1"
  value="$2"
  case "$value" in
    *"$NL"*|*"$CR"*)
      echo "$name must not contain newline or carriage-return characters." >&2
      exit 1
      ;;
  esac
}

validate_port() {
  name="$1"
  value="$2"
  case "$value" in
    ''|*[!0-9]*)
      echo "$name must be a valid TCP/UDP port (1-65535)." >&2
      exit 1
      ;;
  esac
  if [ "$value" -lt 1 ] || [ "$value" -gt 65535 ]; then
    echo "$name must be a valid TCP/UDP port (1-65535)." >&2
    exit 1
  fi
}

if [ -z "${WORKSPACE_RTC_TURN_SECRET:-}" ]; then
  echo "WORKSPACE_RTC_TURN_SECRET must be set (at least 32 bytes)." >&2
  exit 1
fi
reject_control_chars "WORKSPACE_RTC_TURN_SECRET" "$WORKSPACE_RTC_TURN_SECRET"

SECRET_LEN=$(printf '%s' "$WORKSPACE_RTC_TURN_SECRET" | wc -c | tr -d ' ')
if [ "$SECRET_LEN" -lt 32 ]; then
  echo "WORKSPACE_RTC_TURN_SECRET must be at least 32 bytes." >&2
  exit 1
fi

REALM="${WORKSPACE_TURN_REALM:-turn.workspace.local}"
MIN_PORT="${WORKSPACE_TURN_MIN_PORT:-49152}"
MAX_PORT="${WORKSPACE_TURN_MAX_PORT:-65535}"
TLS_PORT="${WORKSPACE_TURN_CONTAINER_TLS_PORT:-5349}"
CERT_FILE="${WORKSPACE_TURN_CERT:-/etc/coturn/certs/fullchain.pem}"
KEY_FILE="${WORKSPACE_TURN_KEY:-/etc/coturn/certs/privkey.pem}"
EXTERNAL_IP="${WORKSPACE_TURN_EXTERNAL_IP:-}"
ALLOWED_PEER_IP="${WORKSPACE_TURN_ALLOWED_PEER_IP:-}"
CONF="/tmp/turnserver.conf"

reject_control_chars "WORKSPACE_TURN_REALM" "$REALM"
reject_control_chars "WORKSPACE_TURN_CERT" "$CERT_FILE"
reject_control_chars "WORKSPACE_TURN_KEY" "$KEY_FILE"
reject_control_chars "WORKSPACE_TURN_EXTERNAL_IP" "$EXTERNAL_IP"
reject_control_chars "WORKSPACE_TURN_ALLOWED_PEER_IP" "$ALLOWED_PEER_IP"
validate_port "WORKSPACE_TURN_MIN_PORT" "$MIN_PORT"
validate_port "WORKSPACE_TURN_MAX_PORT" "$MAX_PORT"
validate_port "WORKSPACE_TURN_CONTAINER_TLS_PORT" "$TLS_PORT"
if [ "$MIN_PORT" -gt "$MAX_PORT" ]; then
  echo "WORKSPACE_TURN_MIN_PORT must be <= WORKSPACE_TURN_MAX_PORT." >&2
  exit 1
fi

# Write rendered config without passing secrets through sed command-line args.
while IFS= read -r line || [ -n "$line" ]; do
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
    *"__TURN_TLS_PORT__"*)
      printf 'tls-listening-port=%s\n' "$TLS_PORT"
      ;;
    *)
      printf '%s\n' "$line"
      ;;
  esac
done < /etc/coturn/turnserver.conf.template > "$CONF"

if [ -n "$EXTERNAL_IP" ]; then
  printf 'external-ip=%s\n' "$EXTERNAL_IP" >> "$CONF"
fi

if [ -n "$ALLOWED_PEER_IP" ]; then
  OLD_IFS="$IFS"
  IFS=','
  for peer in $ALLOWED_PEER_IP; do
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
  echo "TLS certificate not mounted at $CERT_FILE; starting TURN without TLS listener." >&2
  printf 'no-tls\n' >> "$CONF"
  printf 'no-dtls\n' >> "$CONF"
fi

exec turnserver -c "$CONF" --log-file=stdout --simple-log
