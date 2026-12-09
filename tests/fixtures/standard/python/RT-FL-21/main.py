from flask import Flask

app = Flask(__name__)
BASE = "/base"

@app.route(BASE)
def base():
    return "ok"

@app.route(BASE + "/more")
def more():
    return "ok"
