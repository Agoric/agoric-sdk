#!/bin/bash
# @file Launch fixture setup and wind-down execution for the a3p harness.
set -euo pipefail
source /usr/src/upgrade-test-scripts/env_setup.sh
exec ./eval.js
