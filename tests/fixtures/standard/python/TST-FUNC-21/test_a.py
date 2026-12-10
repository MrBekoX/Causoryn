def helper():
    def test_inner():
        pass
    return test_inner

class TestA:
    def test_outer(self):
        def test_nested():
            pass
        return test_nested
