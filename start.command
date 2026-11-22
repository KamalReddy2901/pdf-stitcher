#!/bin/bash
cd "$(dirname "$0")"
lsof -tiTCP:8765 -sTCP:LISTEN | xargs kill 2>/dev/null
sleep 1
(sleep 1; open http://localhost:8765/index.html) &
python3 -m http.server 8765
