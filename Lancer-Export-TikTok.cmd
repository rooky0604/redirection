@echo off
cd /d "%~dp0"
title Rooky TikTok Browser
node tools\tiktok-browser.js
if errorlevel 1 pause
