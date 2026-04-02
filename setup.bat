@echo off
setlocal enabledelayedexpansion

:: Check for Node.js
where node >nul 2>&1
if errorlevel 1 (
    echo Error: Node.js is not installed. Please install Node.js 18 or later.
    exit /b 1
)

:: Check Node.js version >= 18
for /f "tokens=*" %%v in ('node -e "process.stdout.write(process.versions.node.split(\".\")[0])"') do set NODE_MAJOR=%%v

if !NODE_MAJOR! LSS 18 (
    echo Error: Node.js ^>= 18 is required. Found version:
    node --version
    exit /b 1
)

for /f "tokens=*" %%v in ('node --version') do echo Node.js %%v detected.

:: Install dependencies
echo Running npm install...
call npm install
if errorlevel 1 (
    echo Error: npm install failed.
    exit /b 1
)

:: Create data directory if it doesn't exist
if not exist "data\" (
    mkdir data
    echo Created data\ directory.
)

echo Setup complete. Run: node server.js
endlocal
