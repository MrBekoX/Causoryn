from flask import Blueprint, Flask

app = Flask(__name__)
parent = Blueprint("parent", __name__, url_prefix="/parent")
child = Blueprint("child", __name__, url_prefix="/child")

@child.route("/leaf")
def leaf():
    return "ok"

parent.register_blueprint(child)
app.register_blueprint(parent)
