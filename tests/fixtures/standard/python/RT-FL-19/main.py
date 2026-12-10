from flask import Flask

app = Flask(__name__)

@app.route("/item", methods=["GET"])
def show():
    return "ok"

@app.route("/item", methods=["POST"])
def create():
    return "ok"
