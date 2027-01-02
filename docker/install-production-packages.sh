#!/bin/sh
# Installs the production packages (npm ci --omit=dev), run by the Dockerfile's prod-deps stage on the
# chip of the half being built, when a package must run a script on that chip
# (install-on-the-build-machines-chip.js runs first). The ARM half runs under emulation, where the
# emulator now and then crashes inside Node.js and leaves the install hanging until the build's own
# time limit. So each try has a limit of its own: an install that hangs or crashes is killed and run
# again. This limits what a crash costs, it does not cure it.
#
# The Dockerfile gives one limit in seconds for each try. They grow, so an app whose packages really
# take long still gets them on a later try. An error npm reports itself, such as a missing package,
# stops the build at once.
if [ "$#" -eq 0 ]; then
  echo "Usage: install-production-packages.sh <limit of the first try in seconds> [of the next]..." >&2
  exit 2
fi

tries=$#
try=0
for limit in "$@"; do
  try=$((try + 1))
  npm ci --omit=dev &
  install=$!
  # Killed outright, since a crashed emulator may not answer a polite stop.
  (sleep "$limit" && kill -9 "$install") >/dev/null 2>&1 &
  limiter=$!
  wait "$install"
  code=$?
  kill "$limiter" 2>/dev/null

  case "$code" in
    0)
      echo "Production packages installed on try $try of $tries."
      exit 0
      ;;
    137) what="was killed, after hanging for its limit of $limit seconds or for lack of memory" ;;
    132 | 134 | 139) what="crashed (code $code)" ;;
    *)
      echo "npm could not install the production packages (code $code): its own error is above." >&2
      exit "$code"
      ;;
  esac
  echo "Try $try of $tries to install the production packages $what." >&2
done

echo "No tries left: the production packages are not installed, so the build stops here." >&2
exit 1
