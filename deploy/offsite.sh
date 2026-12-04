#!/bin/sh
# Copies each new database dump off the server, encrypted, and keeps OFFSITE_KEEP_DAYS
# days of them there (docs/deploy.md, "Off-server backups"). The rclone remote named
# "offsite" in /config/rclone/rclone.conf must be a crypt remote, so dumps are encrypted
# here before they leave, and the storage provider never sees the data or file names.
set -u
keep="${OFFSITE_KEEP_DAYS:-30}"
if ! rclone listremotes | grep -qx 'offsite:'; then
  echo "offsite: no remote named offsite in rclone.conf; nothing will be copied" >&2
  sleep 3600
  exit 1
fi
if ! rclone config show offsite | grep -q '^type = crypt'; then
  echo "offsite: the offsite remote must be a crypt remote, so dumps are encrypted" >&2
  sleep 3600
  exit 1
fi
while true; do
  # Dumps from the last two days: today's, and yesterday's if a copy was missed.
  if rclone copy /backups offsite: --include 'transit-*.dump' --max-age 50h \
      --immutable --stats-one-line --stats 0 2>&1; then
    newest=$(rclone lsf offsite: --include 'transit-*.dump' | sort | tail -n 1)
    echo "offsite copy ok: newest $newest"
    rclone delete offsite: --include 'transit-*.dump' --min-age "${keep}d"
  else
    echo "offsite copy failed" >&2
  fi
  sleep 21600
done
