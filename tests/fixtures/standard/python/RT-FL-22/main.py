from flask import Flask

from admin import make_admin

app = Flask(__name__)
app.register_blueprint(make_admin(), url_prefix="/admin")
