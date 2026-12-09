import sys

if sys.platform.startswith("linux"):
    class Base:
        pass
else:
    class Base:
        pass

class Child(Base):
    pass
