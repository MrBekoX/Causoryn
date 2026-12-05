import unittest


def test_branches():
    value = 1
    if value:
        assert value


def test_loop_and_bool(items):
    for item in items:
        assert item and item > 0


class CaseTests(unittest.TestCase):
    def test_try(self):
        try:
            pass
        except ValueError:
            pass
