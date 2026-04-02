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

echo "Setup complete. Run: node server.js"
