@echo off
chcp 936 >nul
setlocal

rem ------------------------------------------------------------------
rem 只启动 ComfyUI（视频生成用的那张卡：0,1,3，端口 8188）。
rem
rem 便携版默认在桌面的 comfyui 目录，换位置时先设 COMFY_DIR：
rem   set "COMFY_DIR=D:\comfyui"
rem   启动ComfyUI.bat
rem
rem 生成的视频仍然由剧本台后端去取，这里只负责把 8188 起起来。
rem ------------------------------------------------------------------

if not defined COMFY_DIR set "COMFY_DIR=%USERPROFILE%\Desktop\comfyui"
set "PY=%COMFY_DIR%\python_embeded\python.exe"
set "MAIN=%COMFY_DIR%\ComfyUI\main.py"

if not exist "%PY%" (
    echo 没找到 ComfyUI 的 Python：%PY%
    echo 把 COMFY_DIR 指向便携版目录再试一次。
    echo.
    pause
    exit /b 1
)

if not exist "%MAIN%" (
    echo 没找到 ComfyUI 源码：%MAIN%
    echo.
    pause
    exit /b 1
)

rem 已经在跑就先停掉再起：双击一次 = 把旧实例连它拉起的子进程一起收掉
set "PORT=8188"
:cui_parse
if "%~1"=="" goto cui_ready
if /i "%~1"=="--port" goto cui_take
shift
goto cui_parse
:cui_take
set "PORT=%~2"
shift
shift
goto cui_parse
:cui_ready
call "%~dp0scripts\kill-port.bat" %PORT%
if errorlevel 1 (
    echo 端口 %PORT% 停不下来，先手动处理再双击本文件。
    echo.
    pause
    exit /b 1
)

set "CUDA_VISIBLE_DEVICES=0,1,3"
rem ---- H3 多卡 / 分配器参数（对齐 run_t10_triple.bat，但卡号不可照搬）----
rem ★ --cuda-device 必须写 all：ComfyUI/main.py 会用它覆盖 CUDA_VISIBLE_DEVICES。
rem   写 0,1,2 会把上面第 55 行的 0,1,3 冲掉，第三张卡撞上 llama-server 占的物理卡 2。
rem T10 数据中心卡 + Windows WDDM 不支持 CUDA memory pools。
rem 不加 --disable-cuda-malloc 会启用 cudaMallocAsync，
rem TE residentize 搬权重时报 cudaErrorNotSupported 801，0 产物。
set "PYTORCH_CUDA_ALLOC_CONF=garbage_collection_threshold:0.3"
set "H3MG_MODE=replicate"
set "H3MG_SWAP_DEPTH=4"
set "H3MG_SWAP_ASYNC=1"
set "H3MG_SWAP_RETAIN=1"
set "H3MG_SWAP_POOL=1"
set "H3MG_WEIGHT_POOL=1"
set "H3MG_FRAG_GUARD=1"
echo 启动 ComfyUI：http://127.0.0.1:%PORT%  ^(GPU 0,1,3^)
echo.

"%PY%" "%MAIN%" --windows-standalone-build ^
  --cuda-device all ^
  --reserve-vram 0.15 ^
  --disable-cuda-malloc ^
  --enable-cors-header http://127.0.0.1:8787 ^
  --port %PORT% --listen 127.0.0.1 %*

echo.
echo ComfyUI 已退出。
pause
