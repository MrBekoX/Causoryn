from flask import Blueprint

users_bp = Blueprint("users", __name__)

@users_bp.route("/")
def index():
    return "ok"

@users_bp.route("/<int:user_id>")
def show(user_id):
    return "ok"
