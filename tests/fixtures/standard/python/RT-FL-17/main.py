from flask import Flask

app = Flask(__name__)

@app.route("/a")
@app.route("/b")
def both():
    return "ok"
