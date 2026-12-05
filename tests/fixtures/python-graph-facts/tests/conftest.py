import pytest


@pytest.fixture
def order():
    return 1


def test_fixture_helper():
    return 2
