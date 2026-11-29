#!/bin/sh
# test stand-in for `nesev desktop`, see fake-sidecar.ts
exec "${BUN:-bun}" "$(dirname "$0")/fake-sidecar.ts" "$@"
