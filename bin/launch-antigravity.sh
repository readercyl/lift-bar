#!/bin/bash
set -euo pipefail

# Launch Antigravity with a local CDP port so QC Quota Capsule stays attached
# even after Cockpit Tools is fully disabled.
exec open -a "Antigravity" --args --remote-debugging-port=0
