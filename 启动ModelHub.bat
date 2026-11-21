@echo off
chcp 936 >nul
setlocal

rem ------------------------------------------------------------------
rem 只启动模型聚合服务 ModelHub（默认 GPU 2、端口 8790）。
rem 生图 / 图片编辑 / 配音 / 文本生成都由它统一对外。
rem
rem 服务本体在桌面的 ..\modelhub（与剧本台同级）；装到别处就先设：
rem   set MODELHUB_DIR=D:\modelhub
rem
rem 换卡 / 换端口：
rem   启动ModelHub.bat --gpu 3 --port 8791
rem ------------------------------------------------------------------

if not defined MODELHUB_DIR set "MODELHUB_DIR=%USERPROFILE%\Desktop\modelhub"
if not exist "%MODELHUB_DIR%\run_modelhub.bat" (
    echo 没找到模型服务：%MODELHUB_DIR%
    echo 用 set MODELHUB_DIR=... 指向 modelhub 目录后再试。
    echo.
    pause
    exit /b 1
)

rem 用户自己指定了 --gpu 就以用户的为准，否则默认钉在 GPU 2
set "MH_ARGS=%*"
set "MH_HAS_GPU="
:mh_parse
if "%MH_ARGS%"=="" goto mh_ready
for /f "tokens=1,*" %%A in ("%MH_ARGS%") do (
    if /i "%%~A"=="--gpu" set "MH_HAS_GPU=1"
    set "MH_ARGS=%%B"
)
goto mh_parse
:mh_ready
if defined MH_HAS_GPU (
    call "%MODELHUB_DIR%\run_modelhub.bat" %*
) else (
    call "%MODELHUB_DIR%\run_modelhub.bat" --gpu 2 %*
)
