@echo off

set "CUDA_VISIBLE_DEVICES=0,1,3"
start "ComfyUI - Port 8188" "%USERPROFILE%\Desktop\comfyui\python_embeded\python.exe" "%USERPROFILE%\Desktop\comfyui\ComfyUI\main.py" --port 8188 --listen 127.0.0.1

set "MODELHUB_GPU=2"
cd /d "%USERPROFILE%\Desktop\minimax-ref2v-script-stage\server"
start "ModelHub - Port 8790" "C:\ProgramData\miniconda3\python.exe" -m modelhub serve --gpu 2 --port 8790

cd /d "%USERPROFILE%\Desktop\minimax-ref2v-script-stage"
start "ScriptStage - Port 8787" node scripts/serve.mjs

echo Services started:
echo   ComfyUI     http://127.0.0.1:8188  (GPU 0,1,3)
echo   ModelHub    http://127.0.0.1:8790  (GPU 2)
echo   ScriptStage http://127.0.0.1:8787
pause
