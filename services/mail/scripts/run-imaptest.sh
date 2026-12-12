#!/usr/bin/env bash
# Black-box IMAP4rev1 RFC conformance & concurrency stress runner using Dovecot `imaptest`.
# Requires `imaptest` to be installed in PATH and a dedicated test mailbox with an app password.
set -euo pipefail

if ! command -v imaptest >/dev/null 2>&1; then
  echo "imaptest not found in PATH. Install Dovecot imaptest to run external black-box stress checks." >&2
  echo "Note: the built-in Rust black-box stress harness runs automatically in:" >&2
  echo "  cd services/mail && cargo test -p open-workspace-mail-imap --test blackbox_stress --locked" >&2
  exit 1
fi

IMAP_HOST="${IMAP_HOST:-127.0.0.1}"
IMAP_PORT="${IMAP_PORT:-993}"
IMAP_USER="${IMAP_USER:?Set IMAP_USER to a dedicated test mailbox address}"
IMAP_PASS="${IMAP_PASS:?Set IMAP_PASS to an app password for IMAP_USER}"
IMAP_CLIENTS="${IMAP_CLIENTS:-8}"
IMAP_SECS="${IMAP_SECS:-60}"
IMAP_MBOX="${IMAP_MBOX:-}"

ARGS=(
  "host=${IMAP_HOST}"
  "port=${IMAP_PORT}"
  "ssl"
  "user=${IMAP_USER}"
  "pass=${IMAP_PASS}"
  "clients=${IMAP_CLIENTS}"
  "secs=${IMAP_SECS}"
  "box=INBOX"
  "checkpoint=10"
)

if [[ -n "${IMAP_MBOX}" ]]; then
  ARGS+=("mbox=${IMAP_MBOX}")
fi

echo "Running black-box imaptest against ${IMAP_HOST}:${IMAP_PORT} (${IMAP_CLIENTS} clients, ${IMAP_SECS}s)..."
exec imaptest "${ARGS[@]}"
