@echo off
chcp 936 >nul
cd /d "%~dp0"

rem ------------------------------------------------------------------
rem 独立视频服务（h3svc）：剧本台的跑片 / 取片 / 导出都连它，默认 8190。
rem
rem 服务本体在桌面的 ..\video_service（与剧本台同级）；装到别处就先设：
rem   set VIDEO_SERVICE_DIR=D:\video_service
rem
rem 参数原样传给服务，例如：
rem   启动视频服务.bat --port 8199
rem   启动视频服务.bat --device cpu
rem ComfyUI 运行环境由那个目录自己的 run_video_service.bat 处理
rem （默认 ..\comfyui，可用 COMFYUI_DIR 覆盖）。
rem ------------------------------------------------------------------

if not defined VIDEO_SERVICE_DIR set "VIDEO_SERVICE_DIR=%USERPROFILE%\Desktop\video_service"
if not exist "%VIDEO_SERVICE_DIR%\run_video_service.bat" (
    echo 没找到视频服务：%VIDEO_SERVICE_DIR%
    echo 用 set VIDEO_SERVICE_DIR=... 指向 video_service 目录后再试。
    echo.
    pause
    exit /b 1
)

rem 已经在跑就先停掉再起：双击一次 = 换上新版本
set "PORT=8190"
:vs_parse
if "%~1"=="" goto vs_ready
if /i "%~1"=="--port" goto vs_take
shift
goto vs_parse
:vs_take
set "PORT=%~2"
shift
shift
goto vs_parse
:vs_ready
call "%~dp0scripts\kill-port.bat" %PORT%
if errorlevel 1 (
    echo 端口 %PORT% 停不下来，先手动处理再试。
    echo.
    pause
    exit /b 1
)

call "%VIDEO_SERVICE_DIR%\run_video_service.bat" %*
