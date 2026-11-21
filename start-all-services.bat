@echo off
chcp 936 >nul
cd /d "%~dp0"

rem ------------------------------------------------------------------
rem 一键起三个窗口：视频服务 / ModelHub / 剧本台。
rem
rem 生图与图片编辑用的 ComfyUI 由 ModelHub 自己托管（用到才拉起，钉在那张卡上），
rem 不需要单独起一个 ComfyUI；剧本台的视频只连独立视频服务。
rem
rem 也可以只双击某一个：
rem   启动视频服务.bat  8190  (h3svc：跑片 / 取片 / 导出)
rem   启动ModelHub.bat  8790  (生图 / 图片编辑 / 配音 / 文本)
rem   启动剧本台.bat    8787  (页面 + 接口)
rem
rem 顺序无所谓；剧本台在服务没起时也能打开，只是生图 / 跑片会报连不上。
rem ------------------------------------------------------------------

start "视频服务 - 8190" "%~dp0启动视频服务.bat"
start "ModelHub - 8790" "%~dp0启动ModelHub.bat"
start "ScriptStage - 8787" "%~dp0启动剧本台.bat"

echo 已分别打开三个窗口：
echo   视频服务  http://127.0.0.1:8190/v1/health
echo   ModelHub  http://127.0.0.1:8790
echo   剧本台    http://127.0.0.1:8787
echo.
echo 某个窗口报错时看那个窗口的提示；修好后双击对应 bat 即可，不影响其它两个。
pause
