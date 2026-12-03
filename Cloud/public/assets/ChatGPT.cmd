@echo off
setlocal
chcp 65001 >nul
where codex >nul 2>nul
if errorlevel 1 (
    echo Install Codex CLI first: https://developers.openai.com/codex/cli
    pause
    exit /b 1
)
set "CODEX_HOME=%~dp0dots-cloud-login"
if not exist "%CODEX_HOME%" mkdir "%CODEX_HOME%"
> "%CODEX_HOME%\config.toml" echo cli_auth_credentials_store = "file"
echo Sign in separately for Cloud using the link and code shown by Codex CLI.
call codex login --device-auth
if errorlevel 1 (
    echo Sign-in did not complete. The saved Cloud session has not changed.
    pause
    exit /b 1
)
echo Import this file in the panel: "%CODEX_HOME%\auth.json"
pause
