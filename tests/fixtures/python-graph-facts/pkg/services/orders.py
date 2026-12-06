import json
import os.path
import pkg.models
import pkg.models as models_alias
from . import helpers
from .helpers import normalize
from ..models import Base, Repo
from pkg import Base as ReBase
from .missing import thing
from .... import deep


class OrderBase(Base):
    pass


class Order(OrderBase, models_alias.Shape):
    pass


class ChainedOrder(pkg.models.Repo[int]):
    pass


class OrderError(Exception, json.JSONDecodeError):
    pass


class ReExported(ReBase):
    pass


class Weird(make_base()):
    pass


class Undefined(Missing):
    pass


def build():
    return normalize(helpers.normalize(1))
