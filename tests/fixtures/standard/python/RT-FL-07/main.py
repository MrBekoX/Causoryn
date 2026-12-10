from flask import Flask

app = Flask(__name__)

@app.route("/users/<int:user_id>")
def user(user_id):
    return "ok"

@app.route("/files/<path:name>")
def files(name):
    return "ok"

@app.route("/hello/<who>")
def hello(who):
    return "ok"
