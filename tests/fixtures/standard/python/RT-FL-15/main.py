from flask import Flask

app = Flask(__name__)

def health():
    return "ok"

app.add_url_rule("/health", view_func=health)
app.add_url_rule("/health2", "health2", health, methods=["POST"])
