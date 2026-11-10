@echo off
rem ------------------------------------------------------------------
rem 停掉占用指定端口的进程，供各启动 bat 在「重启」前调用：
rem
rem   call "scripts\kill-port.bat" 8188
rem
rem 只认 LISTENING 的那一行，taskkill /T 会把服务拉起的子进程（模型的
rem llama.cpp / s2.exe 之类）一起收掉 —— 只杀父进程的话，子进程会继续
rem 占着显存，下一次启动看起来「端口空了」，其实卡还在被用。
rem
rem 停完最多等 5 秒确认端口释放；还占着就返回 1，让调用方中止启动。
rem ------------------------------------------------------------------
setlocal
set "PORT=%~1"
if not defined PORT exit /b 0

set "FOUND=0"
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
    if not "%%P"=="0" if not "%%P"=="4" (
        echo 端口 %PORT% 被 PID %%P 占着，先停掉它…
        taskkill /F /T /PID %%P >nul 2>nul
        set "FOUND=1"
    )
)

if "%FOUND%"=="0" (
    echo 端口 %PORT% 空闲，直接启动。
    exit /b 0
)

for /l %%I in (1,1,10) do (
    netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul && (
        >nul 2>nul ping -n 1 -w 500 127.0.0.1
    ) || goto :free
)

echo 端口 %PORT% 还占着，停不掉（可能需要管理员权限，或进程不属于当前用户）。
exit /b 1

:free
echo 端口 %PORT% 已释放。
exit /b 0
