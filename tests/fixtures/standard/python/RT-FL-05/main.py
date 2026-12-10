from flask import Flask

app = Flask(__name__)
WRITE = ["POST", "PUT"]

@app.route("/write", methods=WRITE)
def write():
    return "ok"
