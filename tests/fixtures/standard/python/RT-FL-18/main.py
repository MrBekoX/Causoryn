from flask import Flask

def create_app():
    app = Flask(__name__)

    @app.route("/factory")
    def factory_route():
        return "ok"

    return app

app = create_app()
