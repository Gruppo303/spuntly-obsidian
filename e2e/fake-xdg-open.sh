#!/bin/sh
# Stands in for the OS URL handler during the real-Obsidian run.
# spuntly://collega/<app>/<code> → behave like the user pressing «Connect» in Spuntly
# (approve the code on the fake server). Every URL is logged.
echo "$1" >> "${SPUNTLY_E2E_OUT:-/tmp}/opened-urls.txt"
case "$1" in
  spuntly://collega/*)
    rest="${1#spuntly://collega/}"
    app="${rest%%/*}"
    code="${rest#*/}"
    sleep 2
    curl -s "http://127.0.0.1:${SPUNTLY_E2E_PORT:-47321}/__admin/approve/${code}/${app}" >/dev/null
    ;;
esac
exit 0
