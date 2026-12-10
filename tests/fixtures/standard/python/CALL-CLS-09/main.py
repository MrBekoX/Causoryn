class Base:
    def __init__(self):
        self.v = 1

class Child(Base):
    pass

class Plain:
    pass

def run():
    Child()
    Plain()
