import collections

class Point(collections.namedtuple("Point", "x y")):
    pass

def make_base():
    class Made:
        pass
    return Made

class Child(make_base()):
    pass
