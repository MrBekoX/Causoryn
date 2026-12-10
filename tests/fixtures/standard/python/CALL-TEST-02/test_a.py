def parse():
    return "real"

def fake():
    return "fake"

def test_x(parse):
    assert parse() == "fake"
