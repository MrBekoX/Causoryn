class TestOuter:
    class TestInner:
        def test_inner(self):
            pass

    class Helper:
        def test_helper(self):
            pass

    def test_outer(self):
        pass

class Plain:
    class TestHidden:
        def test_hidden(self):
            pass
