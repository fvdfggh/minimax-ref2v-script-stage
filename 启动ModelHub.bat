@echo off
chcp 936 >nul
setlocal

rem ------------------------------------------------------------------
rem 只启动聚合模型服务（ModelHub）：单卡 GPU 2，端口 8790。
rem 生图 / 图片编辑 / 语音 / 文本生成都靠它，起法都在
rem server\start-modelhub.bat 里，这里只带默认参数。
rem
rem 换卡 / 换端口：
rem   启动ModelHub.bat --gpu 3 --port 8791
rem
rem 不设置 CUDA_VISIBLE_DEVICES：ModelHub 会给它拉起的子进程单独钉卡，
rem 在外面再套一层反而容易把卡号搞乱。
rem ------------------------------------------------------------------

rem 端口由 server\start-modelhub.bat 解析（它据此先停旧实例）。
rem 这里只在用户没指定 --port 时补上默认值，避免出现两个 --port。
set "MH_ARGS=%*"
set "MH_HAS_PORT="
:mh_parse
if "%MH_ARGS%"=="" goto mh_ready
for /f "tokens=1,*" %%A in ("%MH_ARGS%") do (
    if /i "%%~A"=="--port" set "MH_HAS_PORT=1"
    set "MH_ARGS=%%B"
)
goto mh_parse
:mh_ready
if defined MH_HAS_PORT (
    call "%~dp0server\start-modelhub.bat" --gpu 2 %*
) else (
    call "%~dp0server\start-modelhub.bat" --gpu 2 --port 8790 %*
)
