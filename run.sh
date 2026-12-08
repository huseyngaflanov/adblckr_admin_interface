#!/bin/bash
cd "$(dirname "$0")"
export GOOGLE_APPLICATION_CREDENTIALS="$(pwd)/fbsk.json"
npm start
