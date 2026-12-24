@echo off
title Cheer TTS
cd /d "%~dp0"

rem Windows comes with everything this needs, even the C# compiler.
set "net=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319"
if not exist "%net%\csc.exe" set "net=%WINDIR%\Microsoft.NET\Framework\v4.0.30319"
if not exist "%net%\csc.exe" goto missing

rem Turn the code into CheerTts.exe, which takes a second. If the old one can't be deleted, it's already running.
del CheerTts.exe >nul 2>nul
if exist CheerTts.exe goto run
"%net%\csc.exe" /noconfig "/lib:%net%\WPF,%WINDIR%\System32\WinMetadata" @src\CheerTts.rsp /out:CheerTts.exe src\*.cs
if errorlevel 1 goto failed

:run
.\CheerTts.exe %*
if errorlevel 2 exit /b
echo.
echo Cheer TTS has stopped.
pause
exit /b

:missing
echo.
echo Cheer TTS needs .NET Framework 4.8, which is part of Windows 10 and 11.
echo Get it from https://dotnet.microsoft.com/download/dotnet-framework/net48 and open start.bat again.
pause
exit /b 1

:failed
echo.
echo Cheer TTS couldn't start. Download it again, and unzip the whole folder before you open start.bat.
pause
exit /b 1
