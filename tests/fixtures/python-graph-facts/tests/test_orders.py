import pkg.models as models
from pkg.services import helpers
from pkg.services.orders import Order, OrderError


def test_create_order():
    Order()
    helpers.normalize(1)
    models.Base()
    len([])
    unknown_helper()


async def test_async_flow():
    return Order()


def helper_not_a_test():
    return Order()


def testimony():
    return OrderError()


class TestOrders:
    def test_inner(self):
        self.build()
        helpers.normalize(2)

    def build(self):
        return Order()


class TestWithInit:
    def __init__(self):
        self.value = 1

    def test_never_collected(self):
        return Order()


class Helper:
    def test_not_in_test_class(self):
        return 1


def outer():
    def test_nested():
        return Order()

    return test_nested
