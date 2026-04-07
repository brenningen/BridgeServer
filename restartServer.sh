#!/bin/bash

# Kill any existing server process
echo "Stopping existing server..."
pkill -f "node.*server.js" || true

# Wait a moment for the process to shut down
sleep 1

# Start the server
echo "Starting BridgeServer..."
cd /Users/eivind/Projects/BridgeServer
node server.js > /tmp/server.log 2>&1 &

# Wait for server to start
sleep 2

# Show the logs
echo "Server started. Logs:"
head -20 /tmp/server.log
echo ""
echo "Server is running. Tail logs with: tail -f /tmp/server.log"
