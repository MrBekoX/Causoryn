from flask import Blueprint, Flask

app = Flask(__name__)
bp = Blueprint("bp", __name__, url_prefix="/own")

@bp.route("/hello")
def hello():
    return "ok"

app.register_blueprint(bp, url_prefix="/override")
