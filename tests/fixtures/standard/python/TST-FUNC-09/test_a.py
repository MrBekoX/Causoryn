import pytest

class TestA:
    @pytest.fixture
    def test_data(self):
        return 1

    def test_x(self, test_data):
        assert test_data
