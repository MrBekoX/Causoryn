import unittest
from unittest import TestCase as TC

class A(TC):
    def test_a(self):
        pass

class B(unittest.IsolatedAsyncioTestCase):
    async def test_b(self):
        pass
