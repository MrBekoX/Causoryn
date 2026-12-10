import os

from fastapi import FastAPI

app = FastAPI()
DEBUG = os.environ.get("DEBUG_ROUTES", "1") == "1"

if DEBUG:
    @app.get("/debug")
    def debug_route():
        return {}
