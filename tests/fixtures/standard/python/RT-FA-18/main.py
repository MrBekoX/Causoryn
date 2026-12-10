from fastapi import FastAPI

def create_app():
    app = FastAPI()

    @app.get("/factory")
    def factory_route():
        return {}

    return app

app = create_app()
