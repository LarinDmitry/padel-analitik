"""Запуск: python run.py  ->  http://127.0.0.1:8765"""
import os
import sys
import threading
import webbrowser

os.environ.setdefault("PYTHONIOENCODING", "utf-8")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

HOST, PORT = "127.0.0.1", int(os.environ.get("PADEL_PORT", "8765"))

if __name__ == "__main__":
    import uvicorn

    if "--no-browser" not in sys.argv:
        threading.Timer(2.0, lambda: webbrowser.open(f"http://{HOST}:{PORT}/")).start()
    print(f"Padel Analytics: http://{HOST}:{PORT}/  (Ctrl+C — остановить)")
    uvicorn.run("server.app:app", host=HOST, port=PORT, log_level="warning")
