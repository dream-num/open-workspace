@echo off
setlocal DisableDelayedExpansion
set "OW_ACTIVE_RELEASE="
for /f "delims=" %%R in ('""%~dp0node.exe" "%~dp0service.mjs" locate"') do set "OW_ACTIVE_RELEASE=%%R"
if not defined OW_ACTIVE_RELEASE exit /b 1
"%OW_ACTIVE_RELEASE%\bin\node.exe" "%OW_ACTIVE_RELEASE%\node_modules\@open-workspace\server\bin\open-workspace.mjs" %*
exit /b %errorlevel%
