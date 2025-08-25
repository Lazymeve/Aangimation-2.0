#!/usr/bin/env bash
# MySQL automatic backup with rotation
# Usage: configure env vars below or export them before running.
# Requires: mysql-client, mysqldump, gzip

set -euo pipefail

# Config (override via environment)
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"
DB_NAME="${DB_NAME:-aangimation}"
DB_USER="${DB_USER:-root}"
DB_PASSWORD="${DB_PASSWORD:-}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/mysql}"
RETAIN_DAYS="${RETAIN_DAYS:-7}"
# Optional GPG encryption
GPG_RECIPIENT="${GPG_RECIPIENT:-}"

TIMESTAMP=$(date +"%Y-%m-%d_%H-%M-%S")
BASENAME="${DB_NAME}_${TIMESTAMP}.sql"
TARGET_DIR="${BACKUP_DIR}/${DB_NAME}"
mkdir -p "$TARGET_DIR"

# Create a temporary file for dump
TMP_DUMP="$(mktemp)"

# Build mysqldump authentication flags safely
AUTH_FLAGS=("-h" "$DB_HOST" "-P" "$DB_PORT" "-u" "$DB_USER")
if [[ -n "$DB_PASSWORD" ]]; then
  export MYSQL_PWD="$DB_PASSWORD"  # avoids password in process list
fi

# Perform dump
mysqldump \
  --single-transaction \
  --routines --triggers --events \
  --set-gtid-purged=OFF \
  "${AUTH_FLAGS[@]}" "$DB_NAME" > "$TMP_DUMP"

# Compress
GZ_PATH="${TARGET_DIR}/${BASENAME}.gz"
gzip -c "$TMP_DUMP" > "$GZ_PATH"
rm -f "$TMP_DUMP"

# Optional GPG encrypt (creates .gpg alongside .gz)
if [[ -n "$GPG_RECIPIENT" ]]; then
  gpg --yes --batch --output "${GZ_PATH}.gpg" --encrypt --recipient "$GPG_RECIPIENT" "$GZ_PATH"
fi

# Verify file exists and is non-empty
if [[ ! -s "$GZ_PATH" ]]; then
  echo "Backup failed: $GZ_PATH not created or empty" >&2
  exit 1
fi

echo "Created backup: $GZ_PATH"

# Rotate old backups
find "$TARGET_DIR" -type f -name "*.sql.gz" -mtime +"$RETAIN_DAYS" -print -delete || true
# If using GPG, rotate encrypted files too
find "$TARGET_DIR" -type f -name "*.sql.gz.gpg" -mtime +"$RETAIN_DAYS" -print -delete || true

echo "Rotation complete (retained last ${RETAIN_DAYS} days)."
