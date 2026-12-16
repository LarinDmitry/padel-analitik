@echo off
chcp 65001 >nul
rem Установка Padel Analytics (Windows, NVIDIA GPU)
cd /d %~dp0
python -m venv .venv || goto :err
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128 || goto :err
pip install -r requirements.txt || goto :err
python setup_models.py || goto :err
echo.
echo Готово. Запуск: start.bat
pause
exit /b 0
:err
echo Ошибка установки
pause
exit /b 1
