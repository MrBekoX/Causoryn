def _make(n):
    def test_case():
        assert n >= 0
    return test_case

for _i in range(2):
    globals()["test_gen_%d" % _i] = _make(_i)
