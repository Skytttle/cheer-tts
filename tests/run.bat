@echo off
rem Builds and runs all the tests. To run only some, add a part of their names: tests\run.bat "key word"
cd /d "%~dp0.."
set "net=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319"
if not exist "%net%\csc.exe" set "net=%WINDIR%\Microsoft.NET\Framework\v4.0.30319"
"%net%\csc.exe" /noconfig "/lib:%net%\WPF,%WINDIR%\System32\WinMetadata" @src\CheerTts.rsp /main:CheerTts.Tests.Runner /out:tests\Tests.exe src\*.cs tests\*.cs || exit /b 1
tests\Tests.exe %*
