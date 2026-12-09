import unittest

class T(unittest.TestCase):
    @unittest.skip("later")
    def test_skipped(self):
        pass

    @unittest.expectedFailure
    def test_xfail(self):
        self.fail()
