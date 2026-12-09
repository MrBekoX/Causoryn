from flask import Blueprint, Flask

app = Flask(__name__)
bp = Blueprint("bp", __name__)

@app.route("/live")
def live():
    return "ok"

@bp.route("/forgotten")
def forgotten():
    return "ok"
