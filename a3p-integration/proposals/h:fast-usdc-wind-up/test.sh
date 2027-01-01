#!/bin/bash
# @file Run the wind-up and check its accounting inside the a3p test container.
set -euo pipefail
./eval.js
exec node --test test-wind-down.js test-ist.js
