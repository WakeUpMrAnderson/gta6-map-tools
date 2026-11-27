@echo off
REM Entry point for Windows: run.bat start | stop | restart | status | rebuild | logs
node "%~dp0src\scripts\ctl.mjs" %*