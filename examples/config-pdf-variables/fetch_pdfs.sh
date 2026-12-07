#!/usr/bin/env bash
set -euo pipefail

if [[ "${PDF_DOWNLOAD_OPT_IN:-}" != 1 ]]; then
  echo 'Review the source and reuse terms, then set PDF_DOWNLOAD_OPT_IN=1 to acquire the PDFs.' >&2
  exit 1
fi

mkdir -p pdfs
for index in 1 2 3; do
  destination="pdfs/arxiv_${index}.pdf"
  if [[ -e "$destination" ]]; then
    echo 'Refusing to overwrite an existing PDF.' >&2
    exit 1
  fi
  temporary=$(mktemp "pdfs/.download-${index}.XXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  code=$(curl --fail --silent --show-error --proto '=https' --connect-timeout 10 --max-time 60 --max-filesize 10485760 --output "$temporary" --write-out '%{http_code}' "https://arxiv.org/pdf/2409.0000${index}.pdf")
  if [[ "$code" != 200 ]] || [[ "$(head -c 5 "$temporary")" != '%PDF-' ]]; then
    echo 'PDF download did not return a complete PDF response.' >&2
    exit 1
  fi
  mv -- "$temporary" "$destination"
  trap - EXIT
done
