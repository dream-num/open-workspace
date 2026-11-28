@echo off
"%~dp0node.exe" "%~dp0service.mjs" run %*
exit /b %errorlevel%
