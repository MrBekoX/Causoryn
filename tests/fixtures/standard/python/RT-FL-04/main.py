from flask import Flask

app = Flask(__name__)

@app.route("/tuple", methods=("POST",))
def by_tuple():
    return "ok"

@app.route("/set", methods={"DELETE"})
def by_set():
    return "ok"
