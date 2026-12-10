from flask import Flask

app = Flask(__name__)

@app.route("/form", methods=["GET", "POST"])
def form():
    return "ok"

@app.route("/lower", methods=["post"])
def lower():
    return "ok"
