#!/bin/bash
cd "$(dirname "$0")"
export GOOGLE_APPLICATION_CREDENTIALS="$(pwd)/adblker-firebase-adminsdk-fbsvc-532a8ee3a1.json"
npm start
