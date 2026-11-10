@echo off
chcp 936 >nul
cd /d "%~dp0"

rem ------------------------------------------------------------------
rem 三个服务各自有单独的 bat，这里只是各开一个窗口，方便一次全起。
rem 想单独重启某一个，直接双击对应的那个文件：
rem   启动ComfyUI.bat   8188  (GPU 0,1,3)
rem   启动ModelHub.bat  8790  (GPU 2)
rem   启动剧本台.bat    8787  (页面 + 接口)
rem
rem 顺序不重要：剧本台先起也能用，任务会等模型服务就绪。
rem ------------------------------------------------------------------

start "ComfyUI - 8188" "%~dp0启动ComfyUI.bat"
start "ModelHub - 8790" "%~dp0启动ModelHub.bat"
start "ScriptStage - 8787" "%~dp0启动剧本台.bat"

echo 已分别启动三个窗口：
echo   ComfyUI     http://127.0.0.1:8188
echo   ModelHub    http://127.0.0.1:8790
echo   ScriptStage http://127.0.0.1:8787
echo.
echo 某个窗口报错时，关掉它、修好后单独双击对应的 bat 即可，不影响另外两个。
pause
