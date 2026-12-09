import os

from flask import Flask

app = Flask(__name__)

if os.environ.get("ENABLE_DEBUG_ROUTE", "1") == "1":
    @app.route("/debug")
    def debug():
        return "ok"
