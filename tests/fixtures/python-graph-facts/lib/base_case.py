import unittest


class LibCase(unittest.TestCase):
    def test_from_library(self):
        pass


class TestHarness:
    def test_not_collected_outside_test_module(self):
        pass


def test_connection():
    return True
