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

:: Create initial director token (only if no tokens exist yet)
echo Checking for director token...
node -e "const {openDatabase}=require('./src/db/database');const db=openDatabase();const n=db.prepare('SELECT COUNT(*) as c FROM director_tokens').get().c;process.exit(n>0?0:1);" >nul 2>&1
if errorlevel 1 (
    echo Creating director token...
    node scripts/create-director-token.js
) else (
    echo Director token already exists. Run: node scripts/create-director-token.js [label]
)

echo.
echo ============================================================
echo  Setup complete.
echo ============================================================
echo  Start server:  node server.js
echo  Dev mode:      npm run dev
echo  Database:      data\bridge.db
echo.
echo  Environment variables (optional):
echo    JWT_SECRET    Set a strong secret for production
echo    PORT          Server port (default: 3000)
echo.
echo  Seed KLM players: node scripts/seed-klm-players.js
echo ============================================================
endlocal
