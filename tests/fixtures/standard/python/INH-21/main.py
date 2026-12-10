class Base:
    pass

class Other:
    pass

def make(Base):
    class Child(Base):
        pass
    return Child

def drive():
    return make(Other)
