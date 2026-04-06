#!/usr/bin/env bash
set -e

# Check for Node.js >= 18
if ! command -v node &> /dev/null; then
  echo "Error: Node.js is not installed. Please install Node.js 18 or later." >&2
  exit 1
fi

NODE_VERSION=$(node -e "process.stdout.write(process.versions.node.split('.')[0])")
if [ "$NODE_VERSION" -lt 18 ]; then
  echo "Error: Node.js >= 18 is required. Found version $(node --version)." >&2
  exit 1
fi

echo "Node.js $(node --version) detected."

# Install dependencies
echo "Running npm install..."
npm install

# Create data directory if it doesn't exist
if [ ! -d "data" ]; then
  mkdir -p data
  echo "Created data/ directory."
fi

# Create initial director token (only if no tokens exist yet)
echo "Checking for director token..."
if ! node -e "const {openDatabase}=require('./src/db/database');const db=openDatabase();const n=db.prepare('SELECT COUNT(*) as c FROM director_tokens').get().c;process.exit(n>0?0:1);" 2>/dev/null; then
  echo "Creating director token..."
  node scripts/create-director-token.js
else
  echo "Director token already exists. Run: node scripts/create-director-token.js [label]"
fi

echo ""
echo "============================================================"
echo " Setup complete."
echo "============================================================"
echo " Start server:  node server.js"
echo " Dev mode:      npm run dev"
echo " Database:      data/bridge.db"
echo ""
echo " Environment variables (optional):"
echo "   JWT_SECRET    Set a strong secret for production"
echo "   PORT          Server port (default: 3000)"
echo ""
echo " Seed KLM players: node scripts/seed-klm-players.js"
echo "============================================================"
