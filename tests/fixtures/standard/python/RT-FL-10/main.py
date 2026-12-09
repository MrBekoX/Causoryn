from flask import Blueprint, Flask

app = Flask(__name__)
bp = Blueprint("bp", __name__)

@bp.get("/hello")
def hello():
    return "ok"

app.register_blueprint(bp, url_prefix="/v2")
