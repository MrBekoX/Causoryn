from flask import Flask

app = Flask(__name__)

class EventRouter:
    def __init__(self):
        self.table = {}

    def route(self, key):
        def register(fn):
            self.table[key] = fn
            return fn
        return register

events = EventRouter()

@events.route("order.created")
def on_order_created(payload):
    return payload

@app.route("/real")
def real():
    return "ok"
