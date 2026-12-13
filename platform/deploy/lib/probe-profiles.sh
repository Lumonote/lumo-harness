#!/usr/bin/env bash

# Map the public topology selector to the Compose profile that activates it.
cluster_probe_profile() {
  case "${1:-}" in
    compact) printf '%s' cluster-compact ;;
    full) printf '%s' cluster-full ;;
    single) printf '%s' cluster-single ;;
    *)
      echo "probe-profile: topology must be compact, full, or single (got '${1:-}')" >&2
      return 64
      ;;
  esac
}
