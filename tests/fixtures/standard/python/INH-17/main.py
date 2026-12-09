try:
    from fast import Base
except ImportError:
    class Base:
        pass

class Child(Base):
    pass
