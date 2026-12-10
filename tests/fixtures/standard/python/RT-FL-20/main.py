from flask import Flask

app = Flask(__name__)

@app.route(rule="/kw")
def kw():
    return "ok"
