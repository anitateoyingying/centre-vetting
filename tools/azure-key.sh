#!/usr/bin/env bash
# Copies the Azure AI key straight from Azure into the Supabase secret. The key is never printed, typed, pasted or
# written to a file: it goes from one command's memory into the other's.
#   tools/azure-key.sh set    <resource-group> <resource-name>   first set-up, or after a manual key change
#   tools/azure-key.sh rotate <resource-group> <resource-name>   make a new key, switch to it, kill the old one
set -euo pipefail
action="${1:?set or rotate}"; rg="${2:?resource group}"; name="${3:?resource name}"
ref="${SUPABASE_PROJECT_REF:?set SUPABASE_PROJECT_REF}"
push() { # $1 = key1 or key2. The key is held in a shell variable only; it is an argument of one short-lived command.
  local key
  key="$(az cognitiveservices account keys list -g "$rg" -n "$name" --query "$1" -o tsv)"
  npx supabase secrets set "AZURE_AI_KEY=$key" --project-ref "$ref" --yes >/dev/null
}
case "$action" in
  set) push key1 ;;
  rotate) # the portal moves to key2, then key1 is replaced, then it moves back, then key2 is replaced
    az cognitiveservices account keys regenerate -g "$rg" -n "$name" --key-name key2 >/dev/null; push key2
    az cognitiveservices account keys regenerate -g "$rg" -n "$name" --key-name key1 >/dev/null; push key1
    az cognitiveservices account keys regenerate -g "$rg" -n "$name" --key-name key2 >/dev/null ;;
  *) echo "use: set or rotate" >&2; exit 2 ;;
esac
echo "AZURE_AI_KEY updated in Supabase ($action). The key was not shown. Redeploy the function so it picks the new key up."
