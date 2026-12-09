from flask import Blueprint, Flask

app = Flask(__name__)
bp = Blueprint("bp", __name__, url_prefix="/api")

@bp.route("/hello")
def hello():
    return "ok"

app.register_blueprint(bp)
