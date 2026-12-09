import pytest

@pytest.fixture
def test_client():
    return object()

def test_uses_client(test_client):
    assert test_client
