from flask import Blueprint

def make_admin():
    bp = Blueprint("admin", __name__)

    @bp.route("/panel")
    def panel():
        return "ok"

    return bp
