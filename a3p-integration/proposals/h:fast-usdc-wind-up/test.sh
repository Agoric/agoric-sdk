#!/bin/bash
# @file Launch the JavaScript accounting assertions for the a3p harness.
set -euo pipefail
exec node --test test-wind-down.js
