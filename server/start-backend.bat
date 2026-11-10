@echo off
chcp 936 >nul
cd /d "%~dp0\.."

rem ------------------------------------------------------------------
rem 启动剧本台后端。
rem
rem 不能直接写 `python`：Windows 上 PATH 里的 python 往往是 Microsoft Store
rem 的存根，一运行就弹商店而不是真的执行。所以这里按常见安装位置挨个找。
rem 都不在的话，把下面 set PY= 那行改成你的 python.exe 路径即可。
rem ------------------------------------------------------------------

set "PY="

for %%P in (
    "%USERPROFILE%\miniconda3\python.exe"
    "%USERPROFILE%\anaconda3\python.exe"
    "%USERPROFILE%\AppData\Local\miniconda3\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
    "C:\ProgramData\miniconda3\python.exe"
    "C:\ProgramData\anaconda3\python.exe"
) do (
    if exist %%P set "PY=%%~P"
)

if not defined PY (
    where py >nul 2>nul
    if not errorlevel 1 set "PY=py"
)

if not defined PY (
    echo 没找到 Python。
    echo 请安装 Miniconda（https://docs.conda.io/en/latest/miniconda.html）
    echo 或者把本文件里的  set "PY=..."  改成你的 python.exe 完整路径。
    echo.
    pause
    exit /b 1
)

rem 已经在跑就先停掉再起
call "%~dp0..\scripts\kill-port.bat" 8787
if errorlevel 1 (
    echo 8787 停不下来，先手动处理再试。
    echo.
    pause
    exit /b 1
)

echo 使用解释器: %PY%
echo.
echo 注意：这里只起后端。
echo   * 日常使用请双击项目根目录的「启动剧本台.bat」—— 它会先构建前端，
echo     再让后端把页面和接口一起发在 8787，浏览器直接打开就能用。
echo   * 开发前端时这样起后端，另开一个窗口跑 npm run dev（vite 代理 /api）。
echo.
"%PY%" server\app.py --port 8787

echo.
echo 后端已退出。
pause
