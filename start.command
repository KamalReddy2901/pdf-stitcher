#!/bin/bash
cd "$(dirname "$0")"
lsof -tiTCP:8765 -sTCP:LISTEN | xargs kill 2>/dev/null
for i in $(seq 1 25); do lsof -tiTCP:8765 -sTCP:LISTEN >/dev/null || break; sleep 0.2; done
(sleep 1; open http://localhost:8765/) &
python3 server.py
