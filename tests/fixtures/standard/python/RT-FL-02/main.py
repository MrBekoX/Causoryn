from flask import Flask

app = Flask(__name__)

@app.route("/auto")
def auto():
    return "ok"
