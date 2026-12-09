class Base:
    def __init__(self):
        self.ready = True

class Child(Base):
    def __init__(self):
        Base.__init__(self)

def drive():
    Child()
