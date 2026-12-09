import unittest

def make():
    class Inner(unittest.TestCase):
        def test_inner(self):
            pass
    return Inner
