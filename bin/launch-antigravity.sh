#!/bin/bash
set -euo pipefail

# Launch Antigravity with a local CDP port so LiftBar attaches automatically
# even after Cockpit Tools is fully disabled.
exec open -a "Antigravity" --args --remote-debugging-port=0
