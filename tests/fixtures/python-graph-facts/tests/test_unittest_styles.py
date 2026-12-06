import unittest
import unittest as ut
from unittest import IsolatedAsyncioTestCase, TestCase

from django.test import TestCase as DjangoTestCase

from lib.base_case import LibCase
from pkg.services.helpers import normalize


class DirectCase(unittest.TestCase):
    def test_direct(self):
        normalize(1)
        local_helper()
        self.assertEqual(1, 1)


class AliasedCase(ut.TestCase):
    def test_aliased(self):
        pass


class FromImportCase(TestCase):
    def test_from_import(self):
        pass


class AsyncCase(IsolatedAsyncioTestCase):
    async def test_async(self):
        normalize(2)


class FrameworkCase(DjangoTestCase):
    def test_framework(self):
        normalize(3)
        local_helper()


class ChainedCase(LibCase):
    def test_chained(self):
        normalize(4)


class UnknownBase(SomethingElse):
    def test_not_a_test(self):
        pass


def local_helper():
    return 1
